/**
 * Phase C / R11 — Copilot previews are approval requests in Postgres: one-shot, owner-only,
 * payload-hash bound, expiring. Runs against a real migrated database.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { createWorkspaceToolRunner } from "./ai-workspace-tools.service.js";
import { claimApproval, createApprovalRequest, listPendingApprovals, rejectApproval } from "./approval-requests.service.js";

const config = loadEnv();
const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");
const { approvalRequests, sequences, users, workspaces } = schema;

const TWO_STEPS = {
  name: "Approval test sequence",
  steps: [
    { stepType: "email", delayDays: 0, subject: "Hi", bodyTemplate: "<p>Hi</p>" },
    { stepType: "email", delayDays: 2, subject: "Again", bodyTemplate: "<p>Again</p>" },
  ],
};

describe("approval requests (Phase C)", () => {
  let ws: string;
  let alice: string;
  let bob: string;

  beforeAll(async () => {
    const [w] = await db.insert(workspaces).values({ name: `Approvals ${Date.now()}`, slug: `approvals-${Date.now()}` }).returning();
    ws = w!.id;
    const [a] = await db.insert(users).values({ email: `alice-${Date.now()}@example.test` }).returning();
    const [b] = await db.insert(users).values({ email: `bob-${Date.now()}@example.test` }).returning();
    alice = a!.id;
    bob = b!.id;
  });

  afterAll(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, ws));
    await db.delete(users).where(eq(users.id, alice));
    await db.delete(users).where(eq(users.id, bob));
    await sql.end();
  });

  it("a Copilot preview is stored as a pending approval for the person who asked", async () => {
    const runner = createWorkspaceToolRunner(db, config, ws, false, "skout", alice);
    const out = JSON.parse(await runner.run("create_outbound_sequence", TWO_STEPS));
    expect(out.requiresConfirmation).toBe(true);
    const previewId = runner.getPendingToolPreview()!.previewId!;
    const [row] = await db.select().from(approvalRequests).where(eq(approvalRequests.id, previewId));
    expect(row).toMatchObject({
      workspaceId: ws,
      status: "pending",
      actionKey: "copilot.create_outbound_sequence",
      policyKey: "dexter.chat_write",
      decidableByUserId: alice,
      requestedByType: "agent",
    });
    expect((await listPendingApprovals(db, ws, alice)).map((r) => r.id)).toContain(previewId);
    expect((await listPendingApprovals(db, ws, bob)).map((r) => r.id)).not.toContain(previewId);
  });

  it("only the owner can confirm it, once, and it runs the stored arguments", async () => {
    const runner = createWorkspaceToolRunner(db, config, ws, false, "skout", alice);
    await runner.run("create_outbound_sequence", TWO_STEPS);
    const previewId = runner.getPendingToolPreview()!.previewId!;

    const asBob = createWorkspaceToolRunner(db, config, ws, true, "skout", bob);
    expect(await asBob.confirmPreview(previewId)).toMatchObject({ ok: false, error: "preview_not_yours" });

    const first = await createWorkspaceToolRunner(db, config, ws, false, "skout", alice).confirmPreview(previewId);
    expect(first.ok).toBe(true);
    const created = await db.select().from(sequences).where(eq(sequences.workspaceId, ws));
    expect(created.some((s) => s.name === "Approval test sequence")).toBe(true);
    const [row] = await db.select().from(approvalRequests).where(eq(approvalRequests.id, previewId));
    expect(row).toMatchObject({ status: "executed", decidedBy: alice });

    expect(await createWorkspaceToolRunner(db, config, ws, false, "skout", alice).confirmPreview(previewId)).toMatchObject({ ok: false });
  });

  it("refuses an expired approval and a payload changed after it was raised", async () => {
    const expired = await createApprovalRequest(db, {
      workspaceId: ws,
      kind: "content",
      actionKey: "copilot.create_outbound_sequence",
      policyKey: "dexter.chat_write",
      requestedBy: { type: "agent", id: "copilot:skout" },
      decidableByUserId: alice,
      payload: TWO_STEPS,
      preview: {},
      ttlMs: -1,
    });
    expect(await claimApproval(db, { workspaceId: ws, approvalId: expired.id, userId: alice })).toEqual({ ok: false, error: "expired" });

    const tampered = await createApprovalRequest(db, {
      workspaceId: ws,
      kind: "enroll",
      actionKey: "copilot.enroll_list",
      policyKey: "dexter.enroll_list",
      requestedBy: { type: "agent", id: "copilot:skout" },
      decidableByUserId: alice,
      payload: { listId: "list-a", sequenceId: "seq-a" },
      preview: {},
    });
    await db.update(approvalRequests).set({ payload: { listId: "list-EVIL", sequenceId: "seq-a" } }).where(eq(approvalRequests.id, tampered.id));
    expect(await claimApproval(db, { workspaceId: ws, approvalId: tampered.id, userId: alice })).toEqual({ ok: false, error: "payload_changed" });
  });

  it("is invisible to another workspace, and a rejected request cannot be approved", async () => {
    const req = await createApprovalRequest(db, {
      workspaceId: ws,
      kind: "enroll",
      actionKey: "activation_rule.run",
      policyKey: "activation_rule.fire",
      requestedBy: { type: "system", id: "activation_rule:r" },
      payload: { runId: "00000000-0000-0000-0000-000000000000" },
      preview: {},
    });
    const otherWs = "11111111-1111-4111-8111-111111111111";
    expect(await claimApproval(db, { workspaceId: otherWs, approvalId: req.id, userId: alice })).toEqual({ ok: false, error: "not_found" });
    expect(await rejectApproval(db, { workspaceId: ws, approvalId: req.id, userId: alice, reason: "no" })).toEqual({ ok: true });
    expect(await claimApproval(db, { workspaceId: ws, approvalId: req.id, userId: bob })).toEqual({ ok: false, error: "not_pending" });
  });
});
