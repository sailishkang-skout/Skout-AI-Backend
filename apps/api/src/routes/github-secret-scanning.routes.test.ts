import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createDb, schema } from "@skout/db";
import {
  checkGithubSignature,
  createGithubKeySource,
} from "../lib/github-secret-scanning.js";
import { isPublicRoute } from "../plugins/auth.js";
import { LEAK_REVOKE_REASON } from "../services/api-key-leak.service.js";
import type { MailOptions } from "../services/mail.service.js";
import {
  createPublicApiKey,
  generatePublicApiKey,
  revokePublicApiKey,
  verifyPublicApiKey,
} from "../services/public-api-keys.service.js";
import {
  GITHUB_SECRET_SCANNING_PATH,
  githubSecretScanningRoutes,
} from "./github-secret-scanning.routes.js";
import { TEST_IP_ALLOWLIST } from "../test/sign-live-requests.js";

const { privateKey, publicKey } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
});
const PEM = publicKey.export({ type: "spki", format: "pem" }).toString();
const KEY_ID = "ab".repeat(32);
const signed = (raw: string) =>
  sign("sha256", Buffer.from(raw), privateKey).toString("base64");
const source = { get: async (id: string) => (id === KEY_ID ? PEM : null) };

describe("GitHub signature check (PAPI-110)", () => {
  it("accepts only GitHub's signature over the exact body", async () => {
    const raw = '[{"token":"x"}]';
    const check = (body: string, id?: string, sig?: string) =>
      checkGithubSignature(source, body, id, sig);
    expect(await check(raw, KEY_ID, signed(raw))).toBe("valid");
    expect(await check(`${raw} `, KEY_ID, signed(raw))).toBe("invalid");
    expect(await check(raw, KEY_ID, "AAAA")).toBe("invalid");
    expect(await check(raw, "cd".repeat(32), signed(raw))).toBe("invalid");
    expect(await check(raw, undefined, signed(raw))).toBe("invalid");
    expect(await check(raw, KEY_ID, undefined)).toBe("invalid");
  });

  it("caches GitHub's keys and limits refetching for made-up key ids", async () => {
    let now = 0;
    const fetchImpl = vi.fn(async () =>
      Response.json({ public_keys: [{ key_identifier: KEY_ID, key: PEM }] }),
    );
    const s = createGithubKeySource(fetchImpl as never, () => now);
    expect(await s.get(KEY_ID)).toBe(PEM);
    expect(await s.get(KEY_ID)).toBe(PEM);
    expect(await s.get("made-up")).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now = 61_000;
    expect(await s.get("made-up")).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("is unavailable, not invalid, when GitHub can't be reached", async () => {
    const s = createGithubKeySource(
      (async () => new Response("", { status: 500 })) as never,
      () => 0,
    );
    expect(await checkGithubSignature(s, "[]", KEY_ID, signed("[]"))).toBe(
      "unavailable",
    );
    expect(await checkGithubSignature(s, "[]", KEY_ID, signed("[]"))).toBe(
      "unavailable",
    );
  });

  it("skips member auth only for POST on the exact path", () => {
    expect(isPublicRoute(GITHUB_SECRET_SCANNING_PATH, "POST")).toBe(true);
    expect(isPublicRoute(GITHUB_SECRET_SCANNING_PATH, "GET")).toBe(false);
    expect(isPublicRoute(`${GITHUB_SECRET_SCANNING_PATH}/x`, "POST")).toBe(
      false,
    );
  });
});

const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("GitHub secret scanning reports (PAPI-110)", () => {
  const { db, sql } = createDb(url as string);
  const cfg = {
    pepper: "papi110-test-pepper-0123456789abcdef",
    maxActiveKeys: 50,
  };
  let app: FastifyInstance;
  let ws = "";
  let userId = "";
  let ownerEmail = "";
  let mails: MailOptions[] = [];

  const newKey = (type: "live" | "test" = "live") =>
    createPublicApiKey(
      db,
      cfg,
      { workspaceId: ws, userId },
      { ipAllowlist: TEST_IP_ALLOWLIST,
        name: "leaky",
        type,
        scopes: ["search:read"],
      },
    );
  const post = (raw: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: "POST",
      url: GITHUB_SECRET_SCANNING_PATH,
      headers: { "content-type": "application/json", ...headers },
      payload: raw,
    });
  const body = (...tokens: string[]) =>
    JSON.stringify(
      tokens.map((token) => ({
        token,
        type: "skout_api_key",
        url: "https://github.com/acme/repo/blob/main/.env",
        source: "content",
      })),
    );
  const report = (raw: string) =>
    post(raw, {
      "github-public-key-identifier": KEY_ID,
      "github-public-key-signature": signed(raw),
    });
  const verifyKey = async (key: string) => {
    const r = await verifyPublicApiKey(db, cfg, key);
    return r.ok ? "ok" : r.error;
  };
  const revokeAudits = (keyId: string) =>
    db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.entityId, keyId),
          eq(schema.auditLogs.action, "api_key.revoked"),
        ),
      );

  beforeAll(async () => {
    ws = randomUUID();
    ownerEmail = `papi110-${ws.slice(0, 8)}@test.com`;
    await db
      .insert(schema.workspaces)
      .values({ id: ws, name: "PAPI-110", slug: `papi110-${ws}` });
    const [u] = await db
      .insert(schema.users)
      .values({ email: ownerEmail, isActive: true })
      .returning();
    userId = u!.id;
    await db
      .insert(schema.workspaceMembers)
      .values({ workspaceId: ws, userId, role: "owner" });
    await db
      .insert(schema.workspaceApiSettings)
      .values({
        workspaceId: ws,
        addonEnabled: true,
        liveAccessForTrial: true,
      });

    app = Fastify();
    app.decorate("config", { API_KEY_PEPPER: cfg.pepper } as never);
    app.decorate("db", db);
    app.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (request, raw, done) => {
        request.rawBody = raw as string;
        try {
          done(null, JSON.parse(raw as string));
        } catch (err) {
          (err as { statusCode?: number }).statusCode = 400;
          done(err as Error);
        }
      },
    );
    await app.register(githubSecretScanningRoutes, {
      keySource: source,
      send: async (m: MailOptions) => {
        mails.push(m);
      },
    });
    await app.ready();
  });

  beforeEach(() => {
    mails = [];
  });

  afterAll(async () => {
    await app.close();
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await sql.end();
  });

  it("revokes a reported key, audits it and emails the owner the masked key", async () => {
    for (const type of ["test", "live"] as const) {
      mails = [];
      const k = await newKey(type);
      expect(await verifyKey(k.key)).toBe("ok");
      const res = await report(body(k.key));
      expect(res.statusCode).toBe(200);
      expect(await verifyKey(k.key)).toBe("key_revoked");
      const audits = await revokeAudits(k.id);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        workspaceId: ws,
        actorType: "system",
        reason: LEAK_REVOKE_REASON,
      });
      expect(mails.map((m) => m.to)).toEqual([ownerEmail]);
      const sent = JSON.stringify(mails) + JSON.stringify(audits);
      expect(sent).toContain(k.masked_key);
      expect(sent).not.toContain(k.key);
    }
  });

  it("refuses a missing or wrong signature and changes nothing", async () => {
    const k = await newKey();
    const raw = body(k.key);
    expect((await post(raw)).statusCode).toBe(401);
    for (const bad of [
      {
        "github-public-key-identifier": KEY_ID,
        "github-public-key-signature": signed("[]"),
      },
      {
        "github-public-key-identifier": "cd".repeat(32),
        "github-public-key-signature": signed(raw),
      },
    ])
      expect((await post(raw, bad)).statusCode).toBe(401);
    expect(await verifyKey(k.key)).toBe("ok");
    expect(mails).toEqual([]);
  });

  it("treats a replayed report as a no-op: one audit event, one email", async () => {
    const k = await newKey();
    const raw = body(k.key);
    expect((await report(raw)).statusCode).toBe(200);
    expect((await report(raw)).statusCode).toBe(200);
    expect(await revokeAudits(k.id)).toHaveLength(1);
    expect(mails).toHaveLength(1);
  });

  it("answers the same for unknown, malformed, wrong-secret and already revoked keys", async () => {
    const good = await newKey();
    const ours = (await report(body(good.key))).body;
    const revoked = await newKey();
    await revokePublicApiKey(
      db,
      { workspaceId: ws, userId },
      revoked.id,
      "mine",
    );
    const target = await newKey();
    const wrongSecret = `${target.key.slice(0, -43)}${"A".repeat(43)}`;
    mails = [];
    for (const token of [
      generatePublicApiKey("live", cfg.pepper).key,
      "sk_live_nope",
      wrongSecret,
      revoked.key,
    ]) {
      const res = await report(body(token));
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe(ours);
    }
    expect(await verifyKey(target.key)).toBe("ok");
    const [row] = await db
      .select()
      .from(schema.apiKeys)
      .where(eq(schema.apiKeys.id, revoked.id));
    expect(row!.revokeReason).toBe("mine");
    expect(mails).toEqual([]);
  });

  it("handles several keys in one report, with unknown and repeated ones", async () => {
    const [a, b] = [await newKey(), await newKey()];
    const unknown = generatePublicApiKey("live", cfg.pepper).key;
    const res = await report(body(a.key, unknown, b.key, a.key));
    expect(res.statusCode).toBe(200);
    expect(await verifyKey(a.key)).toBe("key_revoked");
    expect(await verifyKey(b.key)).toBe("key_revoked");
    expect(mails).toHaveLength(2);
  });

  it("revokes a suspended key for good", async () => {
    const k = await newKey();
    await db
      .update(schema.apiKeys)
      .set({ suspendedAt: new Date(), suspendedReason: "abuse" })
      .where(eq(schema.apiKeys.id, k.id));
    await report(body(k.key));
    expect(await verifyKey(k.key)).toBe("key_revoked");
  });

  it("refuses a signed body that isn't a report", async () => {
    for (const raw of ["{}", "[]", '[{"type":"x"}]'])
      expect((await report(raw)).statusCode).toBe(400);
  });

  it("refuses an oversized body", async () => {
    expect(
      (await report(JSON.stringify([{ token: "x".repeat(300_000) }])))
        .statusCode,
    ).toBe(413);
  });
});
