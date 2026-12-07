import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { postCreditTransaction, schema } from "@skout/db";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";
import { createPublicApiKey } from "../services/public-api-keys.service.js";
import { TEST_IP_ALLOWLIST } from "../test/sign-live-requests.js";

/** PAPI-083 against a real, migrated Postgres: Settings → Developers → Usage. */
const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
const PEPPER = randomBytes(32).toString("base64");

maybe("PAPI-083 developer usage routes", () => {
  let app: FastifyInstance;
  const email = `papi083-${randomUUID().slice(0, 8)}@test.com`;
  let workspaceId: string;
  let userId: string;
  let keyId: string;
  let startingBalance = 0;
  const base = { "x-stub-user-email": email };
  const setRole = (role: string) =>
    app
      .db!.update(schema.workspaceMembers)
      .set({ role })
      .where(
        and(
          eq(schema.workspaceMembers.workspaceId, workspaceId),
          eq(schema.workspaceMembers.userId, userId),
        ),
      );
  const get = (path: string) =>
    app.inject({
      method: "GET",
      url: `/api/v1/developer/${path}`,
      headers: base,
    });

  const now = new Date();
  const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
  const log = (
    createdAt: Date,
    endpoint: string,
    credits: number,
    extra: Partial<typeof schema.apiRequestLog.$inferInsert> = {},
  ) => ({
    requestId: `req_${randomUUID()}`,
    workspaceId,
    apiKeyId: keyId,
    method: "POST",
    endpoint,
    statusCode: 200,
    creditsCharged: credits,
    createdAt,
    ...extra,
  });

  beforeAll(async () => {
    const config = loadEnv();
    app = await buildApp({
      ...config,
      CLERK_SECRET_KEY: undefined,
      LOG_LEVEL: "fatal",
      OPENSEARCH_URL: undefined,
      API_KEY_PEPPER: PEPPER,
    });
    await app.inject({
      method: "GET",
      url: "/api/v1/developer/api-addon",
      headers: base,
    });
    const [m] = await app
      .db!.select({
        workspaceId: schema.workspaceMembers.workspaceId,
        userId: schema.workspaceMembers.userId,
      })
      .from(schema.workspaceMembers)
      .innerJoin(
        schema.users,
        eq(schema.users.id, schema.workspaceMembers.userId),
      )
      .where(eq(schema.users.email, email))
      .limit(1);
    workspaceId = m!.workspaceId;
    userId = m!.userId;
    await app
      .db!.update(schema.users)
      .set({ isActive: true })
      .where(eq(schema.users.id, userId));
    await setRole("owner");

    // Partitions for the whole 30-day chart window plus the row older than it.
    await app.db!.execute(
      sql`select api_request_log_ensure_partitions(${daysAgo(45).toISOString()}::timestamptz, 3)`,
    );
    const [wallet] = await app
      .db!.select({ balance: schema.creditBalances.balance })
      .from(schema.creditBalances)
      .where(eq(schema.creditBalances.workspaceId, workspaceId));
    startingBalance = wallet?.balance ?? 0; // a new workspace may start with free credits
    await postCreditTransaction(app.db!, {
      workspaceId,
      amount: 1000,
      kind: "purchase",
      action: "test",
    });
    await app
      .db!.insert(schema.workspaceApiSettings)
      .values({ workspaceId, addonEnabled: true })
      .onConflictDoUpdate({
        target: schema.workspaceApiSettings.workspaceId,
        set: { addonEnabled: true },
      });
    const k = await createPublicApiKey(
      app.db!,
      { pepper: PEPPER, maxActiveKeys: 10 },
      { workspaceId, userId },
      { ipAllowlist: TEST_IP_ALLOWLIST, name: '=HYPERLINK("x")', type: "live", scopes: ["people:read"] },
    );
    keyId = k.id;

    await app.db!.insert(schema.apiRequestLog).values([
      log(now, "/people/search", 5),
      log(new Date(now.getTime() - 1000), "/people/search", 3),
      log(new Date(now.getTime() - 2000), "/emails/find", 0, {
        statusCode: 402,
        errorCode: "insufficient_credits",
      }),
      log(daysAgo(3), "/people/search", 7),
      log(daysAgo(40), "/people/search", 100), // outside the chart window
    ]);
  }, 60000);

  afterAll(async () => {
    if (workspaceId) {
      await app
        .db!.delete(schema.apiRequestLog)
        .where(eq(schema.apiRequestLog.workspaceId, workspaceId));
      await app
        .db!.delete(schema.workspaces)
        .where(eq(schema.workspaces.id, workspaceId));
    }
    await app?.close();
  });

  it("refuses a Member with 403 on both routes", async () => {
    await setRole("member");
    try {
      expect((await get("usage")).statusCode).toBe(403);
      expect((await get("usage.csv")).statusCode).toBe(403);
    } finally {
      await setRole("owner");
    }
  });

  it("returns balance, spend, the daily chart, recent requests and prices", async () => {
    await setRole("admin");
    const res = await get("usage");
    await setRole("owner");
    expect(res.statusCode).toBe(200);
    const d = res.json().data;

    expect(d.credits).toEqual({
      balance: startingBalance + 1000,
      held: 0,
      available: startingBalance + 1000,
    });
    expect(d.spent.today).toBe(8);
    const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    expect(d.spent.this_month).toBe(
      8 +
        (daysAgo(3).getTime() >= monthStart ? 7 : 0) +
        (daysAgo(40).getTime() >= monthStart ? 100 : 0),
    );

    const todayKey = now.toISOString().slice(0, 10);
    expect(d.daily).toContainEqual({
      date: todayKey,
      endpoint: "/people/search",
      requests: 2,
      credits: 8,
    });
    expect(d.daily).toContainEqual({
      date: todayKey,
      endpoint: "/emails/find",
      requests: 1,
      credits: 0,
    });
    expect(d.daily).toContainEqual({
      date: daysAgo(3).toISOString().slice(0, 10),
      endpoint: "/people/search",
      requests: 1,
      credits: 7,
    });
    expect(d.daily.some((r: { credits: number }) => r.credits === 100)).toBe(
      false,
    );

    expect(d.recent).toHaveLength(4);
    expect(d.recent[0].credits).toBe(5); // newest first
    expect(d.recent[2]).toMatchObject({
      status: 402,
      error_code: "insufficient_credits",
      endpoint: "/emails/find",
    });
    expect(d.recent[0].key.masked_key).toMatch(/••••$/);
    expect(JSON.stringify(d)).not.toMatch(
      /sk_live_[0-9a-f]{12}_[A-Za-z0-9]{8,}/,
    );

    expect(typeof d.prices["people.lookup"]).toBe("number");
  });

  it("exports the last 30 days as CSV with formula-safe cells", async () => {
    const res = await get("usage.csv");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.headers["content-disposition"]).toMatch(
      /attachment; filename="skout-api-usage-\d{4}-\d{2}-\d{2}\.csv"/,
    );
    expect(res.headers["cache-control"]).toBe("no-store");
    const lines = res.body.trim().split("\n");
    expect(lines[0]).toBe(
      "time,key_name,key,method,endpoint,status,error_code,credits,request_id",
    );
    expect(lines).toHaveLength(5); // header + 4 rows in the window
    expect(lines[1]).toContain(`"'=HYPERLINK(""x"")"`);
    expect(res.body).not.toContain(",100,");
  });
});
