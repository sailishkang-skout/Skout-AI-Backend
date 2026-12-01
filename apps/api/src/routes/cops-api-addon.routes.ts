import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "@skout/db";
import { resolveCorrelationId } from "@skout/shared";
import { sendMail } from "../services/mail.service.js";
import {
  decideAsOps,
  listAddonRequests,
} from "../services/public-api-addon.service.js";
import { notifyRequesterOfAddonDecision } from "../services/public-api-addon-notify.service.js";
import {
  COPS_UUID,
  copsInvalid,
  copsRun,
  publicApiOpsGate,
} from "./cops-public-api-gate.js";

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

type IdBody = { Params: { id: string }; Body: unknown };

/**
 * API add-on approval, CustomerOps side: the final step after a workspace Admin approved. Approving
 * enables the add-on for that workspace. Skout staff only (see publicApiOpsGate), `access:manage`.
 * - GET  /api/v1/cops/api-addon-requests?status=pending_ops
 * - POST /api/v1/cops/api-addon-requests/:id/approve  { note? }
 * - POST /api/v1/cops/api-addon-requests/:id/reject   { note }  (reason required)
 */
export async function copsApiAddonRoutes(
  app: FastifyInstance,
  opts: { db: Db },
) {
  const { db } = opts;
  const gate = publicApiOpsGate(app, db);
  const appUrl = () => app.config.INVITE_BASE_URL ?? app.config.FRONTEND_URL;

  app.get(
    "/cops/api-addon-requests",
    { preHandler: gate },
    async (request, reply) => {
      const requestId = resolveCorrelationId(request.headers["x-request-id"]);
      const parsed = listQuery.safeParse(request.query ?? {});
      if (!parsed.success)
        return copsInvalid(
          reply,
          requestId,
          parsed.error.issues[0]?.message ?? "Invalid query",
        );
      return { data: await listAddonRequests(db, parsed.data) };
    },
  );

  for (const action of ["approve", "reject"] as const) {
    app.post<IdBody>(
      `/cops/api-addon-requests/:id/${action}`,
      { preHandler: gate },
      async (request, reply) => {
        const requestId = resolveCorrelationId(request.headers["x-request-id"]);
        if (!COPS_UUID.test(request.params.id))
          return copsInvalid(reply, requestId, "Request not found.", 404);
        const parsed = (
          action === "approve" ? approveBody : rejectBody
        ).safeParse(request.body ?? {});
        if (!parsed.success) {
          return copsInvalid(
            reply,
            requestId,
            action === "reject"
              ? "Give a reason for rejecting the request."
              : (parsed.error.issues[0]?.message ?? "Invalid request"),
          );
        }
        return copsRun(reply, requestId, async () => {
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
