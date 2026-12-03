/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: deals, contacts, companies, pipelines, pipeline_stages (test fixtures)
 *   - Owning service: apps/crm
 *   - Reason: Phase E / N9 deal risk sweep test.
 *   - Review date: 2027-03-03
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { assessDealRisk, sweepDealRisk } from "./deal-risk.service.js";
import { listAttention } from "./attention.service.js";
import { recordSignal } from "./signal.service.js";

const config = loadEnv();
const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");

describe("deal risk sweep (N9) on Postgres", () => {
  let ws: string;
  let owner: string;
  let riskyDeal: string;
  let healthyDeal: string;
  const prospectId = `risk-${Date.now()}`;

  beforeAll(async () => {
    const [w] = await db.insert(schema.workspaces).values({ name: `Risk ${Date.now()}`, slug: `risk-${Date.now()}` }).returning();
    ws = w!.id;
    const [u] = await db.insert(schema.users).values({ email: `risk-owner-${Date.now()}@example.test` }).returning();
    owner = u!.id;
    const [pipeline] = await db.insert(schema.pipelines).values({ workspaceId: ws, name: "Sales" }).returning();
    const [stage] = await db.insert(schema.pipelineStages).values({ pipelineId: pipeline!.id, name: "Discovery", orderIndex: 0 }).returning();
    const [company] = await db.insert(schema.companies).values({ workspaceId: ws, name: "Acme" }).returning();
    await db.insert(schema.contacts).values({ workspaceId: ws, companyId: company!.id, firstName: "Ada", sourceProspectId: prospectId });
    await recordSignal(db, { workspaceId: ws, entityType: "prospect", entityId: prospectId, signalType: "budget_freeze", reason: "frozen" });
    const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const [r] = await db
      .insert(schema.deals)
      .values({ workspaceId: ws, companyId: company!.id, pipelineId: pipeline!.id, stageId: stage!.id, ownerId: owner, name: "Acme expansion", closeDate: "2026-01-01", createdAt: old })
      .returning();
    riskyDeal = r!.id;
    const [h] = await db
      .insert(schema.deals)
      .values({ workspaceId: ws, pipelineId: pipeline!.id, stageId: stage!.id, ownerId: owner, name: "New deal" })
      .returning();
    healthyDeal = h!.id;
  });

  afterAll(async () => {
    await db.delete(schema.signals).where(eq(schema.signals.entityId, prospectId));
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await db.delete(schema.users).where(eq(schema.users.id, owner));
    await sql.end();
  });

  it("explains the risk of a stale, overdue deal with a frozen budget", async () => {
    const risk = await assessDealRisk(db, ws, riskyDeal);
    expect(risk!.level).toBe("high");
    expect(risk!.drivers.map((d) => d.code).sort()).toEqual(["close_date_passed", "never_engaged", "risk_signal"]);
    expect(await assessDealRisk(db, ws, crypto.randomUUID())).toBeNull();
  });

  it("flags only the risky deal, for its owner, once", async () => {
    expect(await sweepDealRisk(db, ws)).toEqual({ assessed: 2, flagged: 1 });
    await sweepDealRisk(db, ws);
    const items = (await listAttention(db, ws, owner)).filter((i) => i.entityType === "deal");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ entityId: riskyDeal, reasonCode: "risk_signal", assigneeUserId: owner });
    expect(items.some((i) => i.entityId === healthyDeal)).toBe(false);
  });
});
