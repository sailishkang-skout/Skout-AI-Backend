import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { proposeDexterPlan, invokeDexterPlan, approveDexterPlan, rejectDexterPlan } from "./dexter-journey.service.js";

const { dexterPlans, workspaces, sequences, sequenceSteps, lists, listMembers, users } = schema;

describe("dexter-journey.service — actionType extension", () => {
  const config = loadEnv();
  const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");
  let workspaceId: string;
  /** R5 — plans are approved by a named person. */
  let approverId: string;

  beforeAll(async () => {
    const [u] = await db.insert(users).values({ email: `dexter-approver-${Date.now()}@example.test` }).returning();
    approverId = u!.id;
    const [ws] = await db
      .insert(workspaces)
      .values({ name: `Dexter Journey Test WS ${Date.now()}`, slug: `dexter-journey-test-${Date.now()}` })
      .returning();
    workspaceId = ws!.id;
  });

  afterAll(async () => {
    await db.delete(dexterPlans).where(eq(dexterPlans.workspaceId, workspaceId));
    await db.delete(users).where(eq(users.id, approverId));
    await sql.end();
  });

  it("proposeDexterPlan without actionType keeps the existing brief-only proposal shape", async () => {
    const { plan } = await proposeDexterPlan(db, config, { workspaceId, brief: "Just a brief, no action" });
    expect(plan.status).toBe("proposed");
    const proposal = plan.proposal as Record<string, unknown>;
    expect(proposal.actionType).toBeUndefined();
    expect(proposal.hypothesis).toContain("Just a brief");
  });

  it("proposeDexterPlan with actionType/actionParams folds them into proposal", async () => {
    const { plan } = await proposeDexterPlan(db, config, {
      workspaceId,
      brief: "Enroll regional list into sequence",
      actionType: "enroll_sequence",
      actionParams: { sequenceId: "seq-x", listId: "list-x" },
    });
    const proposal = plan.proposal as Record<string, unknown>;
    expect(proposal.actionType).toBe("enroll_sequence");
    expect(proposal.actionParams).toEqual({ sequenceId: "seq-x", listId: "list-x" });
  });

  it("invokeDexterPlan with no actionType keeps today's canned-outcome stub behavior", async () => {
    const { plan } = await proposeDexterPlan(db, config, { workspaceId, brief: "Brief only plan" });
    await approveDexterPlan(db, config, workspaceId, plan.id, approverId);
    const { plan: invoked } = await invokeDexterPlan(db, config, workspaceId, plan.id);
    expect(invoked.status).toBe("invoked");
    expect((invoked.outcome as Record<string, unknown>).invoked).toBe(true);
    expect((invoked.outcome as Record<string, unknown>).learningHint).toBe("threshold_unchanged");
  });

  it("invokeDexterPlan with actionType enroll_sequence calls the real adapter and persists its result", async () => {
    const [seq] = await db
      .insert(sequences)
      .values({ workspaceId, name: "Orchestrator Test Sequence", status: "active", mode: "A" })
      .returning();
    await db.insert(sequenceSteps).values({ sequenceId: seq!.id, stepOrder: 1, stepType: "email" });
    const prospectId = `test-prospect-${Date.now()}`;
    const [list] = await db.insert(lists).values({ workspaceId, name: "Orchestrator Test List" }).returning();
    await db.insert(listMembers).values({ listId: list!.id, prospectId });

    const { plan } = await proposeDexterPlan(db, config, {
      workspaceId,
      brief: "Enroll test list into test sequence",
      actionType: "enroll_sequence",
      actionParams: { sequenceId: seq!.id, listId: list!.id },
    });
    await approveDexterPlan(db, config, workspaceId, plan.id, approverId);
    const { plan: invoked } = await invokeDexterPlan(db, config, workspaceId, plan.id);

    expect(invoked.status).toBe("invoked");
    const outcome = invoked.outcome as Record<string, unknown>;
    expect(outcome.enrolled).toBe(1);
    expect(outcome.skipped).toBe(0);
  });

  it("invokeDexterPlan moves to status failed (not left dangling at approved) when the adapter throws", async () => {
    const { plan } = await proposeDexterPlan(db, config, {
      workspaceId,
      brief: "Enroll into a sequence that doesn't exist",
      actionType: "enroll_sequence",
      actionParams: { sequenceId: "00000000-0000-0000-0000-000000000000", listId: "00000000-0000-0000-0000-000000000000" },
    });
    await approveDexterPlan(db, config, workspaceId, plan.id, approverId);
    const { plan: invoked } = await invokeDexterPlan(db, config, workspaceId, plan.id);

    expect(invoked.status).toBe("failed");
    expect((invoked.outcome as Record<string, unknown>).error).toBeTruthy();
  });

  it("invokeDexterPlan with an unrecognized actionType fails closed (status failed, error captured) instead of reporting success", async () => {
    const { plan } = await proposeDexterPlan(db, config, {
      workspaceId,
      brief: "Do something not yet implemented",
      actionType: "enroll_sequences", // typo — not a recognized actionType
      actionParams: { sequenceId: "seq-x" },
    });
    await approveDexterPlan(db, config, workspaceId, plan.id, approverId);
    const { plan: invoked } = await invokeDexterPlan(db, config, workspaceId, plan.id);

    expect(invoked.status).toBe("failed");
    const outcome = invoked.outcome as Record<string, unknown>;
    expect(outcome.error).toBe("unsupported_action_type: enroll_sequences");
    expect(outcome.at).toBeTruthy();
  });

  it("rejectDexterPlan sets status to rejected from proposed, and rejects an invalid transition", async () => {
    const { plan } = await proposeDexterPlan(db, config, { workspaceId, brief: "Plan to be rejected" });
    const rejected = await rejectDexterPlan(db, config, workspaceId, plan.id);
    expect(rejected.status).toBe("rejected");

    await expect(rejectDexterPlan(db, config, workspaceId, plan.id)).rejects.toMatchObject({ statusCode: 422 });
  });

  it("R5: records who approved the plan, and a second approval is refused", async () => {
    const { plan } = await proposeDexterPlan(db, config, { workspaceId, brief: "Approver recorded" });
    const approved = await approveDexterPlan(db, config, workspaceId, plan.id, approverId);
    expect(approved.approvedBy).toBe(approverId);
    await expect(approveDexterPlan(db, config, workspaceId, plan.id, approverId)).rejects.toMatchObject({ statusCode: 422 });
  });

  it("R5: under approve mode, a plan with no recorded approver cannot be invoked", async () => {
    const { plan } = await proposeDexterPlan(db, config, { workspaceId, brief: "No approver" });
    await db.update(dexterPlans).set({ status: "approved", approvedAt: new Date() }).where(eq(dexterPlans.id, plan.id));
    await expect(invokeDexterPlan(db, config, workspaceId, plan.id)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("R5: a plan can only be invoked once", async () => {
    const { plan } = await proposeDexterPlan(db, config, { workspaceId, brief: "Invoke once" });
    await approveDexterPlan(db, config, workspaceId, plan.id, approverId);
    const results = await Promise.allSettled([
      invokeDexterPlan(db, config, workspaceId, plan.id),
      invokeDexterPlan(db, config, workspaceId, plan.id),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("F-09: a brief-only plan does not claim an action executed", async () => {
    const { plan } = await proposeDexterPlan(db, config, { workspaceId, brief: "Brief only, honest outcome" });
    await approveDexterPlan(db, config, workspaceId, plan.id, approverId);
    const { plan: invoked } = await invokeDexterPlan(db, config, workspaceId, plan.id);
    expect((invoked.outcome as Record<string, unknown>).actionExecuted).toBe(false);
  });
});
