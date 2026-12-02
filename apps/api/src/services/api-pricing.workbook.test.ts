/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: none owned by apps/crm. The check matches the price operation names "companies.*" and
 *     "contacts.*" (price keys, not tables); the test only writes workspaces, users, entitlements and admin config.
 *   - Owning service: apps/api
 *   - Reason: WB2-031 price resolver test (Workbooks PRD §7.3.2 operation names).
 *   - Review date: 2026-11-30
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { COLUMN_OPERATIONS } from "@skout/pal";
import { API_PRICE_OPERATIONS, COPS_CONFIG_SCHEMAS, PRICE_OPERATIONS, type PriceOperation } from "@skout/shared";
import { ApiPricingService, defaultOwnKeyPrice } from "./api-pricing.service.js";
import { WORKBOOK_PRICE_OPERATION, maxCreditsForCell, workbookCellPrice } from "./workbook-billing.service.js";
import { ENRICHMENT_OPERATIONS } from "./workbook-v2-column-config.js";

/** Operation, price key, default price and default own-key price (Workbooks PRD §7.3.2, BILL-3). */
const EXPECTED = [
  ["find_email", "contacts.email_find", 1, 1],
  ["verify_email", "emails.verify", 0, 0],
  ["find_phone", "contacts.phone_find", 10, 8],
  ["company_data", "companies.lookup", 1, 1],
  ["linkedin_profile", "people.linkedin_profile", 1, 1],
  ["company_domain", "companies.domain_from_name", 1, 1],
] as const;

describe("workbook price operations (WB2-031)", () => {
  it("prices every column operation the API and the waterfall know", () => {
    const all = EXPECTED.map(([op]) => op).sort();
    expect([...ENRICHMENT_OPERATIONS].sort()).toEqual(all);
    expect([...COLUMN_OPERATIONS].sort()).toEqual(all);
    for (const [op, priced] of EXPECTED) {
      expect(WORKBOOK_PRICE_OPERATION[op]).toBe(priced);
      expect(PRICE_OPERATIONS).toContain(priced);
    }
  });

  it("adds the workbook-only operations without changing the public API's list", () => {
    expect(API_PRICE_OPERATIONS).not.toContain("people.linkedin_profile");
    expect(API_PRICE_OPERATIONS).not.toContain("companies.domain_from_name");
  });

  it("makes the default own-key price 75% rounded up", () => {
    expect([0, 1, 2, 3, 4, 5, 10, 11, 100].map(defaultOwnKeyPrice)).toEqual([0, 1, 2, 3, 3, 4, 8, 9, 75]);
  });

  it("lets CustomerOps config hold workbook and own-key prices, and refuses bad ones", () => {
    const parse = (value: unknown) => COPS_CONFIG_SCHEMAS.api_price.safeParse(value).success;
    expect(parse({ prices: { "people.linkedin_profile": 2 }, own_key_prices: { "contacts.phone_find": 3 } })).toBe(true);
    expect(parse({ prices: {} })).toBe(true);
    expect(parse({ prices: { "made.up": 1 } })).toBe(false);
    expect(parse({ prices: {}, own_key_prices: { "contacts.phone_find": 1.5 } })).toBe(false);
    expect(parse({ prices: {}, own_key_prices: { "contacts.phone_find": -1 } })).toBe(false);
  });

  it("reserves for the dearest source a column's maximum allows", () => {
    const price = { operation: "contacts.phone_find" as const, platform: 10, workspace: 8 };
    expect(maxCreditsForCell(price, ["platform", "workspace"])).toBe(10);
    expect(maxCreditsForCell(price, ["platform", "workspace"], 9)).toBe(8);
    expect(maxCreditsForCell(price, ["platform"], 9)).toBe(0);
    expect(maxCreditsForCell(price, ["workspace"], 10)).toBe(8);
  });
});

const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("workbook prices (WB2-031, Postgres)", () => {
  const { db, sql } = createDb(url as string);
  const platformWs = randomUUID();
  const customerWs = randomUUID();
  let staffId: string;
  const cfg = { INTERNAL_WORKSPACE_ID: platformWs, searchCreditCost: 1 };
  const ctx = () => ({ workspaceId: platformWs, userId: staffId, requestId: `req_${randomUUID()}` });
  const staff = () => ({ workspaceId: platformWs, staffId });

  beforeAll(async () => {
    await db.insert(schema.workspaces).values([
      { id: platformWs, name: "Skout CustomerOps", slug: `wb2-031-ops-${platformWs}` },
      { id: customerWs, name: "Customer", slug: `wb2-031-cust-${customerWs}` },
    ]);
    const [u] = await db.insert(schema.users).values({ email: `wb2-031-${platformWs.slice(0, 8)}@test.com` }).returning();
    staffId = u!.id;
  });
  afterAll(async () => {
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, customerWs));
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, platformWs));
    await db.delete(schema.users).where(eq(schema.users.id, staffId));
    await sql.end();
  });

  it.each(EXPECTED)("%s: default, global and workspace prices, and own-key at every level", async (op, priced, price, ownKey) => {
    const svc = new ApiPricingService(db, cfg);
    const now = () => workbookCellPrice(svc, customerWs, op);
    await svc.setGlobalPrices(ctx(), {}, "start", {});
    expect(await now()).toEqual({ operation: priced, platform: price, workspace: ownKey });

    // A new price carries the own-key price with it until one is set.
    await svc.setGlobalPrices(ctx(), { [priced]: 20 }, "global price");
    expect(await now()).toEqual({ operation: priced, platform: 20, workspace: 15 });
    await svc.setGlobalPrices(ctx(), { [priced]: 20 }, "global own-key price", { [priced]: 6 });
    expect(await now()).toEqual({ operation: priced, platform: 20, workspace: 6 });
    // Changing normal prices alone leaves own-key prices as they were.
    await svc.setGlobalPrices(ctx(), { [priced]: 24 }, "normal price only");
    expect(await now()).toEqual({ operation: priced, platform: 24, workspace: 6 });

    await svc.setWorkspacePrice(staff(), customerWs, priced, 30, "deal");
    expect(await now()).toEqual({ operation: priced, platform: 30, workspace: 6 });
    expect(await svc.setWorkspacePrice(staff(), customerWs, priced, 2, "own-key deal", "own_key")).toEqual({ operation: priced, credits: 2, source: "workspace" });
    expect(await now()).toEqual({ operation: priced, platform: 30, workspace: 2 });

    await svc.setWorkspacePrice(staff(), customerWs, priced, null, "ended", "own_key");
    expect((await now()).workspace).toBe(6);
    await svc.setGlobalPrices(ctx(), {}, "reset", {});
    expect(await now()).toEqual({ operation: priced, platform: 30, workspace: 23 });
    await svc.setWorkspacePrice(staff(), customerWs, priced, null, "ended");
    expect(await now()).toEqual({ operation: priced, platform: price, workspace: ownKey });
  });

  it("audits an own-key override apart from the price, and leaves the public price list as it was", async () => {
    const svc = new ApiPricingService(db, cfg);
    await svc.setWorkspacePrice(staff(), customerWs, "contacts.phone_find", 4, "own key", "own_key");
    const [audit] = await db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.workspaceId, customerWs), eq(schema.auditLogs.action, "api_price.workspace_own_key_override_set"))).orderBy(desc(schema.auditLogs.createdAt)).limit(1);
    expect(audit).toMatchObject({ afterState: { operation: "contacts.phone_find", credits: 4 }, reason: "own key" });
    const list = await svc.priceList(customerWs);
    expect(Object.keys(list).sort()).toEqual([...API_PRICE_OPERATIONS].sort());
    expect(list["contacts.phone_find"].credits).toBe(10);
    await expect(svc.setWorkspacePrice(staff(), customerWs, "made.up" as PriceOperation, 1, "x")).rejects.toThrow("Unknown operation");
  });
});
