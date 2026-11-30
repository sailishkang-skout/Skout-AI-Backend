import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { OWN_KEY_DATA_PROVIDERS, UNTESTABLE_DATA_PROVIDERS } from "@skout/shared";
import { loadEnv } from "../config/env.js";

/** WB2-043: connecting a workspace's own data provider keys. No provider is really called. */
/** Everything the application's loggers are asked to write, errors expanded. */
const { logged } = vi.hoisted(() => ({ logged: [] as string[] }));
vi.mock("@skout/observability", async (original) => {
  const real = await original<typeof import("@skout/observability")>();
  const { inspect } = await import("node:util");
  return {
    ...real,
    createLogger: (module: string) => {
      const logger = real.createLogger(module);
      for (const level of ["trace", "debug", "info", "warn", "error", "fatal"] as const) {
        const write = logger[level].bind(logger) as (...args: unknown[]) => void;
        (logger as unknown as Record<string, unknown>)[level] = (...args: unknown[]) => {
          logged.push(inspect(args, { depth: 10, breakLength: Infinity }));
          write(...args);
        };
      }
      return logger;
    },
  };
});

const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);
const { workspaceIntegrations, auditLogs, users, workspaceMembers, workspaceMemberRoles, roles } = schema;

const GOOD = "good-key-ABCDEF123456";
const BAD = "bad-key-ZYXWVU987654";
const TESTABLE = OWN_KEY_DATA_PROVIDERS.filter((p) => !UNTESTABLE_DATA_PROVIDERS.includes(p));

/** What each provider answers to a key it refuses: some say so with a 200. */
const refusal = (url: string) => {
  if (url.includes("zerobounce")) return Response.json({ Credits: -1 });
  if (url.includes("neverbounce")) return Response.json({ status: "auth_failure", message: "bad key" });
  if (url.includes("millionverifier")) return Response.json({ error: "apikey not found" });
  if (url.includes("datagma")) return Response.json({ code: 16, message: "unauthenticated" });
  return new Response(`refused ${BAD}`, { status: 401 });
};

describe.skipIf(!hasDatabase)("own-key data provider connections", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = Math.random().toString(36).slice(2, 10);
  let n = 0;
  let app: Awaited<ReturnType<(typeof import("../app.js"))["buildApp"]>>;
  // Imported after the request log capture starts, so it is seen too.
  let loadWorkspaceProviderKeys: (typeof import("../services/enrichment/provider-connections.service.js"))["loadWorkspaceProviderKeys"];
  let resolveCredentialRef: (typeof import("../services/enrichment/provider-connections.service.js"))["resolveCredentialRef"];
  const called: Array<{ url: string; init: RequestInit }> = [];
  let answer: (url: string, init: RequestInit) => Response | Promise<Response>;

  const accepts = (url: string, init: RequestInit) => {
    const sent = url + JSON.stringify(init.headers ?? {}) + String(init.body ?? "");
    if (!sent.includes(GOOD)) return refusal(url);
    return url.includes("neverbounce") ? Response.json({ status: "success" }) : Response.json({ ok: true });
  };

  beforeAll(async () => {
    const capture = (stream: NodeJS.WriteStream) => {
      const write = stream.write.bind(stream);
      vi.spyOn(stream, "write").mockImplementation(((chunk: unknown, ...rest: never[]) => {
        logged.push(String(chunk));
        return write(chunk as string, ...rest);
      }) as never);
    };
    capture(process.stdout);
    capture(process.stderr);
    const { buildApp } = await import("../app.js");
    ({ loadWorkspaceProviderKeys, resolveCredentialRef } = await import("../services/enrichment/provider-connections.service.js"));
    app = await buildApp({ ...base, CLERK_SECRET_KEY: undefined, LOG_LEVEL: "info", OPENSEARCH_URL: undefined, RATE_LIMIT_MAX: 100_000 });
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
    await sql.end();
  });

  const provide = (fn: typeof answer = accepts) => {
    answer = fn;
    called.length = 0;
    vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit = {}) => {
      called.push({ url: String(url), init });
      return answer(String(url), init);
    });
  };

  async function owner() {
    const email = `wb2-keys-${suffix}-${++n}@test.com`;
    await app.inject({ method: "GET", url: "/api/v1/me", headers: { "x-stub-user-email": email } });
    const [u] = await db.select().from(users).where(eq(users.email, email));
    const [m] = await db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, u!.id));
    return { userId: u!.id, workspaceId: m!.workspaceId, headers: { "x-stub-user-email": email } as Record<string, string> };
  }
  type Who = Awaited<ReturnType<typeof owner>>;

  async function colleague(of: Who, role: "member" | "admin") {
    const other = await owner();
    await db.insert(workspaceMembers).values({ workspaceId: of.workspaceId, userId: other.userId, role });
    await db.delete(workspaceMemberRoles).where(and(eq(workspaceMemberRoles.workspaceId, of.workspaceId), eq(workspaceMemberRoles.userId, other.userId)));
    const [system] = await db.select().from(roles).where(and(eq(roles.key, role), eq(roles.isSystem, true)));
    await db.insert(workspaceMemberRoles).values({ workspaceId: of.workspaceId, userId: other.userId, roleId: system!.id });
    return { ...other, workspaceId: of.workspaceId, headers: { ...other.headers, "x-workspace-id": of.workspaceId } };
  }

  const call = (who: Who, method: "GET" | "PUT" | "POST" | "DELETE", path: string, body?: object) =>
    app.inject({ method, url: `/api/v1/integrations${path}`, headers: who.headers, ...(body ? { payload: body } : {}) });
  const stored = async (workspaceId: string, provider: string) =>
    (await db.select().from(workspaceIntegrations).where(and(eq(workspaceIntegrations.workspaceId, workspaceId), eq(workspaceIntegrations.provider, provider))))[0];

  it.each(TESTABLE)("%s: a valid key passes a test call and is stored encrypted, never returned", async (provider) => {
    const who = await owner();
    provide();
    const saved = await call(who, "PUT", `/${provider}`, { apiKey: GOOD });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(called).toHaveLength(1);
    expect(saved.json().data).toMatchObject({ provider, connected: true, status: "active", keyHint: "••••3456" });
    const row = await stored(who.workspaceId, provider);
    expect(row!.encryptedApiKey).not.toContain(GOOD);
    expect(row!.encryptedApiKey.split(":")).toHaveLength(3);
    const tested = await call(who, "POST", `/${provider}/test`, {});
    expect(tested.statusCode, tested.body).toBe(200);
    for (const res of [saved, tested, await call(who, "GET", "")]) expect(res.body).not.toContain(GOOD);
    expect((await loadWorkspaceProviderKeys(db, base, who.workspaceId)).get(provider)).toBe(GOOD);
  });

  it.each(TESTABLE)("%s: a refused key gets a useful message, and nothing is stored", async (provider) => {
    const who = await owner();
    provide();
    const res = await call(who, "PUT", `/${provider}`, { apiKey: BAD });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.body).toMatch(/invalid_api_key/);
    expect(res.body).toMatch(/rejected this key/);
    expect(res.body).not.toContain(BAD);
    expect(await stored(who.workspaceId, provider)).toBeUndefined();
  });

  it("keeps the working key when its replacement is refused or can't be checked", async () => {
    const who = await owner();
    provide();
    await call(who, "PUT", "/lusha", { apiKey: GOOD });
    const before = await stored(who.workspaceId, "lusha");
    expect((await call(who, "PUT", "/lusha", { apiKey: BAD })).statusCode).toBe(400);
    for (const status of [429, 500, 503]) {
      provide(() => new Response("busy", { status }));
      const res = await call(who, "PUT", "/lusha", { apiKey: "another-key-0001" });
      expect(res.statusCode, String(status)).toBe(502);
      expect(res.body).toMatch(/Try again/);
    }
    provide(() => Promise.reject(new TypeError(`fetch failed for ?api_key=${BAD}`)));
    const unreachable = await call(who, "PUT", "/hunter", { apiKey: BAD });
    expect(unreachable.statusCode).toBe(502);
    expect(unreachable.body).not.toContain(BAD);
    expect(await stored(who.workspaceId, "lusha")).toEqual(before);
  });

  it("updates a key, marks one the provider has since refused, and leaves it alone during an outage", async () => {
    const who = await owner();
    provide();
    await call(who, "PUT", "/wiza", { apiKey: GOOD });
    const first = (await stored(who.workspaceId, "wiza"))!.encryptedApiKey;
    await call(who, "PUT", "/wiza", { apiKey: `${GOOD}-2` });
    expect((await stored(who.workspaceId, "wiza"))!.encryptedApiKey).not.toBe(first);
    provide(() => new Response("down", { status: 503 }));
    expect((await call(who, "POST", "/wiza/test", {})).statusCode).toBe(502);
    expect((await stored(who.workspaceId, "wiza"))!.status).toBe("active");
    provide(() => new Response("no", { status: 401 }));
    expect((await call(who, "POST", "/wiza/test", {})).statusCode).toBe(400);
    expect((await stored(who.workspaceId, "wiza"))!.status).toBe("error");
    expect((await loadWorkspaceProviderKeys(db, base, who.workspaceId)).has("wiza")).toBe(false);
  });

  it.each([...UNTESTABLE_DATA_PROVIDERS])("%s: saves a key as untested, calls nobody, and says it can't be tested", async (provider) => {
    const who = await owner();
    provide();
    const saved = await call(who, "PUT", `/${provider}`, { apiKey: GOOD });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().data).toMatchObject({ status: "unverified", lastValidatedAt: null });
    const tested = await call(who, "POST", `/${provider}/test`, {});
    expect(tested.statusCode).toBe(422);
    expect(tested.body).toContain("key_test_unavailable");
    expect(called).toEqual([]);
  });

  it("lets owners and admins manage keys, and members only look", async () => {
    const boss = await owner();
    provide();
    await call(boss, "PUT", "/hunter", { apiKey: GOOD });
    const member = await colleague(boss, "member");
    for (const res of [await call(member, "PUT", "/hunter", { apiKey: GOOD }), await call(member, "POST", "/hunter/test", {}), await call(member, "DELETE", "/hunter")]) {
      expect(res.statusCode, res.body).toBe(403);
    }
    expect((await call(member, "GET", "")).statusCode).toBe(200);
    expect(await stored(boss.workspaceId, "hunter")).toBeDefined();
    const admin = await colleague(boss, "admin");
    expect((await call(admin, "DELETE", "/hunter")).statusCode).toBe(204);
    expect(await stored(boss.workspaceId, "hunter")).toBeUndefined();
    const audit = await db.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, boss.workspaceId), eq(auditLogs.entityType, "workspace_integration")));
    expect(audit.map((a) => [a.action, a.actorId, (a.afterState as { provider: string }).provider]).sort()).toEqual([
      ["integration.removed", admin.userId, "hunter"],
      ["integration.saved", boss.userId, "hunter"],
    ]);
    expect(JSON.stringify(audit)).not.toContain(GOOD);
  });

  it("keeps each workspace's keys to itself", async () => {
    const mine = await owner();
    const theirs = await owner();
    provide();
    await call(theirs, "PUT", "/pdl", { apiKey: GOOD });
    const asThem = { ...mine, headers: { ...mine.headers, "x-workspace-id": theirs.workspaceId } };
    for (const res of [await call(asThem, "GET", ""), await call(asThem, "PUT", "/pdl", { apiKey: GOOD }), await call(asThem, "DELETE", "/pdl")]) expect(res.statusCode).toBe(403);
    const listed = (await call(mine, "GET", "")).json().data as Array<{ provider: string; connected: boolean; keyHint: string | null }>;
    expect(listed.find((p) => p.provider === "pdl")).toMatchObject({ connected: false, keyHint: null });
    expect((await call(mine, "POST", "/pdl/test", {})).statusCode).toBe(404);
    await call(mine, "DELETE", "/pdl");
    expect(await stored(theirs.workspaceId, "pdl")).toBeDefined();
    expect((await loadWorkspaceProviderKeys(db, base, mine.workspaceId)).size).toBe(0);
    expect(await resolveCredentialRef(db, base, mine.workspaceId, "workspace_integration:pdl")).toBeNull();
    expect(await resolveCredentialRef(db, base, theirs.workspaceId, "workspace_integration:pdl")).toMatchObject({ apiKey: GOOD, source: "workspace" });
  });

  it("writes no key to the logs", () => {
    const text = logged.join("");
    // The capture sees the application's own log lines.
    expect(text).toContain("integration saved");
    for (const secret of [GOOD, BAD, "another-key-0001"]) expect(text).not.toContain(secret);
  });
});
