import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "@skout/db";
import { resolveCorrelationId } from "@skout/shared";
import {
  apiSettingsPatchSchema,
  getWorkspaceApiSettings,
  updateWorkspaceApiSettings,
  type ApiSettingsDefaults,
} from "../services/cops-api-settings.service.js";
import {
  disableAddon,
  reenableAddonByOps,
} from "../services/public-api-addon.service.js";
import {
  COPS_UUID,
  copsInvalid,
  copsRun,
  publicApiOpsGate,
} from "./cops-public-api-gate.js";

const reasonBody = z.object({ reason: z.string().max(1000) }).strict();

type IdBody = { Params: { id: string }; Body: unknown };

/**
 * PAPI-090 (OPS-1): a customer workspace's public API settings, CustomerOps side. Skout staff only.
 * - GET  /api/v1/cops/workspaces/:id/api-settings
 * - PUT  /api/v1/cops/workspaces/:id/api-settings        any subset of the settings, plus `reason?`
 * - POST /api/v1/cops/workspaces/:id/api-addon/disable    { reason }  every key stops working
 * - POST /api/v1/cops/workspaces/:id/api-addon/enable     { reason }  only if the current terms were accepted
 */
export async function copsApiSettingsRoutes(
  app: FastifyInstance,
  opts: { db: Db },
) {
  const { db } = opts;
  const gate = publicApiOpsGate(app, db);
  const defaults = (): ApiSettingsDefaults => ({
    verifyDailyQuota: app.config.PUBLIC_API_VERIFY_DAILY_QUOTA,
    searchDailyQuota: app.config.PUBLIC_API_SEARCH_DAILY_QUOTA,
    maxActiveKeys: app.config.PUBLIC_API_MAX_ACTIVE_KEYS,
    lowBalanceThreshold: app.config.PUBLIC_API_LOW_BALANCE_THRESHOLD,
  });

  app.get<IdBody>(
    "/cops/workspaces/:id/api-settings",
    { preHandler: gate },
    async (request, reply) => {
      const requestId = resolveCorrelationId(request.headers["x-request-id"]);
      if (!COPS_UUID.test(request.params.id))
        return copsInvalid(reply, requestId, "Workspace not found.", 404);
      return copsRun(reply, requestId, () =>
        getWorkspaceApiSettings(db, defaults(), request.params.id),
      );
    },
  );

  app.put<IdBody>(
    "/cops/workspaces/:id/api-settings",
    { preHandler: gate },
    async (request, reply) => {
      const requestId = resolveCorrelationId(request.headers["x-request-id"]);
      if (!COPS_UUID.test(request.params.id))
        return copsInvalid(reply, requestId, "Workspace not found.", 404);
      const { reason, ...rest } = (request.body ?? {}) as {
        reason?: unknown;
      } & Record<string, unknown>;
      if (
        reason !== undefined &&
        (typeof reason !== "string" || reason.length > 1000)
      )
        return copsInvalid(
          reply,
          requestId,
          "reason must be text up to 1000 characters",
        );
      const parsed = apiSettingsPatchSchema.safeParse(rest);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return copsInvalid(
          reply,
          requestId,
          issue
            ? `${issue.path.join(".") || "settings"}: ${issue.message}`
            : "Invalid settings",
        );
      }
      return copsRun(reply, requestId, () =>
        updateWorkspaceApiSettings(db, defaults(), {
          workspaceId: request.params.id,
          actorId: request.userId!,
          patch: parsed.data,
          reason: reason as string | undefined,
        }),
      );
    },
  );

  for (const action of ["disable", "enable"] as const) {
    app.post<IdBody>(
      `/cops/workspaces/:id/api-addon/${action}`,
      { preHandler: gate },
      async (request, reply) => {
        const requestId = resolveCorrelationId(request.headers["x-request-id"]);
        if (!COPS_UUID.test(request.params.id))
          return copsInvalid(reply, requestId, "Workspace not found.", 404);
        const parsed = reasonBody.safeParse(request.body ?? {});
        if (!parsed.success || !parsed.data.reason.trim())
          return copsInvalid(
            reply,
            requestId,
            `Give a reason for turning the API add-on ${action === "disable" ? "off" : "on"}.`,
          );
        return copsRun(reply, requestId, async () => {
          if (action === "disable") {
            await disableAddon(db, {
              workspaceId: request.params.id,
              actorId: request.userId!,
              actorType: "staff",
              reason: parsed.data.reason,
            });
          } else {
            await reenableAddonByOps(db, {
              workspaceId: request.params.id,
              actorId: request.userId!,
              reason: parsed.data.reason,
            });
          }
          return getWorkspaceApiSettings(db, defaults(), request.params.id);
        });
      },
    );
  }
}
