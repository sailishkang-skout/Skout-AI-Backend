import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@skout/db";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";
import { ApiPricingService } from "../services/api-pricing.service.js";

/** PAPI-091 (OPS-2, D4) against a real, migrated Postgres: global prices and per-workspace overrides. */
const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("PAPI-091 CustomerOps API price management", () => {
  const suffix = randomUUID().slice(0, 8);
  const STAFF = `api-price-ops-${suffix}@test.com`;
  const CUSTOMER = `api-price-cust-${suffix}@test.com`;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let staffWs = "";
  let customerWs = "";
  let base: ReturnType<typeof loadEnv>;

  const call = (
    email: string,
    method: "GET" | "PUT",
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
  const freshPrices = () =>
    new ApiPricingService(app.db!, {
      INTERNAL_WORKSPACE_ID: staffWs,
      searchCreditCost: base.SEARCH_CREDIT_COST,
    });

  beforeAll(async () => {
    base = {
      ...loadEnv(),
      CLERK_SECRET_KEY: undefined,
      LOG_LEVEL: "fatal",
      OPENSEARCH_URL: undefined,
    } as ReturnType<typeof loadEnv>;
    app = await buildApp(base);
    await call(STAFF, "GET", "/me");
    await call(CUSTOMER, "GET", "/me");
    const staff = await membership(STAFF);
    const customer = await membership(CUSTOMER);
    staffWs = staff.workspaceId;
    customerWs = customer.workspaceId;
    await grant(staffWs, staff.userId, "owner");
    await grant(staffWs, staff.userId, "ops_access");
    await grant(customerWs, customer.userId, "owner");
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

  it("refuses the customer on every price route", async () => {
    expect((await call(CUSTOMER, "GET", "/cops/api-prices")).statusCode).toBe(
      403,
    );
    expect(
      (
        await call(CUSTOMER, "PUT", "/cops/api-prices", {
          prices: { "people.lookup": 0 },
          reason: "x",
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await call(
          CUSTOMER,
          "PUT",
          `/cops/workspaces/${customerWs}/api-prices/people.lookup`,
          { credits: 0, reason: "x" },
        )
      ).statusCode,
    ).toBe(403);
  });

  it("lists every operation at its code default with no history before any change", async () => {
    const res = await call(STAFF, "GET", "/cops/api-prices");
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(d.prices).toHaveLength(9);
    expect(
      d.prices.find(
        (p: { operation: string }) => p.operation === "contacts.phone_find",
      ),
    ).toEqual({
      operation: "contacts.phone_find",
      code_default: 10,
      global: null,
      effective: 10,
    });
    expect(d.history).toEqual([]);
  });

  it("changes global prices with a reason and records who, when, old and new", async () => {
    expect(
      (
        await call(STAFF, "PUT", "/cops/api-prices", {
          prices: { "contacts.phone_find": 12 },
          reason: " ",
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await call(STAFF, "PUT", "/cops/api-prices", {
          prices: { "contacts.phone_find": -1 },
          reason: "x",
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await call(STAFF, "PUT", "/cops/api-prices", {
          prices: { "made.up": 1 },
          reason: "x",
        })
      ).statusCode,
    ).toBe(422);

    const res = await call(STAFF, "PUT", "/cops/api-prices", {
      prices: { "contacts.phone_find": 12, "people.lookup": 2 },
      reason: "Vendor cost went up",
    });
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(
      d.prices.find(
        (p: { operation: string }) => p.operation === "contacts.phone_find",
      ),
    ).toMatchObject({ global: 12, effective: 12 });
    expect(d.history).toHaveLength(2);
    expect(d.history).toContainEqual(
      expect.objectContaining({
        operation: "contacts.phone_find",
        old_credits: 10,
        new_credits: 12,
        reason: "Vendor cost went up",
        by_email: STAFF,
      }),
    );
    expect(
      (await freshPrices().priceFor(customerWs, "contacts.phone_find")).credits,
    ).toBe(12);

    // null puts the code default back; the earlier change stays in history.
    const back = await call(STAFF, "PUT", "/cops/api-prices", {
      prices: { "contacts.phone_find": null },
      reason: "Revert",
    });
    const h = back.json().data.history;
    expect(h[0]).toMatchObject({
      operation: "contacts.phone_find",
      old_credits: 12,
      new_credits: 10,
      reason: "Revert",
    });
    expect(h).toHaveLength(3);
    expect(
      back
        .json()
        .data.prices.find(
          (p: { operation: string }) => p.operation === "people.lookup",
        ).effective,
    ).toBe(2);
  });

  it("sets and clears a workspace override, with history", async () => {
    const path = `/cops/workspaces/${customerWs}/api-prices/contacts.email_find`;
    expect((await call(STAFF, "PUT", path, { credits: 0 })).statusCode).toBe(
      422,
    );
    expect(
      (
        await call(
          STAFF,
          "PUT",
          `/cops/workspaces/${customerWs}/api-prices/nope`,
          { credits: 1, reason: "x" },
        )
      ).statusCode,
    ).toBe(404);

    const set = await call(STAFF, "PUT", path, {
      credits: 0,
      reason: "Design partner",
    });
    expect(set.statusCode).toBe(200);
    const row = set
      .json()
      .data.prices.find(
        (p: { operation: string }) => p.operation === "contacts.email_find",
      );
    expect(row).toMatchObject({
      effective: 0,
      source: "workspace",
      override: 0,
      global_effective: 1,
    });
    expect(
      (await freshPrices().priceFor(customerWs, "contacts.email_find")).credits,
    ).toBe(0);

    const cleared = await call(STAFF, "PUT", path, {
      credits: null,
      reason: "Pilot over",
    });
    const v = cleared.json().data;
    expect(
      v.prices.find(
        (p: { operation: string }) => p.operation === "contacts.email_find",
      ),
    ).toMatchObject({ effective: 1, source: "default", override: null });
    expect(v.history[0]).toMatchObject({
      operation: "contacts.email_find",
      old_credits: 0,
      new_credits: null,
      reason: "Pilot over",
      by_email: STAFF,
    });
    expect(v.history[1]).toMatchObject({
      old_credits: null,
      new_credits: 0,
      reason: "Design partner",
    });
  });

  it("keeps workbook prices when an API price changes, and doesn't let this screen edit them", async () => {
    const { userId } = await membership(STAFF);
    await freshPrices().setGlobalPrices(
      { workspaceId: staffWs, userId, requestId: randomUUID() },
      { "people.linkedin_profile": 7 } as Record<string, number>,
      "workbook prices",
      { "contacts.phone_find": 4 },
    );
    const res = await call(STAFF, "PUT", "/cops/api-prices", {
      prices: { "contacts.phone_find": 13 },
      reason: "API price only",
    });
    expect(res.statusCode).toBe(200);
    const prices = freshPrices();
    expect(
      (await prices.priceFor(customerWs, "people.linkedin_profile")).credits,
    ).toBe(7);
    expect(
      (await prices.ownKeyPriceFor(customerWs, "contacts.phone_find")).credits,
    ).toBe(4);
    const refused = await call(
      STAFF,
      "PUT",
      `/cops/workspaces/${customerWs}/api-prices/people.linkedin_profile`,
      { credits: 1, reason: "not an API price" },
    );
    expect(refused.statusCode).toBe(404);
  });
});
