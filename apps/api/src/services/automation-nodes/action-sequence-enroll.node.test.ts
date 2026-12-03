import { describe, expect, it, vi } from "vitest";
import { sequenceEnrollActionNodeHandler } from "./action-sequence-enroll.node.js";
import { SequenceService } from "../sequence.service.js";
import { HttpError } from "../../utils/http.js";

const assertAllowed = vi.hoisted(() => vi.fn());
vi.mock("../policy-gateway.service.js", () => ({ assertAllowed: (...a: unknown[]) => assertAllowed(...a) }));

describe("sequenceEnrollActionNodeHandler", () => {
  it("enrolls the configured prospect into the configured sequence", async () => {
    assertAllowed.mockReset().mockResolvedValue({ outcome: "allowed" });
    vi.spyOn(SequenceService.prototype, "enroll").mockResolvedValue({
      enrolled: 1,
      skipped: 0,
      total: 1,
      newEnrollments: [{ enrollmentId: "enr-1", prospectId: "p-1", firstStepScheduledAt: null }],
    });

    const result = await sequenceEnrollActionNodeHandler({
      db: {} as any,
      config: {} as any,
      workspaceId: "ws-1",
      runId: "run-1",
      isSimulation: false,
      node: { id: "n1", type: "action_sequence_enroll", config: { sequenceId: "seq-1", prospectId: "p-1" } },
      priorOutputs: {},
    });

    expect(result.output.enrolled).toBe(1);
    expect(result.output.enrollmentId).toBe("enr-1");
  });

  it("does not call enroll in simulation mode", async () => {
    const spy = vi.spyOn(SequenceService.prototype, "enroll").mockClear();
    const result = await sequenceEnrollActionNodeHandler({
      db: {} as any,
      config: {} as any,
      workspaceId: "ws-1",
      runId: "run-1",
      isSimulation: true,
      node: { id: "n1", type: "action_sequence_enroll", config: { sequenceId: "seq-1", prospectId: "p-1" } },
      priorOutputs: {},
    });
    expect(spy).not.toHaveBeenCalled();
    expect(result.output.simulated).toBe(true);
  });

  it("R3: pauses for approval instead of enrolling when sequence.enroll is not auto", async () => {
    const spy = vi.spyOn(SequenceService.prototype, "enroll").mockClear();
    assertAllowed.mockReset().mockRejectedValue(new HttpError("needs approval", 409));
    await expect(
      sequenceEnrollActionNodeHandler({
        db: {} as any,
        config: {} as any,
        workspaceId: "ws-1",
        runId: "run-1",
        isSimulation: false,
        node: { id: "n1", type: "action_sequence_enroll", config: { sequenceId: "seq-1", prospectId: "p-1" } },
        priorOutputs: {},
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(spy).not.toHaveBeenCalled();
    expect(assertAllowed).toHaveBeenCalledWith({}, expect.objectContaining({ actionKey: "sequence.enroll", priorApproval: false }));
  });

  it("R3: after an admin approves the paused step, it runs with that approval", async () => {
    vi.spyOn(SequenceService.prototype, "enroll").mockResolvedValue({ enrolled: 1, skipped: 0, total: 1, newEnrollments: [] });
    assertAllowed.mockReset().mockResolvedValue({ outcome: "allowed" });
    await sequenceEnrollActionNodeHandler({
      db: {} as any,
      config: {} as any,
      workspaceId: "ws-1",
      runId: "run-1",
      isSimulation: false,
      node: { id: "n1", type: "action_sequence_enroll", config: { sequenceId: "seq-1", prospectId: "p-1" } },
      priorOutputs: {},
      approval: { approvedBy: "admin-1", reason: null, at: "2026-12-01T00:00:00Z" },
    });
    expect(assertAllowed).toHaveBeenCalledWith({}, expect.objectContaining({ priorApproval: true, actorUserId: "admin-1" }));
  });
});
