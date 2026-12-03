import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { resolveCorrelationId } from "@skout/shared";
import { errorResponse } from "../utils/http.js";
import { writeCopsAudit } from "../services/cops-platform.service.js";
import {
  DEFAULT_ACTION_MODES,
  getAutonomySettings,
  KILL_SWITCH_KEY,
  modeForLevel,
  setActionLimits,
  upsertActionMode,
} from "../services/policy-gateway.service.js";

const isAdmin = (role?: string) => role === "owner" || role === "admin";

/**
 * Phase C (review §8.2) — autonomy levels 0-4 per action, optional daily caps on unattended runs,
 * and a workspace kill switch. Reading is open to members; changing is owners and admins only,
 * with a reason, and audited — the same rule as PUT /automation-policy.
 */
export async function autonomyRoutes(app: FastifyInstance) {
  app.get("/autonomy", async (request, reply) => {
    if (!request.workspaceId || !app.db) return reply.code(401).send(errorResponse("Unauthorized", 401));
    return reply.send({ data: await getAutonomySettings(app.db, request.workspaceId) });
  });

  app.put("/autonomy", async (request, reply) => {
    if (!request.workspaceId || !request.userId || !app.db) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!isAdmin(request.role)) return reply.code(403).send(errorResponse("Requires role: owner or admin", 403));
    const body = z
      .object({
        actionKey: z.string().refine((k) => k in DEFAULT_ACTION_MODES, "Unknown action"),
        level: z.number().int().min(0).max(4),
        /** Unattended runs per UTC day; null removes the cap. */
        dailyCap: z.number().int().min(0).max(100_000).nullable().optional(),
        reason: z.string().trim().min(8, "Give a reason of at least 8 characters").max(1000),
      })
      .safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send(errorResponse("Invalid autonomy setting", 400, body.error.flatten()));
    const { actionKey, level, dailyCap, reason } = body.data;
    const mode = modeForLevel(level)!;
    const before = (await getAutonomySettings(app.db, request.workspaceId)).actions.find((a) => a.actionKey === actionKey);
    await upsertActionMode(app.db, request.workspaceId, actionKey, mode, request.userId);
    if (dailyCap !== undefined) {
      await setActionLimits(app.db, request.workspaceId, actionKey, dailyCap === null ? {} : { dailyCap }, request.userId);
    }
    await writeCopsAudit(app.db, {
      tenantId: request.workspaceId,
      actor: { type: "user", id: request.userId },
      entityType: "automation_policy",
      entityId: request.workspaceId,
      action: "autonomy.level_changed",
      before: before ? { action_key: actionKey, level: before.level, limits: before.limits } : null,
      after: { action_key: actionKey, level, mode, ...(dailyCap !== undefined ? { daily_cap: dailyCap } : {}) },
      reason,
      correlationId: resolveCorrelationId(request.headers["x-request-id"] as string | undefined),
      sourceChannel: "api",
    });
    return reply.send({ data: await getAutonomySettings(app.db, request.workspaceId) });
  });

  /** While on, nothing runs unattended: every "auto" action waits for a person instead. */
  app.put("/autonomy/kill-switch", async (request, reply) => {
    if (!request.workspaceId || !request.userId || !app.db) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!isAdmin(request.role)) return reply.code(403).send(errorResponse("Requires role: owner or admin", 403));
    const body = z
      .object({ on: z.boolean(), reason: z.string().trim().min(8, "Give a reason of at least 8 characters").max(1000) })
      .safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send(errorResponse("Invalid kill switch", 400, body.error.flatten()));
    await upsertActionMode(app.db, request.workspaceId, KILL_SWITCH_KEY, body.data.on ? "off" : "auto", request.userId);
    await writeCopsAudit(app.db, {
      tenantId: request.workspaceId,
      actor: { type: "user", id: request.userId },
      entityType: "automation_policy",
      entityId: request.workspaceId,
      action: body.data.on ? "autonomy.kill_switch_on" : "autonomy.kill_switch_off",
      after: { kill_switch: body.data.on },
      reason: body.data.reason,
      correlationId: resolveCorrelationId(request.headers["x-request-id"] as string | undefined),
      sourceChannel: "api",
    });
    return reply.send({ data: await getAutonomySettings(app.db, request.workspaceId) });
  });
}
