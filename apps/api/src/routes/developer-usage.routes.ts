import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError, requireWorkspaceId } from "../utils/http.js";
import { ApiPricingService } from "../services/api-pricing.service.js";
import {
  developerUsage,
  developerUsageCsv,
} from "../services/developer-usage.service.js";

/**
 * PAPI-083: Settings → Developers → Usage (UI-3). App side, session auth, Owner or Admin (the same
 * people who manage keys; Members don't see API key details).
 * - GET /api/v1/developer/usage      balance, spent today / this month, daily chart, recent requests, prices
 * - GET /api/v1/developer/usage.csv  the last 30 days of requests as CSV
 */
export async function developerUsageRoutes(app: FastifyInstance) {
  let pricing: ApiPricingService | null = null;
  const pricingService = () =>
    (pricing ??= new ApiPricingService(app.db!, {
      INTERNAL_WORKSPACE_ID: app.config.INTERNAL_WORKSPACE_ID,
      searchCreditCost: app.config.SEARCH_CREDIT_COST,
    }));

  const workspaceFor = (request: FastifyRequest) => {
    const workspaceId = requireWorkspaceId(request);
    if (!app.db) throw new HttpError("Database unavailable", 503);
    if (request.role !== "owner" && request.role !== "admin") {
      throw new HttpError(
        "Only workspace owners and admins can see API usage",
        403,
      );
    }
    return workspaceId;
  };

  app.get("/developer/usage", async (request) => {
    const workspaceId = workspaceFor(request);
    return {
      data: await developerUsage(app.db!, pricingService(), workspaceId),
    };
  });

  app.get("/developer/usage.csv", async (request, reply) => {
    const workspaceId = workspaceFor(request);
    const csv = await developerUsageCsv(app.db!, workspaceId);
    const date = new Date().toISOString().slice(0, 10);
    return reply
      .header("content-type", "text/csv; charset=utf-8")
      .header(
        "content-disposition",
        `attachment; filename="skout-api-usage-${date}.csv"`,
      )
      .header("cache-control", "no-store")
      .send(csv);
  });
}
