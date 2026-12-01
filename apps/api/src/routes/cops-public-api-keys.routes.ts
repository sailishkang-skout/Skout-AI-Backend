import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "@skout/db";
import { resolveCorrelationId } from "@skout/shared";
import { sendMail } from "../services/mail.service.js";
import {
  listAllApiKeys,
  opsKeyAction,
} from "../services/cops-api-keys.service.js";
import { notifyOwnersOfOpsKeyAction } from "../services/public-api-key-notify.service.js";
import {
  COPS_UUID,
  copsInvalid,
  copsRun,
  publicApiOpsGate,
} from "./cops-public-api-gate.js";

const listQuery = z
  .object({
    q: z.string().trim().max(200).optional(),
    workspace_id: z
      .string()
      .regex(COPS_UUID, "workspace_id must be a UUID")
      .optional(),
    status: z
      .enum(["active", "grace", "suspended", "expired", "revoked", "all"])
      .default("all"),
    type: z.enum(["live", "test"]).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().datetime().optional(),
  })
  .strict();
const reasonBody = z.object({ reason: z.string().max(1000) }).strict();

type IdBody = { Params: { id: string }; Body: unknown };

/**
 * PAPI-092 (OPS-3): customer API keys, CustomerOps side. Skout staff only. Separate from
 * /cops/api-keys, which are CustomerOps' own app credentials (COPS-14).
 * - GET  /api/v1/cops/public-api-keys?q=&workspace_id=&status=&type=   masked keys + 30-day usage
 * - POST /api/v1/cops/public-api-keys/:id/suspend     { reason }  refused with key_suspended until lifted
 * - POST /api/v1/cops/public-api-keys/:id/unsuspend   { reason }
 * - POST /api/v1/cops/public-api-keys/:id/revoke      { reason }  permanent
 * Every action is audited and emails the workspace owners.
 */
export async function copsPublicApiKeysRoutes(
  app: FastifyInstance,
  opts: { db: Db },
) {
  const { db } = opts;
  const gate = publicApiOpsGate(app, db);
  const appUrl = () => app.config.INVITE_BASE_URL ?? app.config.FRONTEND_URL;

  app.get(
    "/cops/public-api-keys",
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
      const { workspace_id, ...rest } = parsed.data;
      return listAllApiKeys(db, { ...rest, workspaceId: workspace_id });
    },
  );

  for (const action of ["suspend", "unsuspend", "revoke"] as const) {
    app.post<IdBody>(
      `/cops/public-api-keys/:id/${action}`,
      { preHandler: gate },
      async (request, reply) => {
        const requestId = resolveCorrelationId(request.headers["x-request-id"]);
        if (!COPS_UUID.test(request.params.id))
          return copsInvalid(reply, requestId, "Key not found.", 404);
        const parsed = reasonBody.safeParse(request.body ?? {});
        if (!parsed.success || !parsed.data.reason.trim())
          return copsInvalid(reply, requestId, "Give a reason.");
        return copsRun(reply, requestId, async () => {
          const done = await opsKeyAction(db, {
            keyId: request.params.id,
            staffId: request.userId!,
            action,
            reason: parsed.data.reason,
          });
          await notifyOwnersOfOpsKeyAction(db, (m) => sendMail(app.config, m), {
            workspaceId: done.workspace_id,
            workspaceName: done.workspace_name || "your workspace",
            keyName: done.key_name,
            maskedKey: done.masked_key,
            action,
            reason: parsed.data.reason.trim(),
            appUrl: appUrl(),
          });
          return done;
        });
      },
    );
  }
}
