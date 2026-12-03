import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { and, count, desc, eq } from "drizzle-orm";
import { schema, scopedById, scopedTo } from "@skout/db";
import { enforcePermission } from "@skout/auth";
import { createLogger } from "@skout/observability";
import { errorResponse, HttpError } from "../utils/http.js";
import {
  claimApproval,
  completeApproval,
  listPendingApprovals,
  rejectApproval,
  type ApprovalRow,
} from "../services/approval-requests.service.js";
import { createWorkspaceToolRunner } from "../services/ai-workspace-tools.service.js";
import { ACTIVATION_RULE_RUN_ACTION, approveHeldRuleRun, reverseRuleRun } from "../services/activation-rules.service.js";
import { classifyAndRecord } from "../services/policy-gateway.service.js";

const log = createLogger("approvals.routes");
const { aiDrafts, approvalRequests, automationRuns, automations, dexterPlans, inboxThreads } = schema;

const decideBody = z.object({ reason: z.string().trim().max(1000).optional() });

function toDto(row: ApprovalRow) {
  return {
    id: row.id,
    kind: row.kind,
    actionKey: row.actionKey,
    policyKey: row.policyKey,
    requestedBy: { type: row.requestedByType, id: row.requestedById },
    reservedForMe: Boolean(row.decidableByUserId),
    preview: row.preview,
    rationale: row.rationale,
    requiredPermission: row.requiredPermission,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Phase C / R11 (review §9.2) — one approvals inbox.
 *
 * Requests in `approval_requests` (Copilot actions, held rule firings) are decided here: approving
 * re-checks the payload hash, expiry, who may decide, the approver's permission and the policy,
 * then runs the action. The older queues are listed as typed views with links to where they are
 * decided today, so nothing waiting for a person is missing from the inbox.
 */
export async function approvalRoutes(app: FastifyInstance) {
  app.get("/approval-inbox", async (request, reply) => {
    if (!request.workspaceId || !request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(503).send(errorResponse("Database unavailable", 503));
    const db = app.db;
    const ws = request.workspaceId;

    const [requests, draftCount, pausedRuns, proposedPlans, reviewCount] = await Promise.all([
      listPendingApprovals(db, ws, request.userId),
      db.select({ n: count() }).from(aiDrafts).where(scopedTo(aiDrafts, ws, eq(aiDrafts.status, "pending_review"))),
      db
        .select({ id: automationRuns.id, automationId: automationRuns.automationId, name: automations.name, createdAt: automationRuns.createdAt })
        .from(automationRuns)
        .innerJoin(automations, eq(automations.id, automationRuns.automationId))
        .where(and(eq(automationRuns.workspaceId, ws), eq(automationRuns.status, "awaiting_approval")))
        .orderBy(desc(automationRuns.createdAt))
        .limit(50),
      db
        .select({ id: dexterPlans.id, brief: dexterPlans.brief, createdAt: dexterPlans.createdAt })
        .from(dexterPlans)
        .where(scopedTo(dexterPlans, ws, eq(dexterPlans.status, "proposed")))
        .orderBy(desc(dexterPlans.createdAt))
        .limit(50),
      db.select({ n: count() }).from(inboxThreads).where(scopedTo(inboxThreads, ws, eq(inboxThreads.needsReview, true))),
    ]);

    const views = [
      { kind: "ai_draft", label: "AI drafts to review", count: Number(draftCount[0]?.n ?? 0), href: "/ai/review" },
      {
        kind: "workflow_step",
        label: "Automation steps waiting for approval",
        count: pausedRuns.length,
        href: "/automations",
        items: pausedRuns.map((r) => ({ id: r.id, title: r.name, createdAt: r.createdAt.toISOString(), href: `/automations/${r.automationId}` })),
      },
      {
        kind: "plan",
        label: "Dexter plans to approve",
        count: proposedPlans.length,
        href: "/dexter",
        items: proposedPlans.map((p) => ({ id: p.id, title: p.brief.slice(0, 140), createdAt: p.createdAt.toISOString(), href: "/dexter" })),
      },
      { kind: "reply_branch", label: "Replies needing a manual tag", count: Number(reviewCount[0]?.n ?? 0), href: "/inbox/manual-review" },
    ];

    return reply.send({
      data: {
        requests: requests.map(toDto),
        views,
        total: requests.length + views.reduce((sum, v) => sum + v.count, 0),
      },
    });
  });

  app.post("/approval-requests/:id/approve", async (request, reply) => {
    if (!request.workspaceId || !request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(503).send(errorResponse("Database unavailable", 503));
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { reason } = decideBody.parse(request.body ?? {});
    const db = app.db;
    const ws = request.workspaceId;
    const userId = request.userId;

    const [row] = await db.select().from(approvalRequests).where(scopedById(approvalRequests, ws, id)).limit(1);
    if (!row) return reply.code(404).send(errorResponse("Approval not found", 404));

    // The approver needs the action's permission (shadow-logged until RBAC enforcement is on).
    if (row.requiredPermission) {
      try {
        await enforcePermission(db, ws, userId, row.requiredPermission, {
          enforce: app.config.RBAC_ENFORCEMENT_ENABLED,
          onShadowDeny: (info) => log.warn("rbac shadow deny", { ...info, approvalId: id }),
        });
      } catch (err) {
        if (err instanceof HttpError) return reply.code(err.statusCode).send(errorResponse(err.message, err.statusCode));
        throw err;
      }
    }

    // Copilot actions: the runner claims the request, re-checks policy, runs it, records the outcome.
    if (row.actionKey.startsWith("copilot.")) {
      const isAdmin = request.role === "owner" || request.role === "admin";
      const runner = createWorkspaceToolRunner(db, app.config, ws, isAdmin, "skout", userId);
      const done = await runner.confirmPreview(id);
      if (!done.ok) return reply.code(done.status).send(errorResponse(done.error, done.status));
      let result: unknown;
      try {
        result = JSON.parse(done.output);
      } catch {
        result = done.output;
      }
      return reply.send({ data: { status: "executed", result } });
    }

    if (row.actionKey === ACTIVATION_RULE_RUN_ACTION) {
      if (request.role !== "owner" && request.role !== "admin") {
        return reply.code(403).send(errorResponse("Requires role: owner or admin", 403));
      }
      const claimed = await claimApproval(db, { workspaceId: ws, approvalId: id, userId, reason });
      if (!claimed.ok) return reply.code(claimed.error === "expired" ? 410 : 409).send(errorResponse(claimed.error, 409));
      const policy = await classifyAndRecord(db, {
        workspaceId: ws,
        actionKey: row.policyKey,
        actorUserId: userId,
        priorApproval: true,
        detail: { approvalId: id, payloadHash: row.payloadHash },
      });
      if (policy.deniedBy) {
        await completeApproval(db, id, { status: "failed", result: { error: policy.deniedBy } });
        return reply.code(403).send(errorResponse(`Refused: ${policy.deniedBy}`, 403));
      }
      const runId = String((row.payload as { runId?: unknown }).runId ?? "");
      try {
        const out = await approveHeldRuleRun(db, app.config, ws, runId, userId);
        await completeApproval(db, id, { status: out.status === "approved" ? "executed" : "failed", result: out });
        return reply.send({ data: { status: out.status === "approved" ? "executed" : out.status } });
      } catch (err) {
        await completeApproval(db, id, { status: "failed", result: { error: err instanceof Error ? err.message : String(err) } });
        throw err;
      }
    }

    return reply.code(422).send(errorResponse(`No executor for ${row.actionKey}`, 422));
  });

  app.post("/approval-requests/:id/reject", async (request, reply) => {
    if (!request.workspaceId || !request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(503).send(errorResponse("Database unavailable", 503));
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { reason } = decideBody.parse(request.body ?? {});
    const [row] = await app.db.select().from(approvalRequests).where(scopedById(approvalRequests, request.workspaceId, id)).limit(1);
    if (!row) return reply.code(404).send(errorResponse("Approval not found", 404));
    if (row.actionKey === ACTIVATION_RULE_RUN_ACTION && request.role !== "owner" && request.role !== "admin") {
      return reply.code(403).send(errorResponse("Requires role: owner or admin", 403));
    }
    const out = await rejectApproval(app.db, { workspaceId: request.workspaceId, approvalId: id, userId: request.userId, reason });
    if (!out.ok) return reply.code(out.error === "not_found" ? 404 : 409).send(errorResponse(out.error, 409));
    if (row.actionKey === ACTIVATION_RULE_RUN_ACTION) {
      const runId = String((row.payload as { runId?: unknown }).runId ?? "");
      await reverseRuleRun(app.db, app.config, request.workspaceId, runId).catch(() => undefined);
    }
    return reply.send({ data: { status: "rejected" } });
  });
}
