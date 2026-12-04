import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { schema } from "@skout/db";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";
import { createPublicApiKey } from "../services/public-api-keys.service.js";
import {
  runApiSpikeAlerts,
  spikeEventId,
} from "../services/api-spike-alert.service.js";
import { edgeCountry } from "../public-api/plugin.js";
import { TEST_IP_ALLOWLIST } from "../test/sign-live-requests.js";

const spikeLogs = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("@skout/observability", async (importOriginal) => {
  const real = await importOriginal<typeof import("@skout/observability")>();
  return {
    ...real,
    createLogger: (module: string) => {
      const base = real.createLogger(module);
      if (module !== "api-spike-alert") return base;
      return Object.assign(Object.create(base), {
        warn: (_msg: string, fields: Record<string, unknown> = {}) =>
          spikeLogs.push(fields),
      });
    },
  };
});

/** PAPI-094 (OPS-5, PRD §9.4) against a real, migrated Postgres: the abuse dashboard and spike alerts. */
const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
const PEPPER = randomBytes(32).toString("base64");

describe("edgeCountry (PAPI-094)", () => {
  it("keeps a two-letter code, upper-cased, and ignores anything else", () => {
    expect(edgeCountry("in")).toBe("IN");
    expect(edgeCountry(["US", "DE"])).toBe("US");
    for (const bad of [undefined, "", "IND", "1N", "X", "US; drop"])
      expect(edgeCountry(bad)).toBeNull();
  });
});

maybe("PAPI-094 CustomerOps API abuse dashboard", () => {
  const suffix = randomUUID().slice(0, 8);
  const STAFF = `abuse-ops-${suffix}@test.com`;
  const OWNER = `abuse-cust-${suffix}@test.com`;
  const BAD_IP = `198.51.100.${Math.floor(Math.random() * 200) + 20}`;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let staffWs = "";
  let staffUserId = "";
  let customerWs = "";
  let hotKey = "";
  let quietKey = "";

  const call = (email: string, path: string) =>
    app.inject({
      method: "GET",
      url: `/api/v1${path}`,
      headers: { "x-stub-user-email": email },
    });
  const overview = async (window = "24h") =>
    (await call(STAFF, `/cops/api-abuse?window=${window}`)).json().data;

  async function membership(email: string) {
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
    return m!;
  }
  async function grant(workspaceId: string, userId: string, roleKey: string) {
    const [role] = await app
      .db!.select({ id: schema.roles.id })
      .from(schema.roles)
      .where(
        and(eq(schema.roles.key, roleKey), isNull(schema.roles.workspaceId)),
      );
    await app
      .db!.insert(schema.workspaceMemberRoles)
      .values({ workspaceId, userId, roleId: role!.id })
      .onConflictDoNothing();
  }
  /** n request-log rows for a key, spread over [fromHoursAgo, toHoursAgo). */
  const logRows = (
    keyId: string | null,
    n: number,
    fromHoursAgo: number,
    toHoursAgo: number,
    extra: {
      status?: number;
      error?: string;
      country?: string;
      ip?: string;
      endpoint?: string;
    } = {},
  ) =>
    app.db!.execute(sql`
      insert into api_request_log (request_id, workspace_id, api_key_id, method, endpoint, status_code, error_code, credits_charged, ip, country, created_at)
      select 'req_' || replace(gen_random_uuid()::text, '-', ''), ${keyId ? customerWs : null}::uuid, ${keyId}::uuid, 'POST', ${extra.endpoint ?? "/people/match"},
             ${extra.status ?? 200}, ${extra.error ?? null}, ${extra.status && extra.status >= 400 ? 0 : 1}, ${extra.ip ?? "203.0.113.10"}, ${extra.country ?? null},
             now() - (${fromHoursAgo}::numeric - (${fromHoursAgo - toHoursAgo}::numeric * g / ${n})) * interval '1 hour'
      from generate_series(0, ${n - 1}) g`);

  beforeAll(async () => {
    const base = {
      ...loadEnv(),
      CLERK_SECRET_KEY: undefined,
      LOG_LEVEL: "fatal" as const,
      OPENSEARCH_URL: undefined,
      API_KEY_PEPPER: PEPPER,
      PUBLIC_API_SPIKE_MIN_REQUESTS: 50,
    };
    app = await buildApp(base);
    await call(STAFF, "/me");
    await call(OWNER, "/me");
    const staff = await membership(STAFF);
    const owner = await membership(OWNER);
    staffWs = staff.workspaceId;
    staffUserId = staff.userId;
    customerWs = owner.workspaceId;
    await grant(staffWs, staffUserId, "owner");
    await grant(staffWs, staffUserId, "ops_access");
    await grant(customerWs, owner.userId, "owner");
    await app
      .db!.update(schema.users)
      .set({ isActive: true })
      .where(eq(schema.users.id, owner.userId));
    await app
      .db!.insert(schema.workspaceApiSettings)
      .values({
        workspaceId: customerWs,
        addonEnabled: true,
        liveAccessForTrial: true,
      })
      .onConflictDoUpdate({
        target: schema.workspaceApiSettings.workspaceId,
        set: { addonEnabled: true, liveAccessForTrial: true },
      });
    const cfg = { pepper: PEPPER, maxActiveKeys: 10 };
    hotKey = (
      await createPublicApiKey(
        app.db!,
        cfg,
        { workspaceId: customerWs, userId: owner.userId },
        { ipAllowlist: TEST_IP_ALLOWLIST, name: `Hot ${suffix}`, type: "live", scopes: ["people:read"] },
      )
    ).id;
    quietKey = (
      await createPublicApiKey(
        app.db!,
        cfg,
        { workspaceId: customerWs, userId: owner.userId },
        { ipAllowlist: TEST_IP_ALLOWLIST, name: `Quiet ${suffix}`, type: "test", scopes: ["people:read"] },
      )
    ).id;
    await app.db!.execute(
      sql`select api_request_log_ensure_partitions(now() - interval '40 days', 2)`,
    );

    // Hot key: 7 requests over the 7 days before (1/day), then 120 in the last 24 hours, from 3 countries.
    await logRows(hotKey, 7, 24 * 8 - 1, 25);
    await logRows(hotKey, 40, 23, 1, { country: "IN" });
    await logRows(hotKey, 40, 23, 1, { country: "US" });
    await logRows(hotKey, 40, 23, 1, { country: "DE" });
    // Quiet key: steady 20 a day, 5 of today's failing; no spike.
    await logRows(quietKey, 140, 24 * 8 - 1, 25);
    await logRows(quietKey, 15, 23, 1);
    await logRows(quietKey, 5, 23, 1, {
      status: 502,
      error: "upstream_unavailable",
    });
    // Someone guessing keys from one IP.
    await logRows(null, 9, 5, 1, {
      status: 401,
      error: "authentication_failed",
      ip: BAD_IP,
      country: "RU",
    });
    await logRows(null, 3, 5, 1, {
      status: 401,
      error: "key_revoked",
      ip: BAD_IP,
      country: "RU",
    });

    await app.close();
    app = await buildApp({ ...base, INTERNAL_WORKSPACE_ID: staffWs });
  }, 120000);

  afterAll(async () => {
    if (customerWs)
      await app
        .db!.delete(schema.apiRequestLog)
        .where(eq(schema.apiRequestLog.workspaceId, customerWs));
    await app
      .db!.delete(schema.apiRequestLog)
      .where(eq(schema.apiRequestLog.ip, BAD_IP));
    for (const ws of [customerWs, staffWs])
      if (ws)
        await app
          .db!.delete(schema.workspaces)
          .where(eq(schema.workspaces.id, ws));
    await app?.close();
  });

  it("refuses the customer itself", async () => {
    expect((await call(OWNER, "/cops/api-abuse")).statusCode).toBe(403);
    expect((await call(STAFF, "/cops/api-abuse?window=30d")).statusCode).toBe(
      422,
    );
  });

  it("ranks top keys with volume, error rate, countries and IPs", async () => {
    const d = await overview();
    const hot = d.top_keys.find((k: { key_id: string }) => k.key_id === hotKey);
    const quiet = d.top_keys.find(
      (k: { key_id: string }) => k.key_id === quietKey,
    );
    expect(hot).toMatchObject({
      key_name: `Hot ${suffix}`,
      requests: 120,
      errors: 0,
      countries: 3,
      ips: 1,
    });
    expect(hot.masked_key).toMatch(/^sk_live_[0-9a-f]{12}_••••$/);
    expect(quiet).toMatchObject({ requests: 20, errors: 5, error_rate: 0.25 });
    expect(JSON.stringify(d)).not.toMatch(/key_hmac|keyHmac/);
    expect(
      d.endpoints.find(
        (e: { endpoint: string }) => e.endpoint === "/people/match",
      ).server_errors,
    ).toBeGreaterThanOrEqual(5);
  });

  it("counts auth failures by code and by IP", async () => {
    const d = await overview();
    expect(d.auth_failures.total).toBeGreaterThanOrEqual(12);
    const ip = d.auth_failures.top_ips.find(
      (r: { ip: string }) => r.ip === BAD_IP,
    );
    expect(ip).toMatchObject({ count: 12, country: "RU" });
    expect(
      d.auth_failures.by_code.map((c: { code: string }) => c.code),
    ).toEqual(expect.arrayContaining(["authentication_failed", "key_revoked"]));
  });

  it("flags a key over 5× its 7-day daily average, and not a steady key", async () => {
    const d = await overview();
    const spike = d.spikes.find((s: { key_id: string }) => s.key_id === hotKey);
    expect(spike).toMatchObject({
      last_24h: 120,
      daily_average_7d: 1,
      ratio: 120,
    });
    expect(
      d.spikes.some((s: { key_id: string }) => s.key_id === quietKey),
    ).toBe(false);
  });

  it("lists keys used from 3 or more countries in the last 7 days", async () => {
    const d = await overview("7d");
    const hot = d.multi_country.find(
      (k: { key_id: string }) => k.key_id === hotKey,
    );
    expect(
      hot.countries.map((c: { country: string }) => c.country).sort(),
    ).toEqual(["DE", "IN", "US"]);
    expect(
      d.multi_country.some((k: { key_id: string }) => k.key_id === quietKey),
    ).toBe(false);
  });

  it("splits search margin into index-only and vendor-topped pages, with provider costs", async () => {
    const before = (await overview()).search_margin;
    // Logged without a key, so they don't change the hot key's spike numbers.
    const page = async (
      credits: number,
      vendor: { costMicros: number | null } | null,
    ) => {
      const raw = randomUUID();
      await app.db!.insert(schema.apiRequestLog).values({
        requestId: `req_${raw.replace(/-/g, "")}`,
        workspaceId: customerWs,
        apiKeyId: null,
        method: "POST",
        endpoint: "/people/search",
        statusCode: 200,
        creditsCharged: credits,
        priceApplied: { "search.index_page": 1, "search.vendor_result": 1 },
        ip: "203.0.113.10",
      });
      if (vendor) {
        await app.db!.insert(schema.providerCostEvents).values({
          workspaceId: customerWs,
          requestId: raw,
          source: "search",
          provider: "test_vendor",
          operation: "search",
          outcome: "ok",
          units: 1,
          costMicros: vendor.costMicros,
        });
      }
    };
    await page(1, null); // index-only: 1 credit, no vendor call
    await page(1, null);
    await page(6, { costMicros: 100_000 }); // vendor-topped: 1 + 5 vendor results, vendors cost $0.10
    await page(4, { costMicros: null }); // vendor-topped, vendor unit cost not configured
    const after = (await overview()).search_margin;
    const delta = (kind: string, field: string) =>
      after.kinds.find((k: { kind: string }) => k.kind === kind)[field] -
      before.kinds.find((k: { kind: string }) => k.kind === kind)[field];
    expect(after.credit_value_usd).toBe(0.07);
    expect(delta("index_only", "pages")).toBe(2);
    expect(delta("index_only", "credits")).toBe(2);
    expect(delta("vendor_topped", "pages")).toBe(2);
    expect(delta("vendor_topped", "credits")).toBe(10);
    expect(Math.round(delta("vendor_topped", "provider_cost_usd") * 100)).toBe(
      10,
    );
    expect(delta("vendor_topped", "uncosted_calls")).toBe(1);
    expect(Math.round(delta("vendor_topped", "revenue_usd") * 100)).toBe(70);
  });

  it("alerts the ops team once per key per day (PRD §9.4)", async () => {
    const cfg = {
      opsWorkspaceId: staffWs,
      INTERNAL_WORKSPACE_ID: staffWs,
      spikeMinRequests: 50,
    };
    spikeLogs.length = 0;
    const first = await runApiSpikeAlerts(app.db!, cfg);
    // PAPI-114: the line the monitoring alert matches on.
    expect(spikeLogs).toContainEqual(
      expect.objectContaining({ papi_alert: "spike", key_id: hotKey }),
    );
    expect(first.spikes).toBeGreaterThanOrEqual(1);
    const mine = await app
      .db!.select()
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.workspaceId, staffWs),
          eq(schema.notifications.userId, staffUserId),
          eq(schema.notifications.entityId, hotKey),
        ),
      );
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      type: "cops.api_spike",
      sourceEventId: spikeEventId(hotKey, new Date()),
    });
    expect(mine[0]!.title).toContain(`Hot ${suffix}`);
    expect(mine[0]!.body).toMatch(
      /120 requests in the last 24 hours, 120× its 7-day daily average/,
    );
    await runApiSpikeAlerts(app.db!, cfg);
    const again = await app
      .db!.select({ id: schema.notifications.id })
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.workspaceId, staffWs),
          eq(schema.notifications.entityId, hotKey),
        ),
      );
    expect(again).toHaveLength(1);
  });
});
