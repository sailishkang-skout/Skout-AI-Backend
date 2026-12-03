import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "@skout/db";
import { and, eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { applyThresholdProposal, generateLearningProposals, LEARNING_RAISE_THRESHOLD_ACTION } from "./learning-proposals.service.js";

/** N8 on Postgres: measured outcomes become a pending proposal; applying it checks nothing changed since. The reply-rate query is supplied (gtm_learning_outcomes rows need full sequence fixtures). */
const config = loadEnv();
const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");

describe("learning proposals on Postgres", () => {
  let ws: string;
  let ruleId: string;

  beforeAll(async () => {
    const [w] = await db.insert(schema.workspaces).values({ name: `Learn ${Date.now()}`, slug: `learn-${Date.now()}` }).returning();
    ws = w!.id;
    const [rule] = await db
      .insert(schema.activationRules)
      .values({ workspaceId: ws, name: "Score 60 to outbound", scoreThreshold: 60, targetAction: "activate" })
      .returning();
    ruleId = rule!.id;
  });

  afterAll(async () => {
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await sql.end();
  });

  it("raises one pending proposal with its evidence, and not again while it is pending", async () => {
    // 60-69 replied 3% (6/200), 70+ replied 15% (30/200).
    const bands = async () => ({ nearBand: { n: 200, replies: 6 }, aboveBand: { n: 200, replies: 30 } });
    expect((await generateLearningProposals(db, ws, { bands })).thresholdProposals).toBe(1);
    expect((await generateLearningProposals(db, ws, { bands })).thresholdProposals).toBe(0);
    const [req] = await db
      .select()
      .from(schema.approvalRequests)
      .where(and(eq(schema.approvalRequests.workspaceId, ws), eq(schema.approvalRequests.actionKey, LEARNING_RAISE_THRESHOLD_ACTION)));
    expect(req).toMatchObject({ status: "pending", requiredPermission: "automation:manage", payload: { ruleId, from: 60, to: 70 } });
    expect(req!.rationale).toMatch(/replied 3\.0% of 200.*15\.0% of 200/);
  });

  it("applies the change only if the rule still has the threshold the proposal saw", async () => {
    await db.update(schema.activationRules).set({ scoreThreshold: 65 }).where(eq(schema.activationRules.id, ruleId));
    expect(await applyThresholdProposal(db, ws, { ruleId, from: 60, to: 70 })).toMatchObject({ ok: false, result: { error: "rule_changed_since_proposal" } });
    await db.update(schema.activationRules).set({ scoreThreshold: 60 }).where(eq(schema.activationRules.id, ruleId));
    expect((await applyThresholdProposal(db, ws, { ruleId, from: 60, to: 70 })).ok).toBe(true);
    const [rule] = await db.select().from(schema.activationRules).where(eq(schema.activationRules.id, ruleId));
    expect(rule!.scoreThreshold).toBe(70);
  });
});
