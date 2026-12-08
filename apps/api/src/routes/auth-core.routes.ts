/**
 * AUTH-BE-14 — core own-auth endpoints: signup, login, refresh, logout, logout-all, me.
 *
 * Behind AUTH_CUSTOM_ENABLED (default off, §3/Ground Rule 8) — every route here 404s until the
 * flag is on, so this ships dark alongside the still-authoritative Clerk path.
 *
 * These routes are deliberately NOT reached through the global Clerk-only preHandler
 * (plugins/auth.ts's authPlugin): signup/login/refresh are unauthenticated by definition, logout
 * reads a refresh *cookie* rather than a Bearer token, and logout-all/me carry an own-auth
 * *access* token that plugins/auth.ts's resolveAuth() cannot verify yet (that dispatch wiring is
 * AUTH-BE-19's job — see token.service.ts's TODO). All six routes are added to
 * plugins/auth.ts's isPublicRoute() allowlist and each does its own verification inline.
 *
 * AUTH-BE-15 landed the verify/reset/OTP endpoints, so password login now refuses an unverified
 * email with AUTH_EMAIL_NOT_VERIFIED after the password checks out. Signup still records
 * auth_identities.emailVerifiedAt as null until verify-email/confirm or otp/verify sets it.
 */
import { earlyAccessGateEnabled } from "../config/early-access.js";
import { findOpsWorkspace, opsAccessState } from "../services/ops-access.service.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { and, desc, eq, isNull, ne } from "drizzle-orm";
import { schema } from "@skout/db";
import type { Db } from "@skout/db";
import {
  AuthErrorCode,
  authErrorResponse,
  emitAuthLoginMetric,
  HttpError,
  resolveOrProvisionUser,
} from "@skout/auth";
import type { Env } from "../config/env.js";
import { errorResponse, successResponse } from "../utils/http.js";
import {
  checkPasswordPolicy,
  hashPassword,
  verifyPassword,
  verifyUnknownUser,
} from "../services/credential.service.js";
import { signAccessToken, verifyAccessToken, ACCESS_TOKEN_TTL_SECONDS } from "../services/token.service.js";
import {
  createSession,
  isSessionRevoked,
  logEvent,
  revokeAllSessionsForUser,
  revokeSession,
  rotateRefreshToken,
} from "../services/session.service.js";
import {
  ACCOUNT_FAILURE_THRESHOLD,
  ACCOUNT_LOCK_SECONDS,
  clearIpFailures,
  isIpLocked,
  recordIpFailureAndCheckLocked,
} from "../services/auth-lockout.service.js";
import { isPasswordEmailVerified, issueVerificationToken, VERIFICATION_TTL_MINUTES } from "../services/auth-recovery.service.js";
import { buildAuthLinkEmail, sendMail } from "../services/mail.service.js";
import { createLogger } from "@skout/observability";
import { productAppUrl } from "../utils/app-url.js";

const log = createLogger("auth-core.routes");

function appBase(config: Env): string {
  return productAppUrl(config.FRONTEND_URL || "http://localhost:3000");
}

const { users, userCredentials, authRefreshTokens, authSessions } = schema;

const REFRESH_COOKIE_NAME = "skout_refresh";
const CSRF_COOKIE_NAME = "skout_csrf";
const COOKIE_PATH = "/api/v1/auth";

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function requestMeta(request: FastifyRequest) {
  return { ip: request.ip, userAgent: request.headers["user-agent"] as string | undefined };
}

function refreshCookieOptions(config: Env) {
  return {
    httpOnly: true,
    secure: config.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: COOKIE_PATH,
  };
}

/** Non-HttpOnly by design — the double-submit CSRF pattern requires client JS to read this
 *  value back and echo it in the x-csrf-token header; it is not itself a secret credential
 *  (the refresh cookie is, and stays HttpOnly). */
function csrfCookieOptions(config: Env) {
  return {
    httpOnly: false,
    secure: config.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: COOKIE_PATH,
  };
}

function newCsrfToken(): string {
  return randomBytes(24).toString("base64url");
}

/** Creates a session, sets the refresh + CSRF cookies, and returns the access token. Shared
 *  with AUTH-BE-15 confirm/verify so those land the user the same way login does. */
export async function issueOwnAuthSession(
  db: Db,
  config: Env,
  reply: FastifyReply,
  userId: string,
  meta: { ip: string; userAgent?: string }
): Promise<{ accessToken: string; expiresIn: number; sessionId: string }> {
  const session = await createSession(db, config, userId, meta);
  const accessToken = await signAccessToken({ sub: userId, sid: session.sessionId }, config);
  setAuthCookies(reply, config, session.refreshToken);
  return { accessToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, sessionId: session.sessionId };
}

function setAuthCookies(reply: FastifyReply, config: Env, refreshToken: string): string {
  const csrf = newCsrfToken();
  reply.setCookie(REFRESH_COOKIE_NAME, refreshToken, refreshCookieOptions(config));
  reply.setCookie(CSRF_COOKIE_NAME, csrf, csrfCookieOptions(config));
  return csrf;
}

export function clearAuthCookies(reply: FastifyReply, config: Env): void {
  reply.clearCookie(REFRESH_COOKIE_NAME, { path: COOKIE_PATH });
  reply.clearCookie(CSRF_COOKIE_NAME, { path: COOKIE_PATH });
}

/** Double-submit CSRF check for the two cookie-authenticated, state-changing endpoints
 *  (refresh, logout) — the cookie value and the header must both be present and match. A
 *  cross-site form/script can make the browser send the cookie automatically but cannot read
 *  it to also set the header, which is what breaks a forged request. */
function checkCsrf(request: FastifyRequest): boolean {
  const cookieValue = request.cookies?.[CSRF_COOKIE_NAME];
  const header = request.headers["x-csrf-token"];
  if (!cookieValue || typeof header !== "string" || !header) return false;
  return cookieValue === header;
}

/** Shared verification for the two Bearer-authenticated routes (logout-all, me): verify the
 *  own-auth access token, confirm its session hasn't been revoked, and load the user +
 *  workspace membership. Throws HttpError with a §3 code as its message on any failure — callers
 *  turn that into the auth error envelope. */
async function requireOwnAuthUser(
  request: FastifyRequest,
  app: FastifyInstance
): Promise<{ userId: string; sessionId: string; email: string; fullName: string | null; workspaceId?: string; role?: string }> {
  const config = app.config;
  const authorization = request.headers.authorization;
  const token =
    typeof authorization === "string" && authorization.startsWith("Bearer ")
      ? authorization.slice(7)
      : undefined;
  if (!token) {
    throw new HttpError(AuthErrorCode.AUTH_MISSING_TOKEN, 401);
  }

  const verified = await verifyAccessToken(token, config); // throws AUTH_TOKEN_INVALID/EXPIRED
  const db = app.db;
  if (!db) throw new HttpError("Database unavailable", 503);

  const revoked = await isSessionRevoked(db, config, verified.sid);
  if (revoked) {
    throw new HttpError(AuthErrorCode.AUTH_SESSION_REVOKED, 401);
  }

  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      fullName: users.fullName,
      status: users.status,
      isBlocked: users.isBlocked,
    })
    .from(users)
    .where(eq(users.id, verified.sub))
    .limit(1);

  if (!user || user.status !== "active" || user.isBlocked) {
    throw new HttpError(AuthErrorCode.AUTH_ACCOUNT_BLOCKED, 403);
  }

  const [membership] = await db
    .select({ workspaceId: schema.workspaceMembers.workspaceId, role: schema.workspaceMembers.role })
    .from(schema.workspaceMembers)
    .where(eq(schema.workspaceMembers.userId, user.id))
    .limit(1);

  return {
    userId: user.id,
    sessionId: verified.sid,
    email: user.email,
    fullName: user.fullName,
    workspaceId: membership?.workspaceId,
    role: membership?.role,
  };
}

function sendAuthHttpError(reply: FastifyReply, err: HttpError) {
  const code = (Object.values(AuthErrorCode) as string[]).includes(err.message)
    ? (err.message as (typeof AuthErrorCode)[keyof typeof AuthErrorCode])
    : AuthErrorCode.AUTH_TOKEN_INVALID;
  return reply.code(err.statusCode).send(authErrorResponse(code, err.message, err.statusCode));
}

const signupBodySchema = z.object({
  email: z.string().trim().email(),
  password: z.string(),
  fullName: z.string().trim().min(1).max(200).optional(),
});

const loginBodySchema = z.object({
  email: z.string().trim().email(),
  password: z.string(),
});

const changePasswordBodySchema = z.object({
  currentPassword: z.string(),
  newPassword: z.string(),
});

export async function authCoreRoutes(app: FastifyInstance) {
  function requireEnabled(reply: FastifyReply): boolean {
    if (!app.config.AUTH_CUSTOM_ENABLED) {
      reply.code(404).send(errorResponse("Not found", 404));
      return false;
    }
    return true;
  }

  // --- POST /auth/signup --------------------------------------------------------------
  app.post(
    "/auth/signup",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      if (!requireEnabled(reply)) return;
      const config = app.config;
      const db = app.db;
      if (!db) return reply.code(503).send(errorResponse("Database unavailable", 503));

      const parsed = signupBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send(errorResponse("Invalid signup payload", 400, parsed.error.flatten()));
      }
      const email = normalizeEmail(parsed.data.email);
      const meta = requestMeta(request);

      if (await isIpLocked(config, meta.ip)) {
        await logEvent(db, config, null, "signup_failure", meta, { email, reason: "ip_rate_limited" });
        return reply
          .code(429)
          .send(authErrorResponse(AuthErrorCode.AUTH_RATE_LIMITED, "Too many attempts. Try again later.", 429));
      }

      const policy = checkPasswordPolicy(parsed.data.password);
      if (!policy.ok) {
        await logEvent(db, config, null, "signup_failure", meta, { email, reason: "policy_rejected" });
        return reply.code(400).send(errorResponse(policy.reasons[0] ?? "Password does not meet policy", 400, policy));
      }

      // Pre-check: an existing password credential means this email already has an own-auth
      // account — signup must not silently overwrite it (that would be an account takeover by
      // anyone who merely knows the email). A user row with NO credentials yet (lazily
      // provisioned by Clerk/invite/import) is fine to attach a password to.
      const [existingUser] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);
      if (existingUser) {
        const [existingCred] = await db
          .select({ userId: userCredentials.userId })
          .from(userCredentials)
          .where(eq(userCredentials.userId, existingUser.id))
          .limit(1);
        if (existingCred) {
          await recordIpFailureAndCheckLocked(config, meta.ip);
          await logEvent(db, config, existingUser.id, "signup_failure", meta, {
            email,
            reason: "account_exists",
          });
          return reply.code(409).send(errorResponse("An account with this email already exists.", 409));
        }
      }

      const hashResult = await hashPassword(parsed.data.password);

      const result = await resolveOrProvisionUser(db, {
        provider: "password",
        subject: email,
        email,
        emailVerified: false,
        name: parsed.data.fullName,
      }, undefined, undefined, undefined, earlyAccessGateEnabled(config) ? { selfSignup: { method: "password" } } : {});

      const [credRow] = await db
        .insert(userCredentials)
        .values({
          userId: result.userId,
          passwordHash: hashResult.hash,
          hashAlgo: hashResult.algo,
          hashParams: hashResult.params,
        })
        .onConflictDoNothing({ target: userCredentials.userId })
        .returning({ userId: userCredentials.userId });

      if (!credRow) {
        // Lost a race against a concurrent signup/credential-attach for the same user.
        await logEvent(db, config, result.userId, "signup_failure", meta, {
          email,
          reason: "account_exists_race",
        });
        return reply.code(409).send(errorResponse("An account with this email already exists.", 409));
      }

      await clearIpFailures(config, meta.ip);
      await logEvent(db, config, result.userId, "signup", meta, { email });

      // §3: signup responds 201 "+ verification email". BE-14 previously stopped short of
      // actually sending it, leaving new accounts permanently unverified (BE-14 already refuses
      // password login until AUTH-BE-15's verify-email/confirm or otp/verify runs). Fire-and-
      // forget like AUTH-BE-15's own send endpoints: never let SES latency slow the signup
      // response, and a delivery failure here must not fail account creation, which already
      // succeeded.
      const verifyRaw = await issueVerificationToken(db, config, result.userId, "email_verify");
      const verifyMessage = buildAuthLinkEmail({
        to: email,
        url: `${appBase(config)}/verify-email?token=${encodeURIComponent(verifyRaw)}`,
        title: "Verify your Skout AI email",
        intro: "Confirm this is your email address to finish creating your Skout AI account.",
        buttonLabel: "Verify email",
        expiresInMinutes: VERIFICATION_TTL_MINUTES,
      });
      void sendMail(config, verifyMessage).catch((err) =>
        log.warn("Failed to send signup verification email", { reason: (err as Error)?.name })
      );

      return reply.code(201).send(successResponse({ userId: result.userId }));
    }
  );

  // --- POST /auth/login ----------------------------------------------------------------
  app.post(
    "/auth/login",
    { config: { rateLimit: { max: 15, timeWindow: "1 minute" } } },
    async (request, reply) => {
      if (!requireEnabled(reply)) return;
      const config = app.config;
      const db = app.db;
      if (!db) return reply.code(503).send(errorResponse("Database unavailable", 503));

      const parsed = loginBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send(errorResponse("Invalid login payload", 400, parsed.error.flatten()));
      }
      const email = normalizeEmail(parsed.data.email);
      const meta = requestMeta(request);

      const genericInvalid = () =>
        reply
          .code(401)
          .send(
            authErrorResponse(AuthErrorCode.AUTH_INVALID_CREDENTIALS, "Invalid email or password.", 401)
          );

      if (await isIpLocked(config, meta.ip)) {
        emitAuthLoginMetric({ result: "failure" });
        await logEvent(db, config, null, "login_failure", meta, { email, reason: "ip_rate_limited" });
        return reply
          .code(429)
          .send(authErrorResponse(AuthErrorCode.AUTH_RATE_LIMITED, "Too many attempts. Try again later.", 429));
      }

      const [row] = await db
        .select({
          userId: users.id,
          email: users.email,
          status: users.status,
          isBlocked: users.isBlocked,
          passwordHash: userCredentials.passwordHash,
          hashAlgo: userCredentials.hashAlgo,
          hashParams: userCredentials.hashParams,
          failedAttempts: userCredentials.failedAttempts,
          lockedUntil: userCredentials.lockedUntil,
        })
        .from(users)
        .innerJoin(userCredentials, eq(userCredentials.userId, users.id))
        .where(eq(users.email, email))
        .limit(1);

      if (!row) {
        // No account (or no password credential) for this email — run the same-cost dummy
        // comparison so response time can't distinguish "no such account" from "wrong password".
        await verifyUnknownUser(parsed.data.password);
        const ipLocked = await recordIpFailureAndCheckLocked(config, meta.ip);
        emitAuthLoginMetric({ result: "failure" });
        await logEvent(db, config, null, "login_failure", meta, { email, reason: "no_account" });
        if (ipLocked) {
          return reply
            .code(429)
            .send(authErrorResponse(AuthErrorCode.AUTH_RATE_LIMITED, "Too many attempts. Try again later.", 429));
        }
        return genericInvalid();
      }

      if (row.lockedUntil && row.lockedUntil.getTime() > Date.now()) {
        // Locked from repeated failures — signalled as rate-limited (not a distinct "locked"
        // code) so this can't be used to distinguish "wrong password" from "account locked".
        emitAuthLoginMetric({ result: "failure", userId: row.userId });
        await logEvent(db, config, row.userId, "login_failure", meta, { email, reason: "account_locked" });
        return reply
          .code(429)
          .send(authErrorResponse(AuthErrorCode.AUTH_RATE_LIMITED, "Too many attempts. Try again later.", 429));
      }

      const verify = await verifyPassword(parsed.data.password, {
        passwordHash: row.passwordHash,
        hashAlgo: row.hashAlgo,
        hashParams: row.hashParams,
      });

      if (!verify.valid) {
        const nextFailed = row.failedAttempts + 1;
        const lockedUntil = nextFailed >= ACCOUNT_FAILURE_THRESHOLD
          ? new Date(Date.now() + ACCOUNT_LOCK_SECONDS * 1000)
          : null;
        await db
          .update(userCredentials)
          .set({ failedAttempts: nextFailed, lockedUntil, updatedAt: new Date() })
          .where(eq(userCredentials.userId, row.userId));
        const ipLocked = await recordIpFailureAndCheckLocked(config, meta.ip);
        emitAuthLoginMetric({ result: "failure", userId: row.userId });
        await logEvent(db, config, row.userId, "login_failure", meta, { email, reason: "bad_password" });
        if (ipLocked) {
          return reply
            .code(429)
            .send(authErrorResponse(AuthErrorCode.AUTH_RATE_LIMITED, "Too many attempts. Try again later.", 429));
        }
        return genericInvalid();
      }

      if (row.status !== "active" || row.isBlocked) {
        emitAuthLoginMetric({ result: "failure", userId: row.userId });
        await logEvent(db, config, row.userId, "login_failure", meta, { email, reason: "account_blocked" });
        return reply
          .code(403)
          .send(authErrorResponse(AuthErrorCode.AUTH_ACCOUNT_BLOCKED, "Account is inactive or blocked", 403));
      }

      if (verify.needsRehash) {
        const rehash = await hashPassword(parsed.data.password);
        await db
          .update(userCredentials)
          .set({
            passwordHash: rehash.hash,
            hashAlgo: rehash.algo,
            hashParams: rehash.params,
            passwordUpdatedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(userCredentials.userId, row.userId));
      }

      await db
        .update(userCredentials)
        .set({ failedAttempts: 0, lockedUntil: null, updatedAt: new Date() })
        .where(eq(userCredentials.userId, row.userId));
      await clearIpFailures(config, meta.ip);

      if (!(await isPasswordEmailVerified(db, row.userId))) {
        emitAuthLoginMetric({ result: "failure", userId: row.userId });
        await logEvent(db, config, row.userId, "login_failure", meta, { email, reason: "email_not_verified" });
        return reply
          .code(403)
          .send(
            authErrorResponse(
              AuthErrorCode.AUTH_EMAIL_NOT_VERIFIED,
              "Verify your email before signing in.",
              403
            )
          );
      }

      const session = await issueOwnAuthSession(db, config, reply, row.userId, meta);
      emitAuthLoginMetric({ result: "success", userId: row.userId });
      await logEvent(db, config, row.userId, "login_success", meta, { email, sessionId: session.sessionId });

      return reply.send(successResponse({ accessToken: session.accessToken, expiresIn: session.expiresIn }));
    }
  );

  // --- POST /auth/refresh ---------------------------------------------------------------
  app.post(
    "/auth/refresh",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      if (!requireEnabled(reply)) return;
      const config = app.config;
      const db = app.db;
      if (!db) return reply.code(503).send(errorResponse("Database unavailable", 503));

      if (!checkCsrf(request)) {
        return reply.code(403).send(errorResponse("Missing or invalid CSRF token", 403));
      }

      const rawToken = request.cookies?.[REFRESH_COOKIE_NAME];
      if (!rawToken) {
        return reply
          .code(401)
          .send(authErrorResponse(AuthErrorCode.AUTH_MISSING_TOKEN, "Missing refresh cookie", 401));
      }

      try {
        const rotated = await rotateRefreshTokenChecked(db, config, rawToken, requestMeta(request));
        const accessToken = await signAccessToken(
          { sub: rotated.userId, sid: rotated.sessionId },
          config
        );
        setAuthCookies(reply, config, rotated.refreshToken);
        return reply.send(successResponse({ accessToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS }));
      } catch (err) {
        if (err instanceof HttpError) {
          clearAuthCookies(reply, config);
          if (err.statusCode === 409) {
            return reply
              .code(409)
              .send(errorResponse(err.message, 409));
          }
          return sendAuthHttpError(reply, err);
        }
        throw err;
      }
    }
  );

  // --- POST /auth/logout -----------------------------------------------------------------
  app.post("/auth/logout", async (request, reply) => {
    if (!requireEnabled(reply)) return;
    const config = app.config;
    const db = app.db;
    if (!db) return reply.code(503).send(errorResponse("Database unavailable", 503));

    if (!checkCsrf(request)) {
      return reply.code(403).send(errorResponse("Missing or invalid CSRF token", 403));
    }

    const rawToken = request.cookies?.[REFRESH_COOKIE_NAME];
    if (rawToken) {
      const sessionId = await findSessionIdForRawToken(db, config, rawToken);
      if (sessionId) {
        await revokeSession(db, config, sessionId, "logout", requestMeta(request));
      }
    }
    clearAuthCookies(reply, config);
    return reply.code(204).send();
  });

  // --- POST /auth/logout-all --------------------------------------------------------------
  app.post("/auth/logout-all", async (request, reply) => {
    if (!requireEnabled(reply)) return;
    const config = app.config;
    const db = app.db;
    if (!db) return reply.code(503).send(errorResponse("Database unavailable", 503));

    try {
      const identity = await requireOwnAuthUser(request, app);
      await revokeAllSessionsForUser(db, config, identity.userId, "logout_all", requestMeta(request));
      return reply.code(204).send();
    } catch (err) {
      if (err instanceof HttpError) return sendAuthHttpError(reply, err);
      throw err;
    }
  });

  // --- GET /auth/me ------------------------------------------------------------------------
  app.get("/auth/me", async (request, reply) => {
    if (!requireEnabled(reply)) return;
    try {
      const identity = await requireOwnAuthUser(request, app);
      // COPS-15: the ops portal decides at sign-in from these two flags.
      const ops = app.db && identity.workspaceId ? await opsAccessState(app.db, app.config, identity.workspaceId, identity.userId) : null;
      // A staff member who also has their own workspace: Ops access lives in the Skout workspace,
      // so the ops portal works there (opsWorkspaceId). The product app keeps using workspaceId.
      const opsWorkspace = app.db && !ops?.allowed ? await findOpsWorkspace(app.db, app.config, identity.userId) : null;
      return reply.send(
        successResponse({
          userId: identity.userId,
          email: identity.email,
          fullName: identity.fullName,
          workspaceId: identity.workspaceId,
          role: identity.role,
          opsAccess: (ops?.allowed ?? false) || !!opsWorkspace,
          opsWorkspaceId: ops?.allowed ? identity.workspaceId : opsWorkspace?.workspaceId ?? null,
          opsRole: ops?.allowed ? identity.role : opsWorkspace?.role ?? null,
          opsAccessEnforced: ops?.enforced ?? false,
        })
      );
    } catch (err) {
      if (err instanceof HttpError) return sendAuthHttpError(reply, err);
      throw err;
    }
  });

  // --- GET /auth/sessions — AUTH-FE-13 (active-sessions list) ------------------------------
  app.get("/auth/sessions", async (request, reply) => {
    if (!requireEnabled(reply)) return;
    const db = app.db;
    if (!db) return reply.code(503).send(errorResponse("Database unavailable", 503));

    try {
      const identity = await requireOwnAuthUser(request, app);
      const rows = await db
        .select({
          id: authSessions.id,
          createdAt: authSessions.createdAt,
          lastUsedAt: authSessions.lastUsedAt,
          idleExpiresAt: authSessions.idleExpiresAt,
        })
        .from(authSessions)
        .where(and(eq(authSessions.userId, identity.userId), isNull(authSessions.revokedAt)))
        .orderBy(desc(authSessions.lastUsedAt));

      return reply.send(
        successResponse({
          sessions: rows.map((row) => ({
            id: row.id,
            isCurrent: row.id === identity.sessionId,
            createdAt: row.createdAt.toISOString(),
            lastUsedAt: row.lastUsedAt.toISOString(),
            idleExpiresAt: row.idleExpiresAt.toISOString(),
          })),
        })
      );
    } catch (err) {
      if (err instanceof HttpError) return sendAuthHttpError(reply, err);
      throw err;
    }
  });

  // --- POST /auth/sessions/:id/revoke — AUTH-FE-13 ("sign out this device / all devices") -
  app.post<{ Params: { id: string } }>("/auth/sessions/:id/revoke", async (request, reply) => {
    if (!requireEnabled(reply)) return;
    const db = app.db;
    if (!db) return reply.code(503).send(errorResponse("Database unavailable", 503));

    try {
      const identity = await requireOwnAuthUser(request, app);
      const [target] = await db
        .select({ id: authSessions.id, userId: authSessions.userId, revokedAt: authSessions.revokedAt })
        .from(authSessions)
        .where(eq(authSessions.id, request.params.id))
        .limit(1);

      // Same-shape 404 whether the session doesn't exist or belongs to someone else — never
      // confirm/deny another user's session ids.
      if (!target || target.userId !== identity.userId) {
        return reply.code(404).send(errorResponse("Not found", 404));
      }
      if (!target.revokedAt) {
        await revokeSession(db, app.config, target.id, "logout", requestMeta(request));
      }
      return reply.code(204).send();
    } catch (err) {
      if (err instanceof HttpError) return sendAuthHttpError(reply, err);
      throw err;
    }
  });

  // --- POST /auth/password/change — AUTH-FE-13 ----------------------------------------------
  app.post(
    "/auth/password/change",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (request, reply) => {
      if (!requireEnabled(reply)) return;
      const db = app.db;
      if (!db) return reply.code(503).send(errorResponse("Database unavailable", 503));

      const parsed = changePasswordBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send(errorResponse("Invalid request body", 400));
      }

      try {
        const identity = await requireOwnAuthUser(request, app);

        const [credential] = await db
          .select({
            passwordHash: userCredentials.passwordHash,
            hashAlgo: userCredentials.hashAlgo,
            hashParams: userCredentials.hashParams,
          })
          .from(userCredentials)
          .where(eq(userCredentials.userId, identity.userId))
          .limit(1);

        // Same dummy-hash comparison path as login (BE-11) — a missing credential row (e.g.
        // Google-only account with no password set) must cost the same time as a wrong password.
        const verify = credential
          ? await verifyPassword(parsed.data.currentPassword, credential)
          : await verifyUnknownUser(parsed.data.currentPassword);
        if (!credential || !verify.valid) {
          return reply
            .code(401)
            .send(authErrorResponse(AuthErrorCode.AUTH_INVALID_CREDENTIALS, "Current password is incorrect", 401));
        }

        const policy = checkPasswordPolicy(parsed.data.newPassword);
        if (!policy.ok) {
          return reply.code(400).send(errorResponse(policy.reasons.join(" "), 400));
        }

        const hashed = await hashPassword(parsed.data.newPassword);
        await db
          .update(userCredentials)
          .set({
            passwordHash: hashed.hash,
            hashAlgo: hashed.algo,
            hashParams: hashed.params,
            passwordUpdatedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(userCredentials.userId, identity.userId));

        // Revoke every other session (Ground Rule / §3: password change revokes all sessions) —
        // the current one is left alone so the user isn't logged out by changing their own password.
        await db
          .update(authSessions)
          .set({ revokedAt: new Date(), revokedReason: "password_changed" })
          .where(
            and(
              eq(authSessions.userId, identity.userId),
              isNull(authSessions.revokedAt),
              ne(authSessions.id, identity.sessionId)
            )
          );
        await logEvent(db, app.config, identity.userId, "password_changed", requestMeta(request), {});

        return reply.code(204).send();
      } catch (err) {
        if (err instanceof HttpError) return sendAuthHttpError(reply, err);
        throw err;
      }
    }
  );
}

/** Looks up which session a raw refresh-token cookie value belongs to, without rotating it —
 *  used only by logout, which revokes but must never itself consume/rotate the token. Mirrors
 *  session.service.ts's own token-hash lookup rather than exporting an internal helper from
 *  there for one call site. */
async function findSessionIdForRawToken(
  db: Db,
  config: Env,
  rawToken: string
): Promise<string | null> {
  if (!config.AUTH_REFRESH_TOKEN_PEPPER) return null;
  const tokenHash = createHmac("sha256", config.AUTH_REFRESH_TOKEN_PEPPER).update(rawToken).digest("hex");
  const [row] = await db
    .select({ sessionId: authRefreshTokens.sessionId })
    .from(authRefreshTokens)
    .where(eq(authRefreshTokens.tokenHash, tokenHash))
    .limit(1);
  return row?.sessionId ?? null;
}

/** Thin wrapper around session.service's rotateRefreshToken that also resolves the owning
 *  user id (rotateRefreshToken only knows about sessions, not users) for the new access token's
 *  `sub` claim. */
async function rotateRefreshTokenChecked(
  db: Db,
  config: Env,
  rawToken: string,
  meta: ReturnType<typeof requestMeta>
): Promise<{ userId: string; sessionId: string; refreshToken: string }> {
  const rotated = await rotateRefreshToken(db, config, rawToken, meta);
  const [row] = await db
    .select({
      userId: schema.authSessions.userId,
      isBlocked: schema.users.isBlocked,
      status: schema.users.status,
    })
    .from(schema.authSessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.authSessions.userId))
    .where(eq(schema.authSessions.id, rotated.sessionId))
    .limit(1);
  if (!row) throw new HttpError(AuthErrorCode.AUTH_TOKEN_INVALID, 401);
  if (row.isBlocked || row.status !== "active") {
    throw new HttpError(AuthErrorCode.AUTH_ACCOUNT_BLOCKED, 403);
  }
  return { userId: row.userId, sessionId: rotated.sessionId, refreshToken: rotated.refreshToken };
}
