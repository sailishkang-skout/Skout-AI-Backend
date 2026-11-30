import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "@skout/db";
import { getMemberPermissions } from "@skout/auth";
import {
  copsErrorBody,
  copsErrorStatus,
  resolveCorrelationId,
} from "@skout/shared";
import { requireAnyCopsPermission } from "../services/cops-platform.service.js";
import { opsAccessState } from "../services/ops-access.service.js";
import { sendMail } from "../services/mail.service.js";
import { HttpError } from "../utils/http.js";
import {
  decideAsOps,
  listAddonRequests,
} from "../services/public-api-addon.service.js";
import { notifyRequesterOfAddonDecision } from "../services/public-api-addon-notify.service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const listQuery = z.object({
  status: z
    .enum([
      "pending_workspace_admin",
      "pending_ops",
      "approved",
      "rejected",
      "cancelled",
      "all",
    ])
    .default("pending_ops"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const approveBody = z
  .object({ note: z.string().max(1000).optional() })
  .strict();
const rejectBody = z.object({ note: z.string().max(1000) }).strict();

const CODE_BY_STATUS: Record<number, string> = {
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "BUSINESS_STATE_CONFLICT",
  422: "VALIDATION_FAILED",
};

type IdBody = { Params: { id: string }; Body: unknown };

/**
 * API add-on approval, CustomerOps side: the final step after a workspace Admin approved. Approving
 * enables the add-on for that workspace. Same `access:manage` permission as early-access approvals.
 * - GET  /api/v1/cops/api-addon-requests?status=pending_ops
 * - POST /api/v1/cops/api-addon-requests/:id/approve  { note? }
 * - POST /api/v1/cops/api-addon-requests/:id/reject   { note }  (reason required)
 */
export async function copsApiAddonRoutes(
  app: FastifyInstance,
  opts: { db: Db },
) {
  const { db } = opts;
  const permissionGate = requireAnyCopsPermission(
    ["access:manage"],
    (ws, user) => getMemberPermissions(db, ws, user),
  );
  // The final approval must come from Skout staff, never from the customer workspace itself, so this
  // checks ops:access in the Skout workspace even where the shared guard only logs (shadow mode).
  const staffOnly = async (request: FastifyRequest, reply: FastifyReply) => {
    const state =
      request.workspaceId && request.userId
        ? await opsAccessState(
            db,
            app.config,
            request.workspaceId,
            request.userId,
          )
        : null;
    if (state?.internalWorkspace && state.hasPermission) return;
    const requestId = resolveCorrelationId(request.headers["x-request-id"]);
    return reply
      .status(403)
      .send(
        copsErrorBody({
          code: "FORBIDDEN",
          message:
            "Only Skout staff with Ops access can decide API add-on requests.",
          requestId,
        }),
      );
  };
  const gate = [staffOnly, permissionGate];
  const appUrl = () => app.config.INVITE_BASE_URL ?? app.config.FRONTEND_URL;

  async function handle<T>(
    reply: { status: (n: number) => { send: (b: unknown) => unknown } },
    requestId: string,
    fn: () => Promise<T>,
  ) {
    try {
      return { data: await fn() };
    } catch (err) {
      if (err instanceof HttpError) {
        const code = CODE_BY_STATUS[err.statusCode] ?? "VALIDATION_FAILED";
        const message =
          (err.details as { message?: string } | undefined)?.message ??
          err.message;
        return reply
          .status(copsErrorStatus(code))
          .send(copsErrorBody({ code, message, requestId }));
      }
      throw err;
    }
  }

  app.get(
    "/cops/api-addon-requests",
    { preHandler: gate },
    async (request, reply) => {
      const requestId = resolveCorrelationId(request.headers["x-request-id"]);
      const parsed = listQuery.safeParse(request.query ?? {});
      if (!parsed.success) {
        return reply
          .status(422)
          .send(
            copsErrorBody({
              code: "VALIDATION_FAILED",
              message: parsed.error.issues[0]?.message ?? "Invalid query",
              requestId,
            }),
          );
      }
      return { data: await listAddonRequests(db, parsed.data) };
    },
  );

  for (const action of ["approve", "reject"] as const) {
    app.post<IdBody>(
      `/cops/api-addon-requests/:id/${action}`,
      { preHandler: gate },
      async (request, reply) => {
        const requestId = resolveCorrelationId(request.headers["x-request-id"]);
        if (!UUID.test(request.params.id)) {
          return reply
            .status(404)
            .send(
              copsErrorBody({
                code: "NOT_FOUND",
                message: "Request not found.",
                requestId,
              }),
            );
        }
        const parsed = (
          action === "approve" ? approveBody : rejectBody
        ).safeParse(request.body ?? {});
        if (!parsed.success) {
          const message =
            action === "reject"
              ? "Give a reason for rejecting the request."
              : (parsed.error.issues[0]?.message ?? "Invalid request");
          return reply
            .status(422)
            .send(
              copsErrorBody({ code: "VALIDATION_FAILED", message, requestId }),
            );
        }
        return handle(reply, requestId, async () => {
          const decided = await decideAsOps(db, {
            requestId: request.params.id,
            actorId: request.userId!,
            approve: action === "approve",
            note: parsed.data.note,
          });
          await notifyRequesterOfAddonDecision(
            db,
            (m) => sendMail(app.config, m),
            decided,
            appUrl(),
          );
          return decided;
        });
      },
    );
  }
}
