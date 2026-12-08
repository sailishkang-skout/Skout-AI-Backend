import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { getAiOpsReport } from "./ai-ops.service.js";
import { createApprovalRequest, rejectApproval } from "./approval-requests.service.js";
import { raiseAttention, resolveAttention } from "./attention.service.js";
import { classifyAndRecord, upsertActionMode, KILL_SWITCH_KEY } from "./policy-gateway.service.js";

/** Phase F — the AI operations report aggregates one workspace's counts and timings, nothing else. */
const config = loadEnv();
const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");

describe("getAiOpsReport", () => {
  const ws: string[] = [];
  let user: string;

  beforeAll(async () => {
    for (const k of [1, 2]) {
      const [w] = await db.insert(schema.workspaces).values({ name: `Ops ${k} ${Date.now()}`, slug: `ops-${k}-${Date.now()}` }).returning();
      ws.push(w!.id);
    }
    const [u] = await db.insert(schema.users).values({ email: `ops-${Date.now()}@example.test` }).returning();
    user = u!.id;
    const [a, b] = ws as [string, string];

    const req = await createApprovalRequest(db, { workspaceId: a, kind: "enroll", actionKey: "copilot.enroll_list", policyKey: "dexter.enroll_list", requestedBy: { type: "agent", id: "x" }, payload: { listId: "l" }, preview: {} });
    await rejectApproval(db, { workspaceId: a, approvalId: req.id, userId: user });
    await createApprovalRequest(db, { workspaceId: a, kind: "enroll", actionKey: "copilot.enroll_list", policyKey: "dexter.enroll_list", requestedBy: { type: "agent", id: "x" }, payload: { listId: "m" }, preview: {} });

    await db.insert(schema.llmCalls).values([
      { workspaceId: a, purpose: "reply_tag", model: "m1", promptTokens: 100, completionTokens: 20, costUsd: "0.010000", latencyMs: 400, status: "ok" },
      { workspaceId: a, purpose: "reply_tag", model: "m1", latencyMs: 900, status: "error" },
      { workspaceId: b, purpose: "copilot_chat", model: "m2", costUsd: "5.000000", status: "ok" },
    ]);

    await upsertActionMode(db, a, "sequence.enroll", "auto");
    await upsertActionMode(db, a, KILL_SWITCH_KEY, "off");
    await classifyAndRecord(db, { workspaceId: a, actionKey: "sequence.enroll", actorType: "system" });

    const done = await raiseAttention(db, { workspaceId: a, entityType: "contact", entityId: "c1", title: "t", reasonCode: "buying_signal", score: 50, dedupeKey: "o1" });
    await resolveAttention(db, { workspaceId: a, id: done!.id, userId: user, action: "done" });
    await raiseAttention(db, { workspaceId: a, entityType: "contact", entityId: "c2", title: "t", reasonCode: "risk_signal", score: 60, dedupeKey: "o2" });

    await db.insert(schema.skoutEvents).values({ id: crypto.randomUUID(), workspaceId: a, type: "icp.approved", aggregateId: "x", correlationId: "x", occurredAt: new Date() });
  });

  afterAll(async () => {
    for (const id of ws) await db.delete(schema.workspaces).where(eq(schema.workspaces.id, id));
    await db.delete(schema.users).where(eq(schema.users.id, user));
    await sql.end();
  });

  it("reports one workspace's approvals, policy holds, LLM cost, outbox and attention", async () => {
    const r = await getAiOpsReport(db, ws[0]!, new Date(Date.now() - 60_000));
    expect(r.approvals.byStatus.map((x) => `${x.status}:${x.count}`).sort()).toEqual(["pending:1", "rejected:1"]);
    expect(r.approvals.decisionSeconds.p50).not.toBeNull();
    expect(r.policy).toContainEqual(expect.objectContaining({ actionKey: "sequence.enroll", outcome: "denied", heldBy: "kill_switch", count: 1 }));
    expect(r.llm.byFeature).toEqual([expect.objectContaining({ purpose: "reply_tag", feature: "Reply tagging", calls: 2, errors: 1, tokens: 120 })]);
    expect(r.llm.totalCostUsd).toBeCloseTo(0.01);
    expect(r.llm.errorRate).toBe(0.5);
    expect(r.eventSpine.waiting).toBe(1);
    expect(r.attention.openByReason).toEqual([{ reasonCode: "risk_signal", count: 1 }]);
    expect(r.attention.acceptanceRate).toBe(1);
    expect(JSON.stringify(r)).not.toContain("copilot_chat");
  });
});
