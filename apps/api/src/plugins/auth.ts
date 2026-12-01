import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { and, eq, gt } from "drizzle-orm";
import { timingSafeEqual } from "node:crypto";
import { schema } from "@skout/db";
import {
  AuthErrorCode,
  AuthErrorMessage,
  AuthTokenInvalidError,
  authErrorResponse,
  authRuntimeFlags,
  computeAuthorizedParties,
  loadPlatformContext,
  normalizeOrigin,
  resolveAuth,
  resolveAuthErrorCode,
  type PlatformContext,
} from "@skout/auth";
import { buildApiResolveAuthConfig } from "./auth-resolve-config.js";
import { resolveOrProvisionUser } from "../services/auth.service.js";
import { verifyInviteSession } from "../services/invite-auth.service.js";
import {
  errorResponse,
  HttpError,
  isServiceUnavailableError,
  SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS,
  serviceUnavailableResponse,
} from "../utils/http.js";
import type { Env } from "../config/env.js";
import { KEY_PREFIX as API_KEY_PREFIX, resolveApiKey, scopeAllows } from "../services/cops-api-credentials.service.js";
import { registerPublicApiAuth } from "./public-api-auth.js";
import { GITHUB_SECRET_SCANNING_PATH } from "../routes/github-secret-scanning.routes.js";
import { isPublicApiPath } from "../routes/public-api.routes.js";

/** Constant-time string compare so secret checks don't leak timing info. */
function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    // Still run a compare against a same-length buffer to avoid a length-based timing signal.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

declare module "fastify" {
  interface FastifyRequest {
    userId?: string;
    userEmail?: string;
    workspaceId?: string;
    role?: string;
    /** §7 Wave 2 — tenancy/permissions/entitlements/consent snapshot when authenticated. */
    platformContext?: PlatformContext;
  }
}

function isEmailIntelExternalRoute(url: string): boolean {
  const path = url.split("?")[0]!;
  return (
    path.startsWith("/api/v1/email-intel/") ||
    path === "/api/v1/evidence/ingest/email-intel"
  );
}

function isHealthRoute(url: string): boolean {
  return (
    url === "/api/v1/health" ||
    url === "/api/v1/slo" ||
    url === "/api/v1/metrics" ||
    url.startsWith("/health")
  );
}

function emailIntelApiKeyFromRequest(request: FastifyRequest): string {
  const header = request.headers["x-api-key"];
  if (typeof header === "string" && header.trim()) return header.trim();
  const authorization = request.headers.authorization;
  if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
    return authorization.slice(7).trim();
  }
  return "";
}

function acceptEmailIntelApiKey(request: FastifyRequest, secret: string | undefined): boolean {
  if (!secret || !isEmailIntelExternalRoute(request.url)) return false;
  const provided = emailIntelApiKeyFromRequest(request);
  return Boolean(provided) && timingSafeEqualStrings(provided, secret);
}

async function selectWorkspaceForMember(
  db: NonNullable<FastifyInstance["db"]>,
  request: FastifyRequest,
  userId: string,
  fallback: { workspaceId: string; role: string },
  reply: FastifyReply
): Promise<{ workspaceId: string; role: string } | null> {
  const requested = request.headers["x-workspace-id"];
  if (requested === undefined) return fallback;
  if (typeof requested !== "string" || !/^[0-9a-f-]{36}$/i.test(requested)) {
    reply.code(400).send(errorResponse("Invalid workspace selection", 400));
    return null;
  }
  if (requested === fallback.workspaceId) return fallback;

  const [membership] = await db
    .select({ workspaceId: schema.workspaceMembers.workspaceId, role: schema.workspaceMembers.role })
    .from(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, requested), eq(schema.workspaceMembers.userId, userId)))
    .limit(1);
  if (!membership) {
    reply.code(403).send(errorResponse("Workspace access denied", 403));
    return null;
  }
  return membership;
}

function evidenceIngestWorkspaceId(request: FastifyRequest, fallback: string | undefined): string | undefined {
  const header = request.headers["x-skout-workspace-id"];
  if (typeof header === "string" && /^[0-9a-f-]{36}$/i.test(header.trim())) return header.trim();
  return fallback;
}

function applyEmailIntelIdentity(
  request: FastifyRequest,
  config: Env
): boolean {
  if (!acceptEmailIntelApiKey(request, config.EMAIL_INTEL_EXTERNAL_API_KEY)) return false;
  request.userId = "email-intel-external";
  request.userEmail = "n8n@skoutai.internal";
  request.role = "integration";
  const path = request.url.split("?")[0]!;
  if (path === "/api/v1/evidence/ingest/email-intel") {
    const ws = evidenceIngestWorkspaceId(request, config.EVIDENCE_INGEST_DEFAULT_WORKSPACE_ID);
    if (!ws) return false;
    request.workspaceId = ws;
  } else {
    request.workspaceId = "external-email-intel";
  }
  return true;
}

/**
 * COPS-14 scoped API keys (sk_cops_...). "none" when the request carries no such key. A key that
 * does not resolve is a 401; a route its scopes do not list is a 403, so a key never reaches
 * routes outside its scopes even when its member could.
 */
async function applyApiKeyIdentity(
  db: NonNullable<FastifyInstance["db"]>,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<"none" | "ok" | "rejected"> {
  const authorization = request.headers.authorization;
  const token = typeof authorization === "string" && authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token.startsWith(API_KEY_PREFIX)) return "none";
  const resolved = await resolveApiKey(db, token);
  if (!resolved) {
    reply.code(401).send(authErrorResponse(AuthErrorCode.AUTH_TOKEN_INVALID, AuthErrorMessage.INVALID_AUTHORIZATION, 401));
    return "rejected";
  }
  if (!scopeAllows(resolved.scopes, request.method, request.url)) {
    reply.code(403).send(errorResponse("This API key's scopes do not allow this request", 403));
    return "rejected";
  }
  request.userId = resolved.userId;
  request.workspaceId = resolved.workspaceId;
  request.role = resolved.role;
  return "ok";
}

export function isPublicRoute(url: string, method?: string): boolean {
  const pathname = url.split("?")[0]!;
  // Only GET /api/v1/team/invites/<token> is public; DELETE and /accept suffix require auth
  const isInviteTokenLookup =
    method === "GET" &&
    /^\/api\/v1\/team\/invites\/[^/]+$/.test(pathname);
  return (
    pathname.startsWith("/api/v1/crm/hubspot/callback") ||
    pathname.startsWith("/api/v1/crm/hubspot/webhook") ||
    pathname.startsWith("/api/v1/billing/webhooks/") ||
    // WB2-026: a workbook's inbound webhook; the route checks that webhook's own token.
    (method === "POST" && /^\/api\/v1\/webhooks\/workbooks\/[^/]+$/.test(pathname)) ||
    // SCIM 2.0 is called by the identity provider with the workspace's SCIM token, not a staff
    // login; scim.service checks that token itself and finds the workspace from it.
    pathname.startsWith("/api/v1/scim/v2/") ||
    // COPS-05: product analytics events; the route checks INTERNAL_SERVICE_TOKEN itself.
    pathname === "/api/v1/internal/product-events" ||
    pathname.startsWith("/api/v1/webhooks/unipile/") ||
    // COPS-07: operational alerts (GCP Cloud Monitoring); the route checks OPS_ALERT_WEBHOOK_SECRET itself.
    pathname === "/api/v1/webhooks/ops-alerts" ||
    // COPS-08: e-sign provider events; the adapter verifies the provider's signature.
    pathname.startsWith("/api/v1/esign/webhooks/") ||
    // Dev-only signed links for contract files (no bucket); the route checks its own HMAC.
    pathname.startsWith("/api/v1/contracts/documents/local/") ||
    pathname.startsWith("/api/v1/track/") ||
    pathname.startsWith("/api/v1/unsubscribe/") ||
    pathname.startsWith("/api/v1/invite-auth/send-otp") ||
    pathname.startsWith("/api/v1/invite-auth/verify-otp") ||
    pathname === "/api/v1/invite-auth/set-password" ||
    // AUTH-BE-14 — signup/login/refresh are unauthenticated by definition; logout reads a
    // refresh cookie, not a Bearer token; logout-all/me carry an own-auth *access* token that
    // this plugin's resolveAuth() (Clerk-only until AUTH-BE-19) cannot verify. Each route in
    // auth-core.routes.ts does its own verification — see that file's header comment. Listed
    // individually (not a "/api/v1/auth/" prefix) so /api/v1/auth/step-up, which genuinely
    // needs the Clerk-authenticated request.userId this plugin sets, stays protected.
    pathname === "/api/v1/auth/signup" ||
    pathname === "/api/v1/auth/login" ||
    pathname === "/api/v1/auth/refresh" ||
    pathname === "/api/v1/auth/logout" ||
    pathname === "/api/v1/auth/logout-all" ||
    pathname === "/api/v1/auth/me" ||
    // AUTH-BE-15 — verify, reset, and OTP are unauthenticated. Confirm/verify issue an
    // own-auth session themselves; they must not pass through the Clerk preHandler.
    pathname === "/api/v1/auth/verify-email/send" ||
    pathname === "/api/v1/auth/verify-email/confirm" ||
    pathname === "/api/v1/auth/password/forgot" ||
    pathname === "/api/v1/auth/password/reset" ||
    pathname === "/api/v1/auth/otp/send" ||
    pathname === "/api/v1/auth/otp/verify" ||
    // AUTH-BE-16 — Google sign-in start and callback are unauthenticated.
    pathname === "/api/v1/auth/google/start" ||
    pathname === "/api/v1/auth/google/callback" ||
    // AUTH-BE-16 (Microsoft, ADR-0007 D7) — Microsoft sign-in start and callback are unauthenticated.
    pathname === "/api/v1/auth/microsoft/start" ||
    pathname === "/api/v1/auth/microsoft/callback" ||
    // AUTH-BE-22 — login discovery runs before the user has authenticated.
    pathname === "/api/v1/auth/discover" ||
    // OAuth callbacks — Google/Microsoft redirect the browser here directly after consent, a
    // top-level navigation that can never carry our Authorization header. These were never
    // reachable without this: the global auth hook 401'd them with "Missing bearer token"
    // before the handler below got a chance to run. Each handler independently verifies the
    // signed `state` param (verifyOAuthState, same HMAC pattern as the already-public HubSpot
    // callback above) — that's the real auth here, not this header.
    pathname.startsWith("/api/v1/calendar/connect/google/callback") ||
    pathname.startsWith("/api/v1/inboxes/connect/google/callback") ||
    pathname.startsWith("/api/v1/inboxes/connect/microsoft/callback") ||
    pathname.startsWith("/api/v1/warmup-tool/oauth/google/callback") ||
    pathname.startsWith("/api/v1/warmup-tool/oauth/microsoft/callback") ||
    // R20.2 — Twilio calls these directly; not signature-verified yet (see dependency doc).
    pathname.startsWith("/api/v1/calls/twiml/") ||
    pathname.startsWith("/api/v1/calls/status") ||
    pathname.startsWith("/api/v1/calls/recording-status") ||
    // AUTH-BE-12 — public JWKS for own-auth token verification (contains no private material).
    pathname === "/.well-known/jwks.json" ||
    // PAPI-110: GitHub's leaked-key reports; the route checks GitHub's signature on the raw body.
    (pathname === GITHUB_SECRET_SCANNING_PATH && method === "POST") ||
    isInviteTokenLookup
  );
}

export { computeAuthorizedParties, normalizeOrigin };

export const authPlugin = fp(async (app) => {
  const config = app.config;

  // PAPI-024: public API keys first — refused outside /api/public, the only credential inside it.
  registerPublicApiAuth(app);

  const authRuntime = authRuntimeFlags({ ...config, appRole: "api" });

  if (authRuntime.AUTH_MODE === "custom") {
    throw new Error("AUTH_MODE=custom is not enabled in apps/api yet — use clerk or dual");
  }

  if (authRuntime.AUTH_USE_STUB) {
    app.log.warn(
      config.AUTH_STUB
        ? "AUTH_STUB=true — JWT disabled, using stub user"
        : "CLERK_SECRET_KEY not set — running in stub mode"
    );
    app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
      // CORS preflight (and any OPTIONS) must never require auth.
      if (request.method === "OPTIONS") return;
      // The public API authenticates only with its own keys (registerPublicApiAuth), never as a member.
      if (isPublicApiPath(request.url)) return;
      if (isHealthRoute(request.url) || isPublicRoute(request.url, request.method)) return;
      if (applyEmailIntelIdentity(request, config)) {
        return;
      }
      if (app.db) {
        const keyed = await applyApiKeyIdentity(app.db, request, reply);
        if (keyed !== "none") return;
      }
      const stubEmail = (request.headers["x-stub-user-email"] as string | undefined) ?? config.AUTH_STUB_EMAIL ?? "stub@example.com";
      const db = app.db;
      if (!db) {
        return reply.code(500).send(errorResponse("Database not available", 500));
      }
      try {
        const result = await resolveOrProvisionUser(db, `stub:${stubEmail}`, stubEmail, "Stub User");
        const workspace = await selectWorkspaceForMember(db, request, result.userId, result, reply);
        if (!workspace) return;
        request.userId = result.userId;
        request.userEmail = result.userEmail;
        request.workspaceId = workspace.workspaceId;
        request.role = workspace.role;
      } catch (err) {
        if (isServiceUnavailableError(err)) {
          app.log.warn({ err }, "Stub user provisioning: database unavailable");
          return reply
            .code(503)
            .header("Retry-After", String(SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS))
            .send(serviceUnavailableResponse(request.id));
        }
        app.log.error({ err }, "Stub user provisioning failed");
        return reply.code(500).send(errorResponse("Stub user provisioning failed", 500));
      }
    });
    app.addHook("preHandler", async (request) => {
      if (!app.db || !request.userId || !request.workspaceId || request.platformContext) return;
      try {
        request.platformContext = await loadPlatformContext(app.db, {
          workspaceId: request.workspaceId,
          userId: request.userId,
        });
      } catch (err) {
        app.log.warn({ err }, "PlatformContext load failed — continuing without it");
      }
    });
    return;
  }

  const resolveAuthConfig = buildApiResolveAuthConfig(config);

  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    // CORS preflight (and any OPTIONS) must never require auth.
    if (request.method === "OPTIONS") {
      return;
    }
    // The public API authenticates only with its own keys (registerPublicApiAuth), never as a member.
    if (isPublicApiPath(request.url)) {
      return;
    }
    if (isHealthRoute(request.url) || isPublicRoute(request.url, request.method)) {
      return;
    }
    if (applyEmailIntelIdentity(request, config)) {
      return;
    }

    const db = app.db;
    if (!db) {
      return reply.code(500).send(errorResponse("Database not available", 500));
    }

    const authorization = request.headers.authorization;
    const token =
      typeof authorization === "string" && authorization.startsWith("Bearer ")
        ? authorization.slice(7)
        : undefined;

    if (!token) {
      return reply
        .code(401)
        .send(authErrorResponse(AuthErrorCode.AUTH_MISSING_TOKEN, AuthErrorMessage.MISSING_BEARER, 401));
    }

    const keyed = await applyApiKeyIdentity(db, request, reply);
    if (keyed !== "none") return;

    // Static-secret admin import auth (/admin/import page in the frontend). Deliberately
    // scoped to import routes only — a leaked ADMIN_IMPORT_SECRET can seed data, nothing else.
    if (token.startsWith("admin_")) {
      const isImportRoute = request.url.split("?")[0]!.startsWith("/api/v1/import/");
      const secret = config.ADMIN_IMPORT_SECRET;
      const targetWorkspaceId = config.ADMIN_IMPORT_WORKSPACE_ID;
      if (!isImportRoute || !secret || !targetWorkspaceId) {
        return reply
          .code(401)
          .send(
            authErrorResponse(
              AuthErrorCode.AUTH_TOKEN_INVALID,
              AuthErrorMessage.INVALID_AUTHORIZATION,
              401
            )
          );
      }
      const provided = token.slice("admin_".length);
      if (!timingSafeEqualStrings(provided, secret)) {
        return reply
          .code(401)
          .send(
            authErrorResponse(
              AuthErrorCode.AUTH_TOKEN_INVALID,
              AuthErrorMessage.INVALID_AUTHORIZATION,
              401
            )
          );
      }
      request.userId = "admin-import";
      request.userEmail = "admin-import@skoutai.internal";
      request.workspaceId = targetWorkspaceId;
      request.role = "admin";
      return;
    }

    // Invite session token (issued after OTP verification) — AUTH-BE-26
    if (token.startsWith("isk_")) {
      const session = await verifyInviteSession(db, token);
      if (!session) {
        return reply
          .code(401)
          .send(
            authErrorResponse(
              AuthErrorCode.AUTH_SESSION_INVALID,
              AuthErrorMessage.SESSION_EXPIRED_OR_INVALID,
              401
            )
          );
      }

      request.userId = session.userId;
      request.userEmail = session.email;
      request.workspaceId = session.workspaceId;
      request.role = session.role;
      return;
    }

    try {
      const identity = await resolveAuth(token, resolveAuthConfig);
      const result = await resolveOrProvisionUser(db, identity);
      const workspace = await selectWorkspaceForMember(db, request, result.userId, result, reply);
      if (!workspace) return;

      request.userId = result.userId;
      request.userEmail = result.userEmail;
      request.workspaceId = workspace.workspaceId;
      request.role = workspace.role;
    } catch (error) {
      app.log.error({ err: error }, "Auth failed");
      if (error instanceof AuthTokenInvalidError) {
        const code = resolveAuthErrorCode(error);
        return reply.code(401).send(authErrorResponse(code, error.message, 401));
      }
      if (error instanceof HttpError) {
        const code = resolveAuthErrorCode(error);
        return reply.code(error.statusCode).send(authErrorResponse(code, error.message, error.statusCode));
      }
      // An unreachable database is a transient outage: answer 503 so clients retry, and never
      // 401, which would tell them the session is invalid.
      if (isServiceUnavailableError(error)) {
        return reply
          .code(503)
          .header("Retry-After", String(SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS))
          .send(serviceUnavailableResponse(request.id));
      }
      // DB errors during provisioning are server failures, not invalid tokens.
      const isDbError =
        typeof error === "object" &&
        error !== null &&
        ("query" in error || (error as { code?: string }).code === "ECONNREFUSED");
      if (isDbError) {
        return reply.code(500).send(errorResponse("User provisioning failed", 500));
      }
      const message = error instanceof Error ? error.message : AuthErrorMessage.INVALID_AUTHORIZATION;
      const code = resolveAuthErrorCode(error, message);
      return reply.code(401).send(authErrorResponse(code, message, 401));
    }
  });

  // §7 — attach PlatformContext after identity is resolved (best-effort; never blocks the request).
  app.addHook("preHandler", async (request) => {
    if (!app.db || !request.userId || !request.workspaceId || request.platformContext) return;
    try {
      request.platformContext = await loadPlatformContext(app.db, {
        workspaceId: request.workspaceId,
        userId: request.userId,
      });
    } catch (err) {
      app.log.warn({ err }, "PlatformContext load failed — continuing without it");
    }
  });
});
