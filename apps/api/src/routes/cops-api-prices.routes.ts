import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "@skout/db";
import {
  API_PRICE_OPERATIONS,
  apiPriceValueSchema,
  resolveCorrelationId,
} from "@skout/shared";
import {
  ApiPricingService,
  isApiPriceOperation,
  type PricingConfig,
} from "../services/api-pricing.service.js";
import {
  globalPricesView,
  updateGlobalPrices,
  workspacePricesView,
} from "../services/cops-api-prices.service.js";
import {
  COPS_UUID,
  copsInvalid,
  copsRun,
  publicApiOpsGate,
} from "./cops-public-api-gate.js";

const globalBody = z
  .object({
    prices: z
      .record(z.enum(API_PRICE_OPERATIONS), apiPriceValueSchema.nullable())
      .refine((p) => Object.keys(p).length > 0, "Change at least one price"),
    reason: z.string().max(1000),
  })
  .strict();
const overrideBody = z
  .object({
    credits: apiPriceValueSchema.nullable(),
    reason: z.string().max(1000),
  })
  .strict();

type IdParams = { Params: { id: string }; Body: unknown };
type OpParams = { Params: { id: string; operation: string }; Body: unknown };

const firstIssue = (e: z.ZodError) => {
  const i = e.issues[0];
  return i ? `${i.path.join(".") || "body"}: ${i.message}` : "Invalid request";
};

/**
 * PAPI-091 (OPS-2, D4): public API price management. Skout staff only. Every change records who,
 * when, the old value and the new value; prices reach new requests within a minute, no deploy.
 * - GET /api/v1/cops/api-prices                                   global defaults + change history
 * - PUT /api/v1/cops/api-prices                                   { prices: { op: credits | null }, reason }
 * - GET /api/v1/cops/workspaces/:id/api-prices                    effective prices, overrides, history
 * - PUT /api/v1/cops/workspaces/:id/api-prices/:operation         { credits | null, reason }
 */
export async function copsApiPricesRoutes(
  app: FastifyInstance,
  opts: { db: Db },
) {
  const { db } = opts;
  const gate = publicApiOpsGate(app, db);
  const cfg: PricingConfig = {
    INTERNAL_WORKSPACE_ID: app.config.INTERNAL_WORKSPACE_ID,
    searchCreditCost: app.config.SEARCH_CREDIT_COST,
  };
  const pricing = new ApiPricingService(db, cfg);

  app.get("/cops/api-prices", { preHandler: gate }, async (request, reply) => {
    const requestId = resolveCorrelationId(request.headers["x-request-id"]);
    return copsRun(reply, requestId, () => globalPricesView(db, cfg));
  });

  app.put("/cops/api-prices", { preHandler: gate }, async (request, reply) => {
    const requestId = resolveCorrelationId(request.headers["x-request-id"]);
    const parsed = globalBody.safeParse(request.body ?? {});
    if (!parsed.success)
      return copsInvalid(reply, requestId, firstIssue(parsed.error));
    return copsRun(reply, requestId, () =>
      updateGlobalPrices(
        db,
        pricing,
        cfg,
        {
          workspaceId: request.workspaceId!,
          userId: request.userId!,
          requestId,
        },
        parsed.data.prices,
        parsed.data.reason,
      ),
    );
  });

  app.get<IdParams>(
    "/cops/workspaces/:id/api-prices",
    { preHandler: gate },
    async (request, reply) => {
      const requestId = resolveCorrelationId(request.headers["x-request-id"]);
      if (!COPS_UUID.test(request.params.id))
        return copsInvalid(reply, requestId, "Workspace not found.", 404);
      return copsRun(reply, requestId, () =>
        workspacePricesView(db, pricing, cfg, request.params.id),
      );
    },
  );

  app.put<OpParams>(
    "/cops/workspaces/:id/api-prices/:operation",
    { preHandler: gate },
    async (request, reply) => {
      const requestId = resolveCorrelationId(request.headers["x-request-id"]);
      if (!COPS_UUID.test(request.params.id))
        return copsInvalid(reply, requestId, "Workspace not found.", 404);
      if (!isApiPriceOperation(request.params.operation))
        return copsInvalid(
          reply,
          requestId,
          `Unknown operation: ${request.params.operation}`,
          404,
        );
      const parsed = overrideBody.safeParse(request.body ?? {});
      if (!parsed.success)
        return copsInvalid(reply, requestId, firstIssue(parsed.error));
      return copsRun(reply, requestId, async () => {
        await pricing.setWorkspacePrice(
          {
            workspaceId: request.workspaceId!,
            staffId: request.userId!,
            requestId,
          },
          request.params.id,
          request.params.operation,
          parsed.data.credits,
          parsed.data.reason,
        );
        return workspacePricesView(db, pricing, cfg, request.params.id);
      });
    },
  );
}
