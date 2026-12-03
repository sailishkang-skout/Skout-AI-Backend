/**
 * R2 / R3 security tests (docs/SKOUTAI_AI_NATIVE_GTM_REVIEW.md F-03, F-04): Copilot mutating
 * tools run only after a person confirms a server-issued preview, or when an admin set the
 * action's Policy Gateway mode to "auto". The model can never confirm its own action.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@skout/db";
import type { Env } from "../config/env.js";
import { createWorkspaceToolRunner } from "./ai-workspace-tools.service.js";
import {
  clearToolPreviewsForTest,
  consumeToolPreview,
  hashToolPayload,
  issueToolPreview,
  TOOL_PREVIEW_TTL_MS,
} from "./tool-preview-store.js";

const classifyMock = vi.fn();
vi.mock("./policy-gateway.service.js", async () => {
  const actual = await vi.importActual<typeof import("./policy-gateway.service.js")>("./policy-gateway.service.js");
  return { ...actual, classifyAndRecord: (...a: unknown[]) => classifyMock(...a) };
});

const createGeneratedSequence = vi.fn().mockResolvedValue({ id: "seq-new", name: "S" });
vi.mock("./sequence.service.js", async () => {
  const actual = await vi.importActual<typeof import("./sequence.service.js")>("./sequence.service.js");
  return { ...actual, buildSequenceService: vi.fn(() => ({ createGeneratedSequence })) };
});

const CONFIG = {} as Env;
const DB = {} as Db;
const TWO_STEPS = {
  name: "Seq",
  steps: [
    { stepType: "email", delayDays: 0 },
    { stepType: "email", delayDays: 2 },
  ],
};

function policy(outcome: "allowed" | "denied" | "proposed" | "staged", extra: Record<string, unknown> = {}) {
  return { actionKey: "dexter.chat_write", mode: outcome === "allowed" ? "auto" : "ask", outcome, decisionId: "dec-1", ...extra };
}

beforeEach(() => {
  clearToolPreviewsForTest();
  classifyMock.mockReset();
  classifyMock.mockResolvedValue(policy("proposed"));
  createGeneratedSequence.mockClear();
});

describe("Copilot governance — model cannot self-confirm", () => {
  it("a model call with confirmed: true and no prior preview produces a preview, not a side effect", async () => {
    const runner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1");
    const out = JSON.parse(await runner.run("create_outbound_sequence", { ...TWO_STEPS, confirmed: true }));
    expect(out.requiresConfirmation).toBe(true);
    expect(createGeneratedSequence).not.toHaveBeenCalled();
  });

  it("a second model call with confirmed: true after a preview still does not execute", async () => {
    const runner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1");
    await runner.run("create_outbound_sequence", TWO_STEPS);
    const out = JSON.parse(await runner.run("create_outbound_sequence", { confirmed: true }));
    // A bare confirm carries no sequence: it is a validation error or a new preview, never a run.
    expect(out.success).toBeUndefined();
    expect(createGeneratedSequence).not.toHaveBeenCalled();
  });
});

describe("Copilot governance — confirming a preview", () => {
  it("runs the stored arguments exactly once for the user who asked", async () => {
    const runner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1");
    await runner.run("create_outbound_sequence", TWO_STEPS);
    const previewId = runner.getPendingToolPreview()!.previewId!;

    const confirmRunner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1");
    const first = await confirmRunner.confirmPreview(previewId);
    expect(first.ok).toBe(true);
    expect(createGeneratedSequence).toHaveBeenCalledTimes(1);
    expect(createGeneratedSequence.mock.calls[0]![1]).toMatchObject({ name: "Seq" });
    expect(classifyMock).toHaveBeenLastCalledWith(
      DB,
      expect.objectContaining({ priorApproval: true, actorUserId: "user-1", actionKey: "dexter.chat_write" })
    );

    const replay = await confirmRunner.confirmPreview(previewId);
    expect(replay).toEqual({ ok: false, status: 404, error: "preview_not_found" });
    expect(createGeneratedSequence).toHaveBeenCalledTimes(1);
  });

  it("another member of the same workspace cannot confirm it", async () => {
    const runner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1");
    await runner.run("create_outbound_sequence", TWO_STEPS);
    const previewId = runner.getPendingToolPreview()!.previewId!;

    const other = createWorkspaceToolRunner(DB, CONFIG, "ws-a", true, "skout", "user-2");
    expect(await other.confirmPreview(previewId)).toEqual({ ok: false, status: 404, error: "preview_not_yours" });
    expect(createGeneratedSequence).not.toHaveBeenCalled();

    // The owner can still confirm it afterwards.
    expect((await runner.confirmPreview(previewId)).ok).toBe(true);
  });

  it("a different workspace cannot confirm it", async () => {
    const runner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1");
    await runner.run("create_outbound_sequence", TWO_STEPS);
    const previewId = runner.getPendingToolPreview()!.previewId!;

    const foreign = createWorkspaceToolRunner(DB, CONFIG, "ws-b", false, "skout", "user-1");
    expect(await foreign.confirmPreview(previewId)).toEqual({ ok: false, status: 404, error: "preview_not_found" });
    expect(createGeneratedSequence).not.toHaveBeenCalled();
  });

  it("a role the policy does not allow is refused at confirm time", async () => {
    const runner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1");
    await runner.run("create_outbound_sequence", TWO_STEPS);
    const previewId = runner.getPendingToolPreview()!.previewId!;
    classifyMock.mockResolvedValue(policy("denied", { deniedBy: "role" }));
    expect(await runner.confirmPreview(previewId)).toEqual({ ok: false, status: 403, error: "not_allowed_for_your_role" });
    expect(createGeneratedSequence).not.toHaveBeenCalled();
  });

  it("fails closed when the policy check itself errors", async () => {
    const runner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1");
    await runner.run("create_outbound_sequence", TWO_STEPS);
    const previewId = runner.getPendingToolPreview()!.previewId!;
    classifyMock.mockRejectedValue(new Error("db down"));
    expect(await runner.confirmPreview(previewId)).toEqual({ ok: false, status: 503, error: "policy_unavailable" });
    expect(createGeneratedSequence).not.toHaveBeenCalled();
  });
});

describe("Copilot governance — Auto mode follows the Policy Gateway", () => {
  it("Auto requested but policy mode is ask: previews, does not execute", async () => {
    classifyMock.mockResolvedValue(policy("proposed"));
    const runner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1", true);
    const out = JSON.parse(await runner.run("create_outbound_sequence", TWO_STEPS));
    expect(out.requiresConfirmation).toBe(true);
    expect(createGeneratedSequence).not.toHaveBeenCalled();
  });

  it("Auto requested and an admin set the action to auto: executes", async () => {
    classifyMock.mockResolvedValue(policy("allowed"));
    const runner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1", true);
    const out = JSON.parse(await runner.run("create_outbound_sequence", TWO_STEPS));
    expect(out.requiresConfirmation).toBeUndefined();
    expect(createGeneratedSequence).toHaveBeenCalledTimes(1);
  });

  it("Ask mode never executes even when policy is auto", async () => {
    classifyMock.mockResolvedValue(policy("allowed"));
    const runner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1", false);
    const out = JSON.parse(await runner.run("create_outbound_sequence", TWO_STEPS));
    expect(out.requiresConfirmation).toBe(true);
    expect(createGeneratedSequence).not.toHaveBeenCalled();
  });

  it("a role-denied member gets an error and no preview to confirm", async () => {
    classifyMock.mockResolvedValue(policy("denied", { deniedBy: "role" }));
    const runner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1", true);
    const out = JSON.parse(await runner.run("create_outbound_sequence", TWO_STEPS));
    expect(out.error).toBe("not_allowed_for_your_role");
    expect(runner.getPendingToolPreview()).toBeNull();
    expect(createGeneratedSequence).not.toHaveBeenCalled();
  });

  it("maps Copilot tools onto the governed action keys", async () => {
    const runner = createWorkspaceToolRunner(DB, CONFIG, "ws-a", false, "skout", "user-1");
    await runner.run("create_outbound_sequence", TWO_STEPS);
    expect(classifyMock).toHaveBeenCalledWith(DB, expect.objectContaining({ actionKey: "dexter.chat_write" }));
  });
});

describe("tool-preview-store", () => {
  it("expires previews after the TTL", () => {
    const p = issueToolPreview({ workspaceId: "w", userId: "u", toolName: "enroll_list", args: { listId: "l" }, now: 0 });
    expect(consumeToolPreview({ previewId: p.previewId, workspaceId: "w", userId: "u", now: TOOL_PREVIEW_TTL_MS + 1 })).toEqual({
      ok: false,
      error: "preview_expired",
    });
  });

  it("never stores a model-supplied confirmed flag", () => {
    const p = issueToolPreview({ workspaceId: "w", userId: "u", toolName: "enroll_list", args: { listId: "l", confirmed: true } });
    expect(p.args).toEqual({ listId: "l" });
  });

  it("hashes payloads independently of key order", () => {
    expect(hashToolPayload("t", { a: 1, b: { c: 2, d: 3 } })).toBe(hashToolPayload("t", { b: { d: 3, c: 2 }, a: 1 }));
    expect(hashToolPayload("t", { a: 1 })).not.toBe(hashToolPayload("t", { a: 2 }));
  });
});
