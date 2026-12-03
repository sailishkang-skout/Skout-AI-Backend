import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { errorResponse } from "../utils/http.js";
import { getAccountBrief } from "../services/account-brief.service.js";
import { assessDealRisk } from "../services/deal-risk.service.js";
import { LlmBudgetExceededError, LlmSchemaError } from "../services/llm-gateway.js";

/** Phase D / N4 — GET /accounts/:id/brief[?refresh=1]. */
export async function accountBriefRoutes(app: FastifyInstance) {
  /** Phase E / N9 — why a deal is at risk, driver by driver. */
  app.get("/deals/:id/risk", async (request, reply) => {
    if (!request.workspaceId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(503).send(errorResponse("Database unavailable", 503));
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const risk = await assessDealRisk(app.db, request.workspaceId, id);
    if (!risk) return reply.code(404).send(errorResponse("Deal not found", 404));
    return reply.send({ data: risk });
  });

  app.get("/accounts/:id/brief", async (request, reply) => {
    if (!request.workspaceId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(503).send(errorResponse("Database unavailable", 503));
    const { id: companyId } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { refresh } = z.object({ refresh: z.coerce.boolean().optional() }).parse(request.query ?? {});
    try {
      const brief = await getAccountBrief(app.db, app.config, request.workspaceId, companyId, { refresh });
      if (!brief) return reply.code(404).send(errorResponse("Account not found", 404));
      return reply.send({ data: brief });
    } catch (err) {
      if (err instanceof LlmBudgetExceededError) return reply.code(429).send(errorResponse(err.message, 429));
      if (err instanceof LlmSchemaError) return reply.code(502).send(errorResponse("The brief could not be generated; try again.", 502));
      throw err;
    }
  });
}
