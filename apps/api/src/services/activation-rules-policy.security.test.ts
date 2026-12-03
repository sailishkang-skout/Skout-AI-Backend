/**
 * R3 (AI-native review F-04): activation_rule.fire was a Policy Gateway key nothing enforced, so
 * rules enrolled prospects into outreach whatever the workspace chose. These tests pin the gate.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../config/env.js";

const enrollMock = vi.fn().mockResolvedValue({ enrolled: 1 });
vi.mock("./sequence.service.js", () => ({ buildSequenceService: vi.fn(() => ({ enroll: enrollMock })) }));
vi.mock("./personalize.service.js", () => ({ personalizeProspect: vi.fn() }));
const getActionMode = vi.fn();
const classifyAndRecord = vi.fn();
vi.mock("./policy-gateway.service.js", () => ({
  getActionMode: (...a: unknown[]) => getActionMode(...a),
  classifyAndRecord: (...a: unknown[]) => classifyAndRecord(...a),
}));
const createApprovalRequest = vi.fn().mockResolvedValue({ id: "apr-1" });
const settleApprovalByPayload = vi.fn().mockResolvedValue(undefined);
vi.mock("./approval-requests.service.js", () => ({
  createApprovalRequest: (...a: unknown[]) => createApprovalRequest(...a),
  settleApprovalByPayload: (...a: unknown[]) => settleApprovalByPayload(...a),
}));

const { executeActivationRules, ruleFiringDecision, approveHeldRuleRun } = await import("./activation-rules.service.js");

const RULE = {
  id: "rule-1",
  workspaceId: "ws-1",
  name: "Score -> outbound",
  scoreThreshold: 0,
  signalType: null,
  minSignalStrength: null,
  targetAction: "enroll_sequence",
  targetId: "seq-1",
  enabled: true,
  createdBy: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  deletedAt: null,
};

/** db where the first select lists rules, later selects find no pending hold; inserts are captured. */
function makeDb(opts: { pendingHold?: boolean } = {}) {
  const inserted: unknown[] = [];
  let selectCall = 0;
  const db = {
    select: vi.fn(() => {
      selectCall++;
      const isRules = selectCall === 1;
      const c: Record<string, unknown> = {};
      c.from = vi.fn().mockReturnValue(c);
      c.where = isRules ? vi.fn().mockResolvedValue([RULE]) : vi.fn().mockReturnValue(c);
      c.limit = vi.fn().mockResolvedValue(opts.pendingHold ? [{ id: "run-0" }] : []);
      return c;
    }),
    insert: vi.fn(() => ({
      values: vi.fn((v: unknown) => {
        inserted.push(v);
        return Object.assign(Promise.resolve(), { returning: async () => [{ id: "run-new" }] });
      }),
    })),
  };
  return { db, inserted };
}

beforeEach(() => {
  enrollMock.mockClear();
  getActionMode.mockReset();
  classifyAndRecord.mockReset().mockResolvedValue({ outcome: "allowed", mode: "auto", decisionId: "d-1" });
  createApprovalRequest.mockClear();
  settleApprovalByPayload.mockClear();
});

describe("ruleFiringDecision", () => {
  it.each([
    ["auto", "enroll_sequence", "execute"],
    ["auto", "add_to_list", "execute"],
    ["draft", "enroll_sequence", "hold"],
    ["draft", "add_to_list", "execute"],
    ["draft", "activate", "execute"],
    ["ask", "add_to_list", "hold"],
    ["approve", "activate", "hold"],
    ["approve", "enroll_sequence", "hold"],
  ] as const)("mode %s + %s -> %s", (mode, action, expected) => {
    expect(ruleFiringDecision(mode, action)).toBe(expected);
  });
});

describe("executeActivationRules under the Policy Gateway", () => {
  it("default draft mode holds an enrollment instead of enrolling", async () => {
    getActionMode.mockResolvedValue("draft");
    const { db, inserted } = makeDb();
    const out = await executeActivationRules(db as never, {} as Env, "ws-1", "p-1", 90);
    expect(enrollMock).not.toHaveBeenCalled();
    expect(out).toMatchObject({ matched: 1, executed: 0, held: 1 });
    expect(inserted).toEqual([expect.objectContaining({ workspaceId: "ws-1", actionTaken: "proposed:enroll_sequence" })]);
    // Phase C: the held firing also waits in the approvals inbox.
    expect(createApprovalRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ actionKey: "activation_rule.run", kind: "enroll", payload: expect.objectContaining({ runId: "run-new" }) })
    );
  });

  it("Phase C: an unattended firing held by the kill switch or daily cap is held, not run", async () => {
    getActionMode.mockResolvedValue("auto");
    classifyAndRecord.mockResolvedValue({ outcome: "denied", mode: "auto", decisionId: "d-1", heldBy: "kill_switch" });
    const { db } = makeDb();
    const out = await executeActivationRules(db as never, {} as Env, "ws-1", "p-1", 90);
    expect(enrollMock).not.toHaveBeenCalled();
    expect(out).toMatchObject({ executed: 0, held: 1 });
  });

  it("Phase C: autonomy Level 0 (off) neither runs nor holds", async () => {
    getActionMode.mockResolvedValue("off");
    const { db, inserted } = makeDb();
    const out = await executeActivationRules(db as never, {} as Env, "ws-1", "p-1", 90);
    expect(out).toMatchObject({ executed: 0, held: 0 });
    expect(inserted).toEqual([]);
  });

  it("does not record a second hold while one is pending for the same rule and prospect", async () => {
    getActionMode.mockResolvedValue("approve");
    const { db, inserted } = makeDb({ pendingHold: true });
    const out = await executeActivationRules(db as never, {} as Env, "ws-1", "p-1", 90);
    expect(out.held).toBe(0);
    expect(inserted).toEqual([]);
    expect(enrollMock).not.toHaveBeenCalled();
  });

  it("auto mode enrolls", async () => {
    getActionMode.mockResolvedValue("auto");
    const { db } = makeDb();
    const out = await executeActivationRules(db as never, {} as Env, "ws-1", "p-1", 90);
    expect(enrollMock).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ executed: 1, held: 0 });
  });
});

describe("approveHeldRuleRun", () => {
  function approveDb(run: Record<string, unknown> | null, claimed: boolean) {
    const updates: unknown[] = [];
    let selectCall = 0;
    return {
      updates,
      db: {
        select: vi.fn(() => {
          selectCall++;
          const c: Record<string, unknown> = {};
          c.from = vi.fn().mockReturnValue(c);
          if (selectCall === 1) {
            c.where = vi.fn().mockReturnValue(c);
            c.limit = vi.fn().mockResolvedValue(run ? [run] : []);
          } else {
            c.where = vi.fn().mockResolvedValue([RULE]);
          }
          return c;
        }),
        update: vi.fn(() => ({
          set: vi.fn((v: unknown) => {
            updates.push(v);
            const r = { returning: vi.fn().mockResolvedValue(claimed ? [{ id: "run-1" }] : []) };
            return { where: vi.fn(() => Object.assign(Promise.resolve(), r)) };
          }),
        })),
      },
    };
  }

  it("runs a held enrollment once and records it as a normal run", async () => {
    const { db, updates } = approveDb({ id: "run-1", ruleId: "rule-1", prospectId: "p-1", actionTaken: "proposed:enroll_sequence", reversedAt: null }, true);
    await expect(approveHeldRuleRun(db as never, {} as Env, "ws-1", "run-1")).resolves.toEqual({ status: "approved" });
    expect(enrollMock).toHaveBeenCalledTimes(1);
    expect(updates).toContainEqual({ actionTaken: "enroll_sequence" });
    expect(settleApprovalByPayload).toHaveBeenCalledWith(expect.anything(), "ws-1", "activation_rule.run", { runId: "run-1" }, expect.objectContaining({ status: "executed" }));
  });

  it("refuses a run that already ran or was dismissed", async () => {
    const { db } = approveDb({ id: "run-1", ruleId: "rule-1", prospectId: "p-1", actionTaken: "enroll_sequence", reversedAt: null }, true);
    await expect(approveHeldRuleRun(db as never, {} as Env, "ws-1", "run-1")).resolves.toEqual({ status: "not_pending" });
    expect(enrollMock).not.toHaveBeenCalled();
  });

  it("a concurrent second approval loses the claim and runs nothing", async () => {
    const { db } = approveDb({ id: "run-1", ruleId: "rule-1", prospectId: "p-1", actionTaken: "proposed:enroll_sequence", reversedAt: null }, false);
    await expect(approveHeldRuleRun(db as never, {} as Env, "ws-1", "run-1")).resolves.toEqual({ status: "not_pending" });
    expect(enrollMock).not.toHaveBeenCalled();
  });
});
