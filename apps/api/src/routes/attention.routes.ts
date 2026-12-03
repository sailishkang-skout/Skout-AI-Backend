import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { errorResponse } from "../utils/http.js";
import { listAttention, resolveAttention, type AttentionRow } from "../services/attention.service.js";

function toDto(row: AttentionRow) {
  return {
    id: row.id,
    entityType: row.entityType,
    entityId: row.entityId,
    title: row.title,
    reasonCode: row.reasonCode,
    detail: row.detail,
    score: row.score,
    assignedToMe: Boolean(row.assigneeUserId),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Phase D / N2 — the attention queue: what deserves a person's attention now, highest first. */
export async function attentionRoutes(app: FastifyInstance) {
  app.get("/attention", async (request, reply) => {
    if (!request.workspaceId || !request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(503).send(errorResponse("Database unavailable", 503));
    const rows = await listAttention(app.db, request.workspaceId, request.userId);
    return reply.send({ data: rows.map(toDto) });
  });

  app.post("/attention/:id/:action", async (request, reply) => {
    if (!request.workspaceId || !request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(503).send(errorResponse("Database unavailable", 503));
    const params = z.object({ id: z.string().uuid(), action: z.enum(["done", "dismiss", "snooze"]) }).safeParse(request.params);
    if (!params.success) return reply.code(400).send(errorResponse("Invalid action", 400));
    const body = z.object({ until: z.string().datetime().optional() }).parse(request.body ?? {});
    const row = await resolveAttention(app.db, {
      workspaceId: request.workspaceId,
      id: params.data.id,
      userId: request.userId,
      action: params.data.action,
      snoozeUntil: body.until ? new Date(body.until) : undefined,
    });
    if (!row) return reply.code(404).send(errorResponse("Item not found or already resolved", 404));
    return reply.send({ data: toDto(row) });
  });
}
