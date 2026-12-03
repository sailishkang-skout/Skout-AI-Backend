import type { Db } from "@skout/db";
import type { Env } from "../config/env.js";
import { ACTIVATION_RULE_RUN_ACTION, approveHeldRuleRun, reverseRuleRun } from "./activation-rules.service.js";
import { createReplyTask, REPLY_TASK_ACTION, type ReplyTaskPayload } from "./conversation-pipeline.service.js";
import type { ApprovalRow } from "./approval-requests.service.js";
import { applyThresholdProposal, LEARNING_RAISE_THRESHOLD_ACTION } from "./learning-proposals.service.js";

/**
 * Phase C/D — what runs when a person approves an approval request, by action key. The approvals
 * route claims the request and re-checks policy first; an executor only does the work and reports.
 * Copilot actions (`copilot.*`) are run by the Copilot tool runner instead.
 */
export interface ApprovalExecutor {
  /** Only owners and admins may approve. */
  adminOnly?: boolean;
  execute: (ctx: { db: Db; config: Env; workspaceId: string; userId: string; approval: ApprovalRow }) => Promise<{ ok: boolean; result: unknown }>;
  /** Undo bookkeeping elsewhere when the request is rejected (optional). */
  onReject?: (ctx: { db: Db; config: Env; workspaceId: string; approval: ApprovalRow }) => Promise<void>;
}

export const APPROVAL_EXECUTORS: Record<string, ApprovalExecutor> = {
  [ACTIVATION_RULE_RUN_ACTION]: {
    adminOnly: true,
    execute: async ({ db, config, workspaceId, userId, approval }) => {
      const runId = String((approval.payload as { runId?: unknown }).runId ?? "");
      const out = await approveHeldRuleRun(db, config, workspaceId, runId, userId);
      return { ok: out.status === "approved", result: out };
    },
    onReject: async ({ db, config, workspaceId, approval }) => {
      const runId = String((approval.payload as { runId?: unknown }).runId ?? "");
      await reverseRuleRun(db, config, workspaceId, runId).catch(() => undefined);
    },
  },
  [LEARNING_RAISE_THRESHOLD_ACTION]: {
    // Changing what runs unattended is an admin decision (Phase E / N8: proposals, never self-applied).
    adminOnly: true,
    execute: async ({ db, workspaceId, approval }) =>
      applyThresholdProposal(db, workspaceId, approval.payload as { ruleId: string; from: number; to: number }),
  },
  [REPLY_TASK_ACTION]: {
    execute: async ({ db, workspaceId, approval }) => {
      const task = await createReplyTask(db, workspaceId, approval.payload as ReplyTaskPayload);
      return { ok: true, result: { taskId: task.id } };
    },
  },
};
