import { BlockList, isIP } from "node:net";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, eq } from "drizzle-orm";
import { schema } from "@skout/db";
import { isPublicApiPath, PUBLIC_API_PREFIX } from "../routes/public-api.routes.js";
import { publicApiError, publicRequestId, type PublicApiErrorCode } from "../public-api/errors.js";
import {
  parsePublicApiKey,
  verifyPublicApiKey,
  verifySignedPublicApiKey,
  type ApiKeyType,
  type VerifyResult,
} from "../services/public-api-keys.service.js";
import { subscriptionAccessBlock } from "../services/cops-subscription-access.js";
import { getRedis, isRedisAvailable } from "../lib/redis.js";
import { createMemoryFailedAuthLimiter, createRedisFailedAuthLimiter, type FailedAuthLimiter } from "../lib/failed-auth-limiter.js";
import { createMemoryNonceStore, createRedisNonceStore, type SignatureNonceStore } from "../lib/signature-nonce-store.js";
import {
  canonicalRequest,
  CONTENT_SHA256_HEADER,
  isContentSha256,
  isSignedAuthorization,
  NONCE_TTL_SECONDS,
  parseSignedAuthorization,
  sha256Hex,
  SIGNATURE_SCHEME,
  SIGNATURE_WINDOW_SECONDS,
} from "../public-api/signing.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set on /api/public/v1 requests authenticated with a public API key (PAPI-024). */
    publicApiKey?: {
      id: string;
      workspaceId: string;
      type: ApiKeyType;
      scopes: string[];
      dailyCreditCap: number | null;
      monthlyCreditCap: number | null;
    };
    /** The body hash a signed request was signed with; the body is checked against it once read (F-6). */
    signedContentSha256?: string;
    /** The key id of that signed request, to count a body mismatch against the key (PT-6). */
    signedKeyId?: string;
  }
}

/** Anything that looks like a public API key, wherever it appears (CONV-1, PRD §9.1 log redaction). */
export const PUBLIC_KEY_PATTERN = /sk_(?:live|test)_[A-Za-z0-9_-]+/;

/** Paths on the public prefix that need no key. */
const UNAUTHENTICATED_PUBLIC_PATHS = new Set([
  `${PUBLIC_API_PREFIX}/health`,
  // The API's root: an index pointing to the docs, for someone who opens it in a browser.
  PUBLIC_API_PREFIX,
  `${PUBLIC_API_PREFIX}/`,
]);

/** Last-used is written at most once a minute per key, off the request path. */
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

function bearer(request: FastifyRequest): string | undefined {
  const h = request.headers.authorization;
  return typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7).trim() : undefined;
}

export function looksLikePublicKey(token: string | undefined): boolean {
  return Boolean(token && /^sk_(?:live|test)_/.test(token));
}

/**
 * True when the client IP is in the key's allowlist (IPv4/IPv6 addresses and CIDR blocks). An empty list
 * allows no IP: every key needs one since security review F-6.
 */
export function ipAllowed(ip: string, allowlist: string[]): boolean {
  if (allowlist.length === 0) return false;
  const addr = ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
  const family = isIP(addr);
  if (!family) return false;
  const list = new BlockList();
  for (const entry of allowlist) {
    const [base, bits] = entry.split("/");
    const type = isIP(base ?? "") === 6 ? "ipv6" : "ipv4";
    try {
      if (bits === undefined) list.addAddress(base!, type);
      else list.addSubnet(base!, Number(bits), type);
    } catch {
      // a malformed entry never widens access
    }
  }
  return list.check(addr, family === 6 ? "ipv6" : "ipv4");
}

/** `sk_live_<prefix>` / `sk_test_<prefix>` named by the request, or null when it names no well-formed key. */
export function requestKeyId(signed: { type: string; prefix: string } | null, token: string | undefined): string | null {
  if (signed) return `sk_${signed.type}_${signed.prefix}`;
  const parsed = token ? parsePublicApiKey(token) : null;
  return parsed ? `sk_${parsed.type}_${parsed.prefix}` : null;
}

/** The failed-auth limiter's subject for one key from one IP (PT-6). */
export function keySubject(ip: string, keyId: string | undefined | null): string {
  return keyId ? `${ip}|${keyId}` : ip;
}

function fail(reply: FastifyReply, request: FastifyRequest, code: PublicApiErrorCode, message: string, statusOverride?: number) {
  request.publicErrorCode = code;
  const { status, body } = publicApiError(code, message, publicRequestId(request.id));
  return reply.code(statusOverride ?? status).header("cache-control", "no-store").send(body);
}

export interface PublicApiAuthOptions {
  /** Failed-auth limiter (PAPI-025); by default Redis when reachable, else per-process memory. */
  limiter?: FailedAuthLimiter;
  /** Nonces of signed requests (F-6); by default Redis when reachable, else per-process memory. */
  nonces?: SignatureNonceStore;
  /** The clock signed requests' timestamps are checked against; tests move it. */
  now?: () => number;
}

const VERIFY_MESSAGES = {
  authentication_failed: "The API key is not valid.",
  key_revoked: "This API key has been revoked.",
  key_expired: "This API key has expired. Rotate or create a new one.",
  key_suspended: "This API key has been suspended by Skout. Contact support to restore it.",
} as const;

const SIGNING_DOCS = "https://www.skoutai.io/docs/api/authentication";

function defaultNonces(app: FastifyInstance): () => Promise<SignatureNonceStore> {
  let made: Promise<SignatureNonceStore> | null = null;
  return () =>
    (made ??= (async () => {
      const redis = app.config.REDIS_URL && (await isRedisAvailable(app.config)) ? getRedis(app.config) : null;
      return redis ? createRedisNonceStore(redis) : createMemoryNonceStore();
    })());
}

function defaultLimiter(app: FastifyInstance): () => Promise<FailedAuthLimiter> {
  let made: Promise<FailedAuthLimiter> | null = null;
  const limits = {
    perMinute: app.config.PUBLIC_API_FAILED_AUTH_PER_MINUTE ?? 20,
    blockMinutes: app.config.PUBLIC_API_FAILED_AUTH_BLOCK_MINUTES ?? 15,
  };
  return () =>
    (made ??= (async () => {
      const redis = app.config.REDIS_URL && (await isRedisAvailable(app.config)) ? getRedis(app.config) : null;
      return redis ? createRedisFailedAuthLimiter(redis, limits) : createMemoryFailedAuthLimiter(limits);
    })());
}

/**
 * PAPI-024 (public API PRD §9.1, §9.2, KEY-11, ADD-5). An onRequest hook, registered in the auth plugin:
 * - A public key (sk_live_/sk_test_) anywhere outside /api/public is refused with 401, on every
 *   route, so an internal route can never become reachable with one.
 * - On /api/public/v1 the only credential is the public key in the Authorization header. Cookies,
 *   app JWTs and CustomerOps keys are not accepted, and a key in the query string is refused.
 * - The key must verify (cached, PAPI-023), and then: the client IP must be in its allowlist, the
 *   workspace must have the add-on and not be suspended, and the member who created it must still
 *   belong to the workspace.
 * The workspace comes only from the key (§9.2). Failed authentications are counted per IP and an IP
 * over the limit gets 429 on the public path for the block period (PAPI-025).
 *
 * Security review F-6: a live key is never sent. Live requests are signed (`Authorization: Skout-HMAC-SHA256
 * ...`, see signing.ts): the timestamp must be within 5 minutes, the nonce new, and the body must match the
 * signed hash (checked in preValidation, once the body is read). `Bearer sk_live_...` is refused. Test keys
 * may sign or use Bearer, for the docs' "Try it". Every key needs an IP allowlist.
 */
export function registerPublicApiAuth(app: FastifyInstance, opts: PublicApiAuthOptions = {}): void {
  const lastUsedWritten = new Map<string, number>();
  const getLimiter = opts.limiter ? async () => opts.limiter! : defaultLimiter(app);
  const getNonces = opts.nonces ? async () => opts.nonces! : defaultNonces(app);
  const clock = opts.now ?? Date.now;

  // F-6: once the body is read, it must be the one that was signed. Runs before the handler, so nothing is
  // charged for a request that fails here.
  app.addHook("preValidation", async (request, reply) => {
    const signed = request.signedContentSha256;
    if (!signed) return;
    const raw = (request as FastifyRequest & { rawBody?: string }).rawBody ?? "";
    if (sha256Hex(raw) === signed) return;
    const limiter = await getLimiter();
    const subject = keySubject(request.ip, request.signedKeyId);
    await limiter.recordFailure(subject).catch((err: unknown) => app.log.warn({ err }, "could not record failed authentication"));
    request.publicApiKey = undefined;
    return fail(reply, request, "authentication_failed", `The body doesn't match ${CONTENT_SHA256_HEADER}. Hash the exact bytes you send.`);
  });

  // onRequest: before body parsing and schema validation, so no route can answer first.
  app.addHook("onRequest", async (request, reply) => {
    const token = bearer(request);
    const onPublicPath = isPublicApiPath(request.url);

    if (!onPublicPath) {
      if (looksLikePublicKey(token)) {
        return reply.code(401).send({
          error: "unauthorized",
          code: "public_key_not_allowed",
          message: "Public API keys only work on /api/public/v1.",
          statusCode: 401,
        });
      }
      return;
    }

    if (request.method === "OPTIONS") return;
    const pathname = request.url.split("?")[0]!;
    if (UNAUTHENTICATED_PUBLIC_PATHS.has(pathname)) return;

    const authorization = request.headers.authorization;
    const signed = isSignedAuthorization(authorization) ? parseSignedAuthorization(authorization) : null;
    const keyId = requestKeyId(signed, token);

    // PAPI-025 (RL-3), PT-6: failures that guess at keys are counted per IP, and the IP is blocked on this path.
    // Failures of a key that exists (wrong secret or signature, old timestamp, replay, live key sent as Bearer)
    // are counted per IP and key, so one customer's broken client can't lock out others behind the same IP.
    const limiter = await getLimiter();
    const blocks = await Promise.all([
      limiter.blockedFor(request.ip).catch(() => 0),
      keyId ? limiter.blockedFor(keySubject(request.ip, keyId)).catch(() => 0) : 0,
    ]);
    if (blocks[0] > 0 || blocks[1] > 0) {
      reply.header("retry-after", String(Math.max(...blocks)));
      return fail(
        reply,
        request,
        "rate_limited",
        blocks[0] > 0
          ? "Too many failed authentication attempts from this IP address. Try again later."
          : "Too many failed authentication attempts with this key from this IP address. Try again later."
      );
    }
    /** Whether a failure is counted against the IP and key (true) or the IP alone (false). */
    let perKey = false;
    /** Refuses the request and, for a failed authentication (401), counts it (PT-6). */
    const deny = async (code: PublicApiErrorCode, message: string) => {
      if (publicApiError(code, message, "").status === 401) {
        const subject = perKey && keyId ? keySubject(request.ip, keyId) : request.ip;
        await limiter.recordFailure(subject).catch((err: unknown) => app.log.warn({ err }, "could not record failed authentication"));
      }
      return fail(reply, request, code, message);
    };

    const query = request.url.includes("?") ? request.url.slice(request.url.indexOf("?")) : "";
    let decodedQuery: string;
    try {
      decodedQuery = decodeURIComponent(query);
    } catch {
      // PT-2: a malformed escape such as %E0%A4%A is the client's mistake, not a 500.
      return fail(reply, request, "invalid_request", "The query string has a malformed percent-encoding.", 400);
    }
    if (PUBLIC_KEY_PATTERN.test(decodedQuery)) {
      return deny("authentication_failed", "Send the API key in the Authorization header, never in the URL. Revoke this key.");
    }
    if (isSignedAuthorization(authorization) && !signed) {
      return deny("authentication_failed", `The Authorization header is not a valid ${SIGNATURE_SCHEME} signature. See ${SIGNING_DOCS}.`);
    }
    if (!signed) {
      if (!token || !looksLikePublicKey(token)) {
        return deny("authentication_failed", `Sign each request with your key (${SIGNATURE_SCHEME}), or send a test key as: Authorization: Bearer sk_test_...`);
      }
      if (token.startsWith("sk_live_")) {
        // Not checked against the database, so it tells a guesser nothing: count it against the key.
        perKey = true;
        return deny(
          "authentication_failed",
          `Live keys sign each request instead of sending the key (${SIGNING_DOCS}). If this key went over a network you don't trust, rotate it.`
        );
      }
    }
    const contentSha256 = request.headers[CONTENT_SHA256_HEADER];
    if (signed) {
      // These are refused before any check of the key, so they tell a guesser nothing either.
      perKey = true;
      if (!isContentSha256(contentSha256)) {
        return deny("authentication_failed", `Send ${CONTENT_SHA256_HEADER}: the hex SHA-256 of the body (of an empty string when there is none).`);
      }
      if (Math.abs(clock() / 1000 - signed.timestamp) > SIGNATURE_WINDOW_SECONDS) {
        return deny("authentication_failed", "The request's timestamp is more than 5 minutes from Skout's clock. Check your clock and sign again.");
      }
    }
    const db = app.db;
    if (!db) return deny("internal_error", "The API is not available.");
    if (!app.config.API_KEY_PEPPER) return deny("internal_error", "The API is not available.");

    const cache = app.publicKeyCache;
    const keyCfg = {
      pepper: app.config.API_KEY_PEPPER,
      maxActiveKeys: app.config.PUBLIC_API_MAX_ACTIVE_KEYS,
      lookup: cache ? (prefix: string) => cache.get(prefix) : undefined,
    };
    const verified: VerifyResult = signed
      ? await verifySignedPublicApiKey(
          db,
          keyCfg,
          signed,
          canonicalRequest(request.method, request.url, signed.timestamp, signed.nonce, contentSha256 as string)
        )
      : await verifyPublicApiKey(db, keyCfg, token!);
    if (!verified.ok) {
      // An unknown key is a guess: count it against the IP. A known key's failures stay with that key.
      perKey = verified.keyFound;
      const message =
        signed && verified.error === "authentication_failed"
          ? `The signature doesn't match. Sign the method, path and query exactly as sent (${SIGNING_DOCS}).`
          : VERIFY_MESSAGES[verified.error];
      return deny(verified.error, message);
    }
    const key = verified.key;
    perKey = true;

    if (key.ipAllowlist.length === 0) {
      return deny("ip_not_allowed", "This key has no IP allowlist, so it works from no address. Add one in Settings → Developers.");
    }
    if (!ipAllowed(request.ip, key.ipAllowlist)) {
      return deny("ip_not_allowed", "Requests from this IP address are not allowed for this key.");
    }

    if (signed) {
      let fresh: boolean;
      try {
        fresh = await (await getNonces()).claim(key.id, signed.nonce, NONCE_TTL_SECONDS);
      } catch (err) {
        // Without the nonce store a replay can't be told apart, so refuse rather than accept.
        request.log.error({ err }, "signature nonce store unavailable");
        return fail(reply, request, "upstream_unavailable", "The API can't check signed requests right now. Try again shortly.");
      }
      if (!fresh) return deny("authentication_failed", "This request was already received. Sign each request with a new nonce.");
      request.signedContentSha256 = contentSha256 as string;
      request.signedKeyId = keyId ?? undefined;
    }

    const addonEnabled =
      verified.addonEnabled ??
      Boolean(
        (
          await db
            .select({ on: schema.workspaceApiSettings.addonEnabled })
            .from(schema.workspaceApiSettings)
            .where(eq(schema.workspaceApiSettings.workspaceId, key.workspaceId))
            .limit(1)
        )[0]?.on
      );
    if (!addonEnabled) return deny("addon_disabled", "The API add-on is not enabled for this workspace.");

    if (await subscriptionAccessBlock(db, key.workspaceId)) {
      return deny("workspace_suspended", "This workspace is suspended. Settle its subscription to use the API.");
    }

    // KEY-11: the key stops working when the member who created it leaves the workspace.
    const [member] = key.createdBy
      ? await db
          .select({ userId: schema.workspaceMembers.userId })
          .from(schema.workspaceMembers)
          .where(and(eq(schema.workspaceMembers.workspaceId, key.workspaceId), eq(schema.workspaceMembers.userId, key.createdBy)))
          .limit(1)
      : [];
    if (!member) return deny("key_revoked", "This API key stopped working because its creator left the workspace.");

    request.publicApiKey = {
      id: key.id,
      workspaceId: key.workspaceId,
      type: key.type as ApiKeyType,
      scopes: key.scopes,
      dailyCreditCap: key.dailyCreditCap,
      monthlyCreditCap: key.monthlyCreditCap,
    };
    request.workspaceId = key.workspaceId;

    const now = Date.now();
    if ((lastUsedWritten.get(key.id) ?? 0) + LAST_USED_WRITE_INTERVAL_MS < now) {
      lastUsedWritten.set(key.id, now);
      void db
        .update(schema.apiKeys)
        .set({ lastUsedAt: new Date(now), lastUsedIp: request.ip })
        .where(eq(schema.apiKeys.id, key.id))
        .catch((err: unknown) => app.log.warn({ err }, "could not record API key last use"));
    }
  });
}
