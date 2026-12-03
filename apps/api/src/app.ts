import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import cors, { type FastifyCorsOptions } from "@fastify/cors";
import { isPublicApiPath } from "./routes/public-api.routes.js";
import { ZodError } from "zod";
import { buildPinoOptions, captureException } from "@skout/observability";
import { resolveCorrelationId } from "@skout/shared";
import type { Env } from "./config/env.js";
import { authPlugin } from "./plugins/auth.js";
import { configPlugin } from "./plugins/config.js";
import { dbPlugin } from "./plugins/db.js";
import { publicKeyCachePlugin } from "./plugins/public-key-cache.js";
import { creditAlertsPlugin } from "./plugins/credit-alerts.js";

declare module "fastify" {
  interface FastifyInstance {
    routeTable(): { url: string; methods: string[] }[];
  }
}
import { loggingPlugin } from "./plugins/logging.js";
import { securityPlugin } from "./plugins/security.js";
import { registerRoutes } from "./routes/index.js";
import { registerRoutePermissionGate } from "./services/route-permissions.js";
import { setLlmGatewayDb } from "./services/llm-gateway.js";
import { registerSubscriptionSuspensionGate } from "./services/cops-subscription-access.js";
import {
  apiError,
  defaultCodeForStatus,
  HttpError,
  isDatabaseError,
  isServiceUnavailableError,
  SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS,
  serviceUnavailableResponse,
} from "./utils/http.js";

export async function buildApp(config: Env, options: { onDbQuery?: (query: string) => void } = {}) {
  const app = Fastify({
    logger: buildPinoOptions({
      service: config.SERVICE_NAME,
      level: config.LOG_LEVEL,
      environment: config.NODE_ENV,
      version: config.SERVICE_VERSION,
    }),
    trustProxy: config.TRUST_PROXY,
    bodyLimit: config.REQUEST_BODY_LIMIT_BYTES,
    // genReqId below reads X-Request-Id itself (and ignores it on the public API), so Fastify must not
    // take the header directly.
    requestIdHeader: false,
    // Default find-my-way maxParamLength (100) is too short for HMAC-signed
    // tracking/unsubscribe tokens, which routinely exceed it (the click token
    // embeds the destination URL in its payload).
    routerOptions: { maxParamLength: 1000 },
    genReqId: (req) =>
      // The public API never takes a client's request id: it keys credit holds, so a reused id would
      // replay an already-committed hold (PAPI-043 / CRED-4). Elsewhere a caller's id is kept for tracing.
      (typeof req.headers["x-request-id"] === "string" && !(req.url ?? "").startsWith("/api/public")
        ? req.headers["x-request-id"]
        : undefined) ?? randomUUID(),
    // Remote databases (e.g. Supabase) need more than the 10 s default.
    pluginTimeout: 30_000,
  });

  await app.register(loggingPlugin);
  await app.register(securityPlugin, config);
  // AUTH-BE-14 — parses the refresh-token cookie for /api/v1/auth/refresh|logout. Unsigned:
  // the cookie's value is an opaque, high-entropy refresh token that is itself the credential
  // (hashed server-side on lookup, see session.service.ts) — cookie signing would add nothing
  // an attacker who can already read the cookie couldn't already do.
  await app.register(cookie);

  // Preserve the raw request body alongside the parsed JSON. Webhook signature
  // verification (e.g. Razorpay) must hash the exact bytes the provider sent —
  // re-serializing the parsed object produces a different string and fails.
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string", bodyLimit: config.REQUEST_BODY_LIMIT_BYTES },
    (request, body, done) => {
      const raw = typeof body === "string" ? body : body.toString();
      request.rawBody = raw;
      if (!raw) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(raw));
      } catch (err) {
        (err as { statusCode?: number }).statusCode = 400;
        done(err as Error, undefined);
      }
    }
  );

  // Catch-all parser for requests with no Content-Type (e.g. DELETE with no body).
  // Without this, Fastify returns 415 for any request whose content type doesn't
  // match the application/json parser registered above.
  app.addContentTypeParser("*", { parseAs: "string", bodyLimit: config.REQUEST_BODY_LIMIT_BYTES }, (_request, body, done) => {
    done(null, body || {});
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(422).send(
        apiError("VALIDATION_FAILED", "Request validation failed", 422, {
          requestId: request.id,
          details: {
            fields: error.issues.map((i) => ({ path: i.path.join("."), code: i.code, message: i.message })),
          },
        })
      );
    }

    if (error instanceof HttpError) {
      request.log.warn(
        { err: error, statusCode: error.statusCode, details: error.details },
        error.message
      );
      return reply
        .code(error.statusCode)
        .send(
          apiError(defaultCodeForStatus(error.statusCode), error.message, error.statusCode, {
            requestId: request.id,
            details: error.details ?? undefined,
          })
        );
    }

    // The database could not be reached (down, restarting, connection lost): a transient
    // outage, not a fault in the request. 503 + Retry-After tells clients to try again.
    if (isServiceUnavailableError(error)) {
      request.log.warn({ err: error }, "backing service unavailable");
      return reply
        .code(503)
        .header("Retry-After", String(SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS))
        .send(serviceUnavailableResponse(request.id));
    }

    // Database errors (Drizzle/postgres) must never be returned verbatim — they
    // leak SQL statements and schema. Always treat them as opaque 500s.
    const dbError = isDatabaseError(error);
    const statusCode = dbError
      ? 500
      : typeof error === "object" && error !== null && "statusCode" in error
        ? Number((error as { statusCode?: number }).statusCode) || 500
        : 500;

    if (statusCode >= 500) {
      request.log.error({ err: error }, "unhandled error");
      captureException(error, {
        path: request.url,
        method: request.method,
        userId: request.userId,
        workspaceId: request.workspaceId,
      });
      // Generic message for all server errors — no raw error/SQL text to clients.
      return reply
        .code(statusCode)
        .send(apiError("INTERNAL_ERROR", "An internal server error occurred. Please try again.", statusCode, { requestId: request.id }));
    }

    request.log.warn({ err: error }, "request error");
    const message = error instanceof Error ? error.message : "request_error";
    reply.code(statusCode).send(apiError(message, message, statusCode));
  });

  // Normalize every error response to a consistent shape: { error, message,
  // statusCode, ...extra }. Routes historically returned a mix of
  // { error }, { error, message }, { ok, error, statusCode } etc.
  app.addHook("onSend", async (request, reply, payload) => {
    if (reply.statusCode < 400 || typeof payload !== "string") return payload;
    // The public API has its own error shape (CONV-6: { error: { type, code, message, request_id,
    // doc_url } }) and req_ request ids; rewriting it here would break the contract.
    if (isPublicApiPath(request.url)) return payload;
    const contentType = String(reply.getHeader("content-type") ?? "");
    if (!contentType.includes("application/json")) return payload;
    try {
      const body = JSON.parse(payload);
      if (body && typeof body === "object" && !Array.isArray(body) && "error" in body) {
        const code = typeof body.error === "string" ? body.error : "error";
        const normalized = {
          ...body,
          code: typeof body.code === "string" ? body.code : code,
          error: code,
          message: typeof body.message === "string" ? body.message : code,
          statusCode: typeof body.statusCode === "number" ? body.statusCode : reply.statusCode,
          request_id: resolveCorrelationId(request.headers["x-request-id"]),
          retryable:
            typeof body.retryable === "boolean"
              ? body.retryable
              : [429, 503, 504].includes(reply.statusCode),
        };
        return JSON.stringify(normalized);
      }
    } catch {
      // Not JSON we can normalize — leave as-is.
    }
    return payload;
  });

  await app.register(configPlugin, config);
  app.decorate("onDbQuery", options.onDbQuery ?? null);
  await app.register(dbPlugin);
  // R8 — the LLM gateway meters and budgets calls with the app's database.
  setLlmGatewayDb(app.db ?? null);
  await app.register(publicKeyCachePlugin);
  await app.register(creditAlertsPlugin);
  await app.register(authPlugin);
  // COPS-08: a suspended or closed subscription closes product use; billing and sign-in stay open.
  registerSubscriptionSuspensionGate(app);
  // R9 — fine-grained permissions for state-changing routes; shadow mode unless RBAC_ENFORCEMENT_ENABLED.
  registerRoutePermissionGate(app);

  const allowedOrigins = config.CORS_ORIGIN.map((o) => o.toLowerCase());

  const internalCors: FastifyCorsOptions = {
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, true);
        return;
      }
      if (allowedOrigins.includes(origin.toLowerCase())) {
        cb(null, origin);
        return;
      }
      cb(null, false);
    },
    credentials: true,
    exposedHeaders: ["x-request-id"],
  };

  // PRD §9.3: the public API sends no CORS headers, so a browser on another site can't call it with a key.
  await app.register(cors, {
    delegator: (request, cb) => {
      cb(null, isPublicApiPath(request.url) ? { origin: false } : internalCors);
    },
  });

  // Track registered routes so the not-found handler can distinguish a genuinely
  // unknown path (404) from a known path hit with an unsupported method (405).
  const routeMethods = new Map<string, Set<string>>();
  app.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    const existing = routeMethods.get(route.url) ?? new Set<string>();
    for (const m of methods) existing.add(m.toUpperCase());
    routeMethods.set(route.url, existing);
  });
  /** Every registered route and its methods (used by the PAPI-024 route-table test). */
  app.decorate("routeTable", () => [...routeMethods].map(([url, methods]) => ({ url, methods: [...methods] })));

  function matchKnownPath(pathname: string): Set<string> | undefined {
    if (routeMethods.has(pathname)) return routeMethods.get(pathname);
    // Match parameterized routes (e.g. /lists/:id) against the concrete path.
    for (const [pattern, methods] of routeMethods) {
      if (!pattern.includes(":") && !pattern.includes("*")) continue;
      const regex = new RegExp(
        "^" +
          pattern
            .replace(/\/:[^/]+/g, "/[^/]+")
            .replace(/\/\*/g, "/.*")
            .replace(/[.+?^${}()|[\]\\]/g, (c) => (c === "." ? "\\." : c)) +
          "$"
      );
      if (regex.test(pathname)) return methods;
    }
    return undefined;
  }

  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split("?")[0];
    const known = matchKnownPath(pathname);
    if (known && known.size > 0 && request.method !== "OPTIONS") {
      const allow = [...known].sort().join(", ");
      return reply
        .code(405)
        .header("Allow", allow)
        .send(
          apiError(
            "method_not_allowed",
            `Method ${request.method} is not allowed on ${pathname}. Allowed: ${allow}.`,
            405,
            { allow }
          )
        );
    }
    return reply
      .code(404)
      .send(apiError("not_found", `Route ${request.method} ${pathname} not found.`, 404));
  });

  await registerRoutes(app);

  return app;
}
