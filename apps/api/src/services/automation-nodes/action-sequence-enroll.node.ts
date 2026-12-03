import { SequenceService } from "../sequence.service.js";
import { assertAllowed } from "../policy-gateway.service.js";
import type { NodeHandler } from "./types.js";

/** Config: { sequenceId: string; prospectId: string } */
export const sequenceEnrollActionNodeHandler: NodeHandler = async (ctx) => {
  const { sequenceId, prospectId } = ctx.node.config as { sequenceId: string; prospectId: string };

  if (ctx.isSimulation) {
    return { output: { simulated: true, sequenceId, prospectId } };
  }

  // R3 — an automation enrolling someone into outreach follows the workspace's sequence.enroll
  // policy. A refusal (403/409) pauses the run for approval; after approval the step runs again
  // with ctx.approval set.
  await assertAllowed(ctx.db, {
    workspaceId: ctx.workspaceId,
    actionKey: "sequence.enroll",
    entityType: "prospect",
    entityId: prospectId,
    priorApproval: Boolean(ctx.approval),
    actorUserId: ctx.approval?.approvedBy ?? undefined,
    detail: { automationRunId: ctx.runId, sequenceId },
  });

  const svc = new SequenceService(ctx.db);
  const result = await svc.enroll(sequenceId, ctx.workspaceId, { prospectIds: [prospectId] });
  return {
    output: {
      enrolled: result.enrolled,
      skipped: result.skipped,
      enrollmentId: result.newEnrollments[0]?.enrollmentId ?? null,
    },
  };
};
