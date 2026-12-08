import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";
import { ipAllowed, registerPublicApiAuth } from "./public-api-auth.js";
import { createMemoryFailedAuthLimiter, createRedisFailedAuthLimiter } from "../lib/failed-auth-limiter.js";
import { createPublicApiKey, generatePublicApiKey, revokePublicApiKey } from "../services/public-api-keys.service.js";
import { generateApiKey } from "../services/cops-api-credentials.service.js";
import { TEST_IP_ALLOWLIST, signLiveRequests } from "../test/sign-live-requests.js";
import { createMemoryNonceStore } from "../lib/signature-nonce-store.js";
import { CONTENT_SHA256_HEADER, sha256Hex, signedRequestHeaders } from "../public-api/signing.js";

const PEPPER = randomBytes(32).toString("base64");

describe("IP allowlist matching (KEY-6)", () => {
  it("matches addresses and CIDR blocks for IPv4 and IPv6, and allows no IP when empty (F-6)", () => {
    expect(ipAllowed("203.0.113.7", [])).toBe(false);
    expect(ipAllowed("203.0.113.7", ["203.0.113.0/24"])).toBe(true);
    expect(ipAllowed("::ffff:203.0.113.7", ["203.0.113.0/24"])).toBe(true);
    expect(ipAllowed("198.51.100.1", ["203.0.113.0/24", "10.0.0.1"])).toBe(false);
    expect(ipAllowed("10.0.0.1", ["203.0.113.0/24", "10.0.0.1"])).toBe(true);
    expect(ipAllowed("2001:db8::5", ["2001:db8::/32"])).toBe(true);
    expect(ipAllowed("2001:db9::5", ["2001:db8::/32"])).toBe(false);
    expect(ipAllowed("not-an-ip", ["0.0.0.0/0"])).toBe(false);
  });
});

const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("a public key gets 401 on every internal route (PAPI-024, PRD §9.1)", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    const config = loadEnv();
    app = await buildApp({ ...config, CLERK_SECRET_KEY: undefined, LOG_LEVEL: "fatal", OPENSEARCH_URL: undefined, RATE_LIMIT_MAX: 1_000_000, API_KEY_PEPPER: PEPPER });
  }, 60000);
  afterAll(async () => {
    await app?.close();
  });

  it("checks the full route table", async () => {
    const key = generatePublicApiKey("live", PEPPER).key;
    const routes = app.routeTable().filter((r) => !r.url.startsWith("/api/public"));
    expect(routes.length).toBeGreaterThan(100);
    const failures: string[] = [];
    let checked = 0;
    for (const route of routes) {
      const path = route.url.replace(/:[^/]+/g, randomUUID()).replace(/\*/g, "x");
      for (const method of route.methods) {
        const res = await app.inject({
          method: method as "GET",
          url: path,
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json", origin: "https://www.skoutai.io" },
          payload: method === "GET" || method === "HEAD" || method === "OPTIONS" ? undefined : "{}",
        });
        checked++;
        if (res.statusCode !== 401) failures.push(`${method} ${route.url} -> ${res.statusCode}`);
      }
    }
    expect(failures).toEqual([]);
    expect(checked).toBeGreaterThan(100);
  }, 300000);

  it("still serves the unauthenticated public health check", async () => {
    const res = await app.inject({ method: "GET", url: "/api/public/v1/health" });
    expect(res.statusCode).toBe(200);
  });

  it("answers the API root without a key, pointing to the docs; other paths still need one", async () => {
    for (const url of ["/api/public/v1", "/api/public/v1/"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(200);
      expect(res.json()).toMatchObject({ service: "skout-public-api", version: "v1", docs: "https://www.skoutai.io/docs/api" });
    }
    expect((await app.inject({ method: "GET", url: "/api/public/v1/usage" })).statusCode).toBe(401);
  });

  it("answers every method under the public prefix in the public format, never the internal 404 (PT-3)", async () => {
    const cases: [string, string, number][] = [
      ["OPTIONS", "/api/public/v1/health", 405],
      ["OPTIONS", "/api/public/v1/nope", 404],
      ["OPTIONS", "/api/public/v1", 405], // the root answers GET (an index pointing to the docs)
      ["DELETE", "/api/public/v1/health", 405],
      ["PUT", "/api/public/v1/health", 405],
    ];
    for (const [method, path, status] of cases) {
      const res = await app.inject({ method: method as "GET", url: path, headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
      const label = `${method} ${path}`;
      expect(res.statusCode, label).toBe(status);
      expect(res.json().error, label).toMatchObject({ code: status === 405 ? "method_not_allowed" : "not_found", request_id: res.headers["x-request-id"] });
      expect(res.headers["strict-transport-security"], label).toBe("max-age=63072000; includeSubDomains");
      expect(Object.keys(res.headers).filter((h) => h.startsWith("access-control-")), label).toEqual([]);
      expect(res.body, label).not.toContain("Route ");
      if (status === 405) expect(res.headers.allow, label).toBe("GET, HEAD");
    }
  });
});

maybe("public prefix authentication (PAPI-024)", () => {
  const { db, sql } = createDb(url as string);
  let app: FastifyInstance;
  let ws: string;
  let userId: string;
  const actor = () => ({ workspaceId: ws, userId });
  const cfg = { pepper: PEPPER, maxActiveKeys: 10 };
  const newKey = (over: Record<string, unknown> = {}) =>
    createPublicApiKey(db, cfg, actor(), { ipAllowlist: TEST_IP_ALLOWLIST, name: "k", type: "live", scopes: ["search:read"], ...over });
  const call = (headers: Record<string, string> = {}, path = "/api/public/v1/echo", remoteAddress = "203.0.113.7") =>
    app.inject({ method: "GET", url: path, headers, remoteAddress });

  beforeAll(async () => {
    ws = randomUUID();
    await db.insert(schema.workspaces).values({ id: ws, name: "PAPI-024", slug: `papi024-${ws}` });
    const [u] = await db.insert(schema.users).values({ email: `papi024-${ws.slice(0, 8)}@test.com`, isActive: true }).returning();
    userId = u!.id;
    await db.insert(schema.workspaceMembers).values({ workspaceId: ws, userId, role: "owner" });
    await db.insert(schema.workspaceApiSettings).values({ workspaceId: ws, addonEnabled: true });

    app = Fastify();
    app.decorate("config", { API_KEY_PEPPER: PEPPER, PUBLIC_API_MAX_ACTIVE_KEYS: 10 } as never);
    app.decorate("db", db);
    app.decorate("publicKeyCache", null);
    registerPublicApiAuth(app);
    signLiveRequests(app);
    app.get("/api/public/v1/echo", async (req) => ({ key: req.publicApiKey, workspace: req.workspaceId }));
    app.get("/api/public/v1/health", async () => ({ ok: true }));
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await sql.end();
  });

  it("accepts a valid key, takes the workspace from it, and records last use", async () => {
    const k = await newKey();
    const res = await call({ authorization: `Bearer ${k.key}` }, `/api/public/v1/echo?workspace_id=${randomUUID()}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ workspace: ws, key: { id: k.id, workspaceId: ws, type: "live", scopes: ["search:read"] } });
    await new Promise((r) => setTimeout(r, 200));
    const [row] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, k.id));
    expect(row!.lastUsedAt).not.toBeNull();
    expect(row!.lastUsedIp).toBe("203.0.113.7");
  });

  it("refuses anything but a public key in the Authorization header, in the CONV-6 error shape", async () => {
    const k = await newKey();
    const cases: Record<string, string>[] = [
      {},
      { authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.e30.sig" },
      { authorization: `Bearer ${generateApiKey().key}` },
      { cookie: "__session=abc; skout_rt=xyz" },
      { authorization: `Bearer ${generatePublicApiKey("live", PEPPER).key}` },
    ];
    for (const headers of cases) {
      const res = await call(headers);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({
        error: { type: "authentication_error", code: "authentication_failed", request_id: expect.any(String), doc_url: expect.stringContaining("#authentication_failed") },
      });
    }
    const inQuery = await call({}, `/api/public/v1/echo?api_key=${encodeURIComponent(k.key)}`);
    expect(inQuery.statusCode).toBe(401);
    expect(inQuery.json().error.message).toContain("Authorization header");
  });

  it("reports revoked and expired keys", async () => {
    const revoked = await newKey();
    await revokePublicApiKey(db, actor(), revoked.id, "test");
    expect((await call({ authorization: `Bearer ${revoked.key}` })).json().error.code).toBe("key_revoked");

    const old = await createPublicApiKey(db, cfg, actor(), { ipAllowlist: TEST_IP_ALLOWLIST, name: "old", type: "live", scopes: ["search:read"], expiresInDays: 1 }, new Date(Date.now() - 2 * 86_400_000));
    const res = await call({ authorization: `Bearer ${old.key}` });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("key_expired");
  });

  it("enforces the key's IP allowlist", async () => {
    const k = await newKey({ ipAllowlist: ["198.51.100.0/24"] });
    const denied = await call({ authorization: `Bearer ${k.key}` });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("ip_not_allowed");
    expect((await call({ authorization: `Bearer ${k.key}` }, undefined, "198.51.100.20")).statusCode).toBe(200);
  });

  it("refuses every key once the add-on is off, and while the workspace is suspended", async () => {
    const k = await newKey();
    await db.update(schema.workspaceApiSettings).set({ addonEnabled: false }).where(eq(schema.workspaceApiSettings.workspaceId, ws));
    const off = await call({ authorization: `Bearer ${k.key}` });
    expect(off.statusCode).toBe(403);
    expect(off.json().error.code).toBe("addon_disabled");
    await db.update(schema.workspaceApiSettings).set({ addonEnabled: true }).where(eq(schema.workspaceApiSettings.workspaceId, ws));

    await db.insert(schema.entitlements).values({ workspaceId: ws, key: "subscription", value: { status: "suspended" }, source: "test" });
    const suspended = await call({ authorization: `Bearer ${k.key}` });
    expect(suspended.statusCode).toBe(403);
    expect(suspended.json().error.code).toBe("workspace_suspended");
    await db.delete(schema.entitlements).where(and(eq(schema.entitlements.workspaceId, ws), eq(schema.entitlements.key, "subscription")));
    expect((await call({ authorization: `Bearer ${k.key}` })).statusCode).toBe(200);
  });

  it("stops a key once its creator leaves the workspace (KEY-11)", async () => {
    const k = await newKey();
    await db.delete(schema.workspaceMembers).where(and(eq(schema.workspaceMembers.workspaceId, ws), eq(schema.workspaceMembers.userId, userId)));
    const res = await call({ authorization: `Bearer ${k.key}` });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("key_revoked");
    await db.insert(schema.workspaceMembers).values({ workspaceId: ws, userId, role: "owner" });
  });

  it("lets the health check through without a key", async () => {
    expect((await call({}, "/api/public/v1/health")).statusCode).toBe(200);
  });
});

maybe("failed-authentication limit per IP (PAPI-025, RL-3)", () => {
  const { db, sql } = createDb(url as string);
  let now = Date.now();
  const limiter = createMemoryFailedAuthLimiter({ perMinute: 20, blockMinutes: 15 }, () => now);
  let app: FastifyInstance;
  let ws: string;
  let userId: string;
  let validKey: string;
  const ATTACKER = "198.51.100.66";
  const OTHER = "198.51.100.77";
  const call = (ip: string, authorization?: string, path = "/api/public/v1/echo") =>
    app.inject({ method: "GET", url: path, remoteAddress: ip, headers: authorization ? { authorization } : {} });

  beforeAll(async () => {
    ws = randomUUID();
    await db.insert(schema.workspaces).values({ id: ws, name: "PAPI-025", slug: `papi025-${ws}` });
    const [u] = await db.insert(schema.users).values({ email: `papi025-${ws.slice(0, 8)}@test.com`, isActive: true }).returning();
    userId = u!.id;
    await db.insert(schema.workspaceMembers).values({ workspaceId: ws, userId, role: "owner" });
    await db.insert(schema.workspaceApiSettings).values({ workspaceId: ws, addonEnabled: true });
    validKey = (await createPublicApiKey(db, { pepper: PEPPER, maxActiveKeys: 10 }, { workspaceId: ws, userId }, { ipAllowlist: TEST_IP_ALLOWLIST, name: "k", type: "live", scopes: ["search:read"] })).key;

    app = Fastify();
    app.decorate("config", { API_KEY_PEPPER: PEPPER, PUBLIC_API_MAX_ACTIVE_KEYS: 10 } as never);
    app.decorate("db", db);
    app.decorate("publicKeyCache", null);
    registerPublicApiAuth(app, { limiter });
    signLiveRequests(app);
    app.get("/api/public/v1/echo", async (req) => ({ workspace: req.workspaceId }));
    app.get("/", async () => "website");
    app.get("/api/v1/me", async () => ({ ok: true }));
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await sql.end();
  });

  it("blocks the 21st bad key from one IP with 429, keeps other IPs working, and leaves the website alone", async () => {
    for (let i = 1; i <= 20; i++) {
      const res = await call(ATTACKER, `Bearer ${generatePublicApiKey("live", PEPPER).key}`);
      expect(res.statusCode, `attempt ${i}`).toBe(401);
    }
    const blocked = await call(ATTACKER, `Bearer ${generatePublicApiKey("live", PEPPER).key}`);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe("rate_limited");
    expect(Number(blocked.headers["retry-after"])).toBe(900);
    // Even a valid key from the blocked IP waits out the block.
    expect((await call(ATTACKER, `Bearer ${validKey}`)).statusCode).toBe(429);
    // A valid key from another IP still works.
    expect((await call(OTHER, `Bearer ${validKey}`)).statusCode).toBe(200);
    // The blocked IP can still load the website and the app.
    expect((await call(ATTACKER, undefined, "/")).statusCode).toBe(200);
    expect((await call(ATTACKER, undefined, "/api/v1/me")).statusCode).toBe(200);
  });

  it("lifts the block after 15 minutes, and successful calls never count", async () => {
    now += 14 * 60_000;
    expect((await call(ATTACKER, `Bearer ${validKey}`)).statusCode).toBe(429);
    now += 61_000;
    expect((await call(ATTACKER, `Bearer ${validKey}`)).statusCode).toBe(200);
    for (let i = 0; i < 50; i++) expect((await call(OTHER, `Bearer ${validKey}`)).statusCode).toBe(200);
  });

  it("counts a known key's failures per IP and key, so customers behind one IP can't lock each other out (PT-6)", async () => {
    const SHARED = "198.51.100.99";
    const other = (await createPublicApiKey(db, { pepper: PEPPER, maxActiveKeys: 10 }, { workspaceId: ws, userId }, { ipAllowlist: TEST_IP_ALLOWLIST, name: "b", type: "live", scopes: ["search:read"] })).key;
    // A broken client: the right key id, the wrong secret, so every signature fails.
    const broken = validKey.slice(0, 21) + "x".repeat(43);
    for (let i = 1; i <= 20; i++) expect((await call(SHARED, `Bearer ${broken}`)).statusCode, `attempt ${i}`).toBe(401);
    const blocked = await call(SHARED, `Bearer ${validKey}`);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.message).toContain("with this key");
    // Another customer's key behind the same IP keeps working, and so does this key from elsewhere.
    expect((await call(SHARED, `Bearer ${other}`)).statusCode).toBe(200);
    expect((await call("198.51.100.98", `Bearer ${validKey}`)).statusCode).toBe(200);
    // Guessing unknown keys is still counted against the IP.
    for (let i = 0; i < 20; i++) await call(SHARED, `Bearer ${generatePublicApiKey("live", PEPPER).key}`);
    expect((await call(SHARED, `Bearer ${other}`)).statusCode).toBe(429);
    now += 16 * 60_000;
  });

  it("forgets failures older than a minute", async () => {
    const ip = "198.51.100.88";
    for (let i = 0; i < 19; i++) await call(ip, "Bearer nope");
    now += 61_000;
    for (let i = 0; i < 19; i++) expect((await call(ip, "Bearer nope")).statusCode).toBe(401);
    expect((await call(ip, `Bearer ${validKey}`)).statusCode).toBe(200);
  });
});

describe("Redis failed-auth limiter (shared across instances)", async () => {
  const { Redis } = await import("ioredis");
  const redisUrl = process.env.PAPI_TEST_REDIS_URL ?? "redis://127.0.0.1:6379";
  const probe = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 0, connectTimeout: 500, retryStrategy: () => null });
  probe.on("error", () => undefined);
  const up = await probe.connect().then(() => true, () => false);
  const run = up ? it : it.skip;

  afterAll(async () => {
    probe.disconnect();
  });

  run("two instances share one counter: 20 failures across them block the IP on both", async () => {
    const ip = `192.0.2.${Math.floor(Math.random() * 200) + 1}-${randomUUID().slice(0, 4)}`;
    const a = createRedisFailedAuthLimiter(probe, { perMinute: 20, blockMinutes: 15 });
    const b = createRedisFailedAuthLimiter(probe, { perMinute: 20, blockMinutes: 15 });
    for (let i = 0; i < 10; i++) await a.recordFailure(ip);
    for (let i = 0; i < 9; i++) await b.recordFailure(ip);
    expect(await a.blockedFor(ip)).toBe(0);
    await b.recordFailure(ip);
    expect(await a.blockedFor(ip)).toBeGreaterThan(890);
    expect(await b.blockedFor(ip)).toBeGreaterThan(890);
    await probe.del(`papi:authblock:${ip}`);
  });
});

maybe("signed requests for live keys (security review F-6)", () => {
  const { db, sql } = createDb(url as string);
  let app: FastifyInstance;
  let ws: string;
  let userId: string;
  let handled = 0;
  const clock = Date.now();
  let nonceStoreDown = false;
  const memoryNonces = createMemoryNonceStore(() => clock);
  const IP = "203.0.113.7";
  const cfg = { pepper: PEPPER, maxActiveKeys: 20 };
  const newKey = (over: Record<string, unknown> = {}) =>
    createPublicApiKey(db, cfg, { workspaceId: ws, userId }, { ipAllowlist: [IP], name: "k", type: "live", scopes: ["search:read"], ...over });
  const send = (method: "GET" | "POST", path: string, headers: Record<string, string>, payload?: string) =>
    app.inject({ method, url: path, headers: payload === undefined ? headers : { "content-type": "application/json", ...headers }, payload, remoteAddress: IP });
  const signed = (key: string, method: "GET" | "POST", path: string, body = "", at = clock) =>
    send(method, path, signedRequestHeaders(key, method, path, body, at), body || undefined);

  beforeAll(async () => {
    ws = randomUUID();
    await db.insert(schema.workspaces).values({ id: ws, name: "F-6", slug: `f6-${ws}` });
    const [u] = await db.insert(schema.users).values({ email: `f6-${ws.slice(0, 8)}@test.com`, isActive: true }).returning();
    userId = u!.id;
    await db.insert(schema.workspaceMembers).values({ workspaceId: ws, userId, role: "owner" });
    await db.insert(schema.workspaceApiSettings).values({ workspaceId: ws, addonEnabled: true });

    app = Fastify();
    app.decorate("config", { API_KEY_PEPPER: PEPPER, PUBLIC_API_MAX_ACTIVE_KEYS: 20 } as never);
    app.decorate("db", db);
    app.decorate("publicKeyCache", null);
    // The public API's JSON parser keeps the exact body for the hash check; this one does the same.
    app.removeContentTypeParser("application/json");
    app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
      (req as unknown as { rawBody: string }).rawBody = String(body);
      done(null, body ? JSON.parse(String(body)) : undefined);
    });
    registerPublicApiAuth(app, {
      limiter: createMemoryFailedAuthLimiter({ perMinute: 1000, blockMinutes: 15 }),
      now: () => clock,
      nonces: {
        claim: async (...a) => {
          if (nonceStoreDown) throw new Error("redis down");
          return memoryNonces.claim(...a);
        },
      },
    });
    app.get("/api/public/v1/echo", async (req) => ({ key: req.publicApiKey?.id }));
    app.post("/api/public/v1/echo", async (req) => {
      handled++;
      return { body: req.body };
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await sql.end();
  });

  it("accepts a signed live request, and refuses the same request sent again", async () => {
    const k = await newKey();
    const headers = signedRequestHeaders(k.key, "GET", "/api/public/v1/echo?q=1");
    expect(headers.authorization).not.toContain(k.key);
    const first = await send("GET", "/api/public/v1/echo?q=1", headers);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ key: k.id });
    const replay = await send("GET", "/api/public/v1/echo?q=1", headers);
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.message).toContain("already received");
  });

  it("refuses a live key sent as Bearer, even a valid one", async () => {
    const k = await newKey();
    const res = await send("GET", "/api/public/v1/echo", { authorization: `Bearer ${k.key}` });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toMatchObject({ code: "authentication_failed", message: expect.stringContaining("sign each request") });
  });

  it("still takes test keys as Bearer (the docs' Try it), and signed", async () => {
    const t = await newKey({ type: "test" });
    expect((await send("GET", "/api/public/v1/echo", { authorization: `Bearer ${t.key}` })).statusCode).toBe(200);
    expect((await signed(t.key, "GET", "/api/public/v1/echo")).statusCode).toBe(200);
  });

  it("refuses a timestamp more than 5 minutes off, either way", async () => {
    const k = await newKey();
    for (const skew of [-301_000, 301_000]) {
      const res = await signed(k.key, "GET", "/api/public/v1/echo", "", clock + skew);
      expect(res.statusCode).toBe(401);
      expect(res.json().error.message).toContain("timestamp");
    }
    expect((await signed(k.key, "GET", "/api/public/v1/echo", "", clock - 290_000)).statusCode).toBe(200);
  });

  it("refuses a signature for another path, query, method or key", async () => {
    const k = await newKey();
    const other = await newKey();
    const forQuery = signedRequestHeaders(k.key, "GET", "/api/public/v1/echo?q=1");
    expect((await send("GET", "/api/public/v1/echo?q=2", forQuery)).statusCode).toBe(401);
    const forPost = signedRequestHeaders(k.key, "POST", "/api/public/v1/echo");
    expect((await send("GET", "/api/public/v1/echo", forPost)).statusCode).toBe(401);
    const forged = signedRequestHeaders(other.key, "GET", "/api/public/v1/echo");
    forged.authorization = forged.authorization.replace(/key=sk_live_[0-9a-f]{12}/, `key=sk_live_${k.key.slice(8, 20)}`);
    const res = await send("GET", "/api/public/v1/echo", forged);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.message).toContain("signature doesn't match");
  });

  it("refuses a body that isn't the one signed, before the handler runs", async () => {
    const k = await newKey();
    const ok = await signed(k.key, "POST", "/api/public/v1/echo", '{"a":1}');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ body: { a: 1 } });
    const before = handled;
    const headers = signedRequestHeaders(k.key, "POST", "/api/public/v1/echo", '{"a":1}');
    const swapped = await send("POST", "/api/public/v1/echo", headers, '{"a":2}');
    expect(swapped.statusCode).toBe(401);
    expect(swapped.json().error.message).toContain(CONTENT_SHA256_HEADER);
    const lying = await send("POST", "/api/public/v1/echo", { ...signedRequestHeaders(k.key, "POST", "/api/public/v1/echo", '{"a":3}'), [CONTENT_SHA256_HEADER]: sha256Hex('{"a":3}') }, '{"a":4}');
    expect(lying.statusCode).toBe(401);
    expect(handled).toBe(before);
  });

  it("refuses malformed signature headers and a missing body hash", async () => {
    const k = await newKey();
    const good = signedRequestHeaders(k.key, "GET", "/api/public/v1/echo");
    const bad = [
      { ...good, authorization: good.authorization.replace(/, sig=[0-9a-f]+/, "") },
      { ...good, authorization: good.authorization.replace(/nonce=[^,]+/, "nonce=short") },
      { ...good, authorization: `${good.authorization}, extra=1` },
      { authorization: good.authorization },
    ];
    for (const headers of bad) expect((await send("GET", "/api/public/v1/echo", headers)).statusCode).toBe(401);
  });

  it("refuses keys made before signing, which have no stored copy", async () => {
    const k = await newKey();
    await db.update(schema.apiKeys).set({ signingKeyEnc: null }).where(eq(schema.apiKeys.id, k.id));
    expect((await signed(k.key, "GET", "/api/public/v1/echo")).statusCode).toBe(401);
  });

  it("refuses a key with no IP allowlist", async () => {
    const t = await newKey({ type: "test" });
    await db.update(schema.apiKeys).set({ ipAllowlist: [] }).where(eq(schema.apiKeys.id, t.id));
    const res = await send("GET", "/api/public/v1/echo", { authorization: `Bearer ${t.key}` });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatchObject({ code: "ip_not_allowed", message: expect.stringContaining("no IP allowlist") });
  });

  it("refuses signed requests while the nonce store is down, rather than risk a replay", async () => {
    const k = await newKey();
    nonceStoreDown = true;
    try {
      const res = await signed(k.key, "GET", "/api/public/v1/echo");
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe("upstream_unavailable");
    } finally {
      nonceStoreDown = false;
    }
  });

  it("answers a malformed percent-encoding in the query with 400, not 500 (PT-2)", async () => {
    const t = await newKey({ type: "test" });
    const res = await send("GET", "/api/public/v1/echo?q=%E0%A4%A", { authorization: `Bearer ${t.key}` });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: "invalid_request", message: expect.stringContaining("percent-encoding") });
  });
});
