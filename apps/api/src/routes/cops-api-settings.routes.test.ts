import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@skout/db";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";
import {
  API_TERMS_VERSION,
  getAddonStatus,
} from "../services/public-api-addon.service.js";

/** PAPI-090 (OPS-1) against a real, migrated Postgres: per-workspace API settings in CustomerOps. */
const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("PAPI-090 CustomerOps per-workspace API settings", () => {
  const suffix = randomUUID().slice(0, 8);
  const STAFF = `api-set-ops-${suffix}@test.com`;
  const CUSTOMER = `api-set-cust-${suffix}@test.com`;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let staffWs = "";
  let customerWs = "";
  let customerUserId = "";

  const call = (
    email: string,
    method: "GET" | "PUT" | "POST",
    path: string,
    body?: unknown,
  ) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: {
        "x-stub-user-email": email,
        "content-type": "application/json",
      },
      ...(body !== undefined ? { payload: body as object } : {}),
    });
  const settingsPath = () => `/cops/workspaces/${customerWs}/api-settings`;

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
  const audits = (action: string) =>
    app
      .db!.select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.workspaceId, customerWs),
          eq(schema.auditLogs.action, action),
        ),
      );

  beforeAll(async () => {
    const base = {
      ...loadEnv(),
      CLERK_SECRET_KEY: undefined,
      LOG_LEVEL: "fatal" as const,
      OPENSEARCH_URL: undefined,
    };
    app = await buildApp(base);
    await call(STAFF, "GET", "/me");
    await call(CUSTOMER, "GET", "/me");
    const staff = await membership(STAFF);
    const customer = await membership(CUSTOMER);
    staffWs = staff.workspaceId;
    customerWs = customer.workspaceId;
    customerUserId = customer.userId;
    await grant(staffWs, staff.userId, "owner");
    await grant(staffWs, staff.userId, "ops_access");
    await grant(customerWs, customerUserId, "owner"); // every workspace permission, access:manage included
    await app.close();
    app = await buildApp({ ...base, INTERNAL_WORKSPACE_ID: staffWs });
  }, 90000);

  afterAll(async () => {
    for (const ws of [customerWs, staffWs])
      if (ws)
        await app
          .db!.delete(schema.workspaces)
          .where(eq(schema.workspaces.id, ws));
    await app?.close();
  });

  it("refuses the customer itself on every route", async () => {
    expect((await call(CUSTOMER, "GET", settingsPath())).statusCode).toBe(403);
    expect(
      (await call(CUSTOMER, "PUT", settingsPath(), { rate_tier: "enterprise" }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await call(
          CUSTOMER,
          "POST",
          `/cops/workspaces/${customerWs}/api-addon/enable`,
          { reason: "x" },
        )
      ).statusCode,
    ).toBe(403);
  });

  it("shows the add-on state, settings and the defaults they fall back to", async () => {
    const res = await call(STAFF, "GET", settingsPath());
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(d).toMatchObject({
      workspace_id: customerWs,
      addon: {
        enabled: false,
        accepted_terms_version: null,
        current_terms_version: API_TERMS_VERSION,
      },
      request: null,
      active_keys: 0,
      settings: {
        live_access_for_trial: false,
        rate_tier: "standard",
        verify_daily_quota: null,
        monthly_credit_cap: null,
      },
    });
    expect(d.defaults.verify_daily_quota).toBeGreaterThan(0);
    expect(d.rate_tiers.map((t: { tier: string }) => t.tier)).toEqual([
      "standard",
      "high",
      "enterprise",
    ]);
    expect(
      (
        await call(
          STAFF,
          "GET",
          `/cops/workspaces/${randomUUID()}/api-settings`,
        )
      ).statusCode,
    ).toBe(404);
  });

  it("updates settings, audits only what changed with old and new values, and resets to default with null", async () => {
    const res = await call(STAFF, "PUT", settingsPath(), {
      rate_tier: "high",
      verify_daily_quota: 200,
      live_access_for_trial: true,
      monthly_credit_cap: null,
      reason: "Pilot",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.settings).toMatchObject({
      rate_tier: "high",
      verify_daily_quota: 200,
      live_access_for_trial: true,
      monthly_credit_cap: null,
    });
    const [a] = await audits("api_settings.updated");
    expect(a).toMatchObject({ actorType: "staff", reason: "Pilot" });
    expect(a!.beforeState).toEqual({
      rate_tier: "standard",
      verify_daily_quota: null,
      live_access_for_trial: false,
    });
    expect(a!.afterState).toEqual({
      rate_tier: "high",
      verify_daily_quota: 200,
      live_access_for_trial: true,
    });

    const reset = await call(STAFF, "PUT", settingsPath(), {
      verify_daily_quota: null,
    });
    expect(reset.json().data.settings.verify_daily_quota).toBeNull();
    // Saving the same values again writes no audit row.
    await call(STAFF, "PUT", settingsPath(), { rate_tier: "high" });
    expect(await audits("api_settings.updated")).toHaveLength(2);
  });

  it("rejects bad values", async () => {
    for (const body of [
      {},
      { rate_tier: "unlimited" },
      { verify_daily_quota: 0 },
      { max_active_keys: 1000 },
      { addon_enabled: true },
      { rate_tier: "high", reason: 5 },
    ]) {
      expect(
        (await call(STAFF, "PUT", settingsPath(), body)).statusCode,
        JSON.stringify(body),
      ).toBe(422);
    }
  });

  it("can't switch the add-on on for a workspace that never accepted the terms", async () => {
    const res = await call(
      STAFF,
      "POST",
      `/cops/workspaces/${customerWs}/api-addon/enable`,
      { reason: "Asked by sales" },
    );
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/hasn't accepted the current API terms/);
    expect((await getAddonStatus(app.db!, customerWs)).enabled).toBe(false);
  });

  it("disables with a reason, then re-enables once the current terms were accepted", async () => {
    await app
      .db!.insert(schema.apiTermsAcceptances)
      .values({
        workspaceId: customerWs,
        userId: customerUserId,
        termsVersion: API_TERMS_VERSION,
      });
    await app
      .db!.insert(schema.workspaceApiSettings)
      .values({ workspaceId: customerWs, addonEnabled: true })
      .onConflictDoUpdate({
        target: schema.workspaceApiSettings.workspaceId,
        set: { addonEnabled: true },
      });

    expect(
      (
        await call(
          STAFF,
          "POST",
          `/cops/workspaces/${customerWs}/api-addon/disable`,
          { reason: "  " },
        )
      ).statusCode,
    ).toBe(422);
    const off = await call(
      STAFF,
      "POST",
      `/cops/workspaces/${customerWs}/api-addon/disable`,
      { reason: "Abuse report" },
    );
    expect(off.statusCode).toBe(200);
    expect(off.json().data.addon).toMatchObject({
      enabled: false,
      disabled_reason: "Abuse report",
    });

    const on = await call(
      STAFF,
      "POST",
      `/cops/workspaces/${customerWs}/api-addon/enable`,
      { reason: "Resolved with customer" },
    );
    expect(on.statusCode).toBe(200);
    expect(on.json().data.addon).toMatchObject({
      enabled: true,
      disabled_reason: null,
    });
    expect(
      (
        await call(
          STAFF,
          "POST",
          `/cops/workspaces/${customerWs}/api-addon/enable`,
          { reason: "again" },
        )
      ).statusCode,
    ).toBe(409);
    const enabled = await audits("api_addon.enabled");
    expect(enabled.at(-1)).toMatchObject({
      actorType: "staff",
      reason: "Resolved with customer",
    });
  });
});
