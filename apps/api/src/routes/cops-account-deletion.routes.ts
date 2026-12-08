import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "@skout/db";
import { copsErrorBody, copsErrorStatus, resolveCorrelationId } from "@skout/shared";
import { copsIdempotencyStore, writeCopsAudit } from "../services/cops-platform.service.js";
import { withCopsIdempotentReply, type CopsCapturingReply } from "../services/cops-idempotent.js";
import { productAppUrl } from "../services/cops-onboarding.service.js";
import { buildDeletionApprovedEmail, buildDeletionRejectedEmail, sendMail, type MailOptions } from "../services/mail.service.js";
import {
  OPEN_REVIEW_STATUSES,
  approveDeletion,
  executeApprovedRequest,
  executeNow,
  listDeletionRequests,
  rejectDeletion,
} from "../services/account-deletion.service.js";
import { COPS_UUID, copsRun, publicApiOpsGate } from "./cops-public-api-gate.js";

const STATUSES = ["pending_review", "approved", "completed", "rejected", "cancelled", "needs_review"] as const;
const planEntry = z.discriminatedUnion("action", [
  z.object({ workspaceId: z.string().regex(COPS_UUID), action: z.literal("transfer"), newOwnerUserId: z.string().regex(COPS_UUID) }).strict(),
  z.object({ workspaceId: z.string().regex(COPS_UUID), action: z.literal("delete_workspace") }).strict(),
]);
const approveSchema = z
  .object({ plan: z.array(planEntry).max(200), note: z.string().trim().max(1000).optional(), timing: z.enum(["grace", "immediate"]) })
  .strict();
const rejectSchema = z.object({ note: z.string().trim().min(1, "note is required").max(1000) }).strict();
const listQuery = z.object({ status: z.enum(STATUSES).optional() });

type IdBody = { Params: { id: string }; Body: unknown };

/**
 * COPS review of account deletion requests: list, approve (pick a new owner per team workspace or approve
 * deleting a solo one, then 14-day grace or immediate), reject, execute now. Gated like the public API
 * routes: customer owners and admins also hold accounts:delete, so ops:access in the Skout workspace is
 * what keeps them out.
 */
export async function copsAccountDeletionRoutes(app: FastifyInstance, opts: { db: Db }) {
  const { db } = opts;
  const gate = publicApiOpsGate(app, db, ["accounts:delete"]);
  const idempotency = copsIdempotencyStore(db);
  const cancelUrl = `${productAppUrl(app.config.FRONTEND_URL ?? "http://localhost:3000")}/settings/account`;

  /** Best effort: a mail failure never fails the request. */
  async function notify(mail: MailOptions) {
    try {
      await sendMail(app.config, mail);
    } catch (err) {
      app.log.warn({ err }, "account deletion email failed");
    }
  }

  const ctxOf = (request: { workspaceId?: string; userId?: string; headers: Record<string, unknown> }) => ({
    operatorWorkspaceId: request.workspaceId!,
    actorId: request.userId!,
    requestId: resolveCorrelationId(request.headers["x-request-id"] as string | undefined),
  });

  function invalid(reply: CopsCapturingReply, requestId: string, error: z.ZodError | string) {
    const fields =
      typeof error === "string"
        ? [{ path: "id", code: "invalid", message: error }]
        : error.issues.map((i) => ({ path: i.path.join(".") || "body", code: i.code, message: i.message }));
    return reply
      .status(copsErrorStatus("VALIDATION_FAILED"))
      .send(copsErrorBody({ code: "VALIDATION_FAILED", message: fields[0]?.message ?? "Invalid request", requestId, details: { fields } }));
  }

  // Ids only: no names, emails or reasons in the audit trail.
  const audit = (ctx: ReturnType<typeof ctxOf>, id: string, action: string, after: Record<string, unknown>) =>
    writeCopsAudit(db, {
      tenantId: ctx.operatorWorkspaceId,
      actor: { type: "user", id: ctx.actorId },
      entityType: "account_deletion_request",
      entityId: id,
      action,
      after,
      correlationId: ctx.requestId,
      sourceChannel: "api",
    });

  app.get("/cops/account-deletions", { preHandler: gate }, async (request, reply) => {
    const parsed = listQuery.safeParse(request.query ?? {});
    if (!parsed.success) return invalid(reply as unknown as CopsCapturingReply, resolveCorrelationId(undefined), parsed.error);
    const statuses = parsed.data.status ? [parsed.data.status] : OPEN_REVIEW_STATUSES;
    return { data: await listDeletionRequests(db, statuses) };
  });

  app.post<IdBody>(
    "/cops/account-deletions/:id/approve",
    { preHandler: gate },
    withCopsIdempotentReply<IdBody>(idempotency, async (request, reply) => {
      const ctx = ctxOf(request);
      const id = request.params.id;
      if (!COPS_UUID.test(id)) return invalid(reply, ctx.requestId, "Invalid id");
      const parsed = approveSchema.safeParse(request.body ?? {});
      if (!parsed.success) return invalid(reply, ctx.requestId, parsed.error);
      const { plan, note, timing } = parsed.data;
      return copsRun(reply as never, ctx.requestId, async () => {
        const approved = await approveDeletion(db, id, { actorId: ctx.actorId, plan, note, timing, correlationId: ctx.requestId });
        await audit(ctx, id, "account_deletion.approved", {
          userId: approved.userId,
          workspaceIds: plan.map((p) => p.workspaceId),
          timing,
        });
        if (timing === "grace") {
          await notify(
            buildDeletionApprovedEmail({
              to: approved.requesterEmail,
              executeAfter: approved.executeAfter,
              cancelUrl,
              ownershipMoved: plan.some((p) => p.action === "transfer"),
            })
          );
          return { id, status: "approved" as const, executeAfter: approved.executeAfter.toISOString() };
        }
        const status = await executeApprovedRequest(db, id, { actorId: ctx.actorId }, { notify });
        // Approved but nothing deleted: record why the request is back in the queue.
        if (status === "needs_review") await audit(ctx, id, "account_deletion.needs_review", { userId: approved.userId });
        return { id, status, executeAfter: approved.executeAfter.toISOString() };
      });
    })
  );

  app.post<IdBody>(
    "/cops/account-deletions/:id/reject",
    { preHandler: gate },
    withCopsIdempotentReply<IdBody>(idempotency, async (request, reply) => {
      const ctx = ctxOf(request);
      const id = request.params.id;
      if (!COPS_UUID.test(id)) return invalid(reply, ctx.requestId, "Invalid id");
      const parsed = rejectSchema.safeParse(request.body ?? {});
      if (!parsed.success) return invalid(reply, ctx.requestId, parsed.error);
      return copsRun(reply as never, ctx.requestId, async () => {
        const rejected = await rejectDeletion(db, id, { actorId: ctx.actorId, note: parsed.data.note });
        await audit(ctx, id, "account_deletion.rejected", { userId: rejected.userId });
        await notify(buildDeletionRejectedEmail({ to: rejected.requesterEmail, note: parsed.data.note }));
        return { id, status: "rejected" as const };
      });
    })
  );

  app.post<IdBody>(
    "/cops/account-deletions/:id/execute-now",
    { preHandler: gate },
    withCopsIdempotentReply<IdBody>(idempotency, async (request, reply) => {
      const ctx = ctxOf(request);
      const id = request.params.id;
      if (!COPS_UUID.test(id)) return invalid(reply, ctx.requestId, "Invalid id");
      return copsRun(reply as never, ctx.requestId, async () => {
        const result = await executeNow(db, id, { actorId: ctx.actorId }, { notify });
        await audit(ctx, id, "account_deletion.executed_now", { userId: result.userId, status: result.status });
        return { id, status: result.status };
      });
    })
  );
}
