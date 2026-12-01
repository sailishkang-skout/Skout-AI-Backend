import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "@skout/db";
import { resolveCorrelationId } from "@skout/shared";
import { abuseOverview } from "../services/cops-api-abuse.service.js";
import {
  copsInvalid,
  copsRun,
  publicApiOpsGate,
} from "./cops-public-api-gate.js";

const query = z
  .object({ window: z.enum(["24h", "7d"]).default("24h") })
  .strict();

/**
 * PAPI-094 (OPS-5): the public API abuse dashboard. Skout staff only.
 * - GET /api/v1/cops/api-abuse?window=24h|7d   top keys, error rates, auth failures, spikes over
 *   5× the 7-day average, keys used from many countries, and search margin (index-only vs vendor-topped).
 * Spikes are also alerted hourly (workers/api-spike-alert.worker.ts).
 */
export async function copsApiAbuseRoutes(
  app: FastifyInstance,
  opts: { db: Db },
) {
  const { db } = opts;
  const gate = publicApiOpsGate(app, db);
  app.get("/cops/api-abuse", { preHandler: gate }, async (request, reply) => {
    const requestId = resolveCorrelationId(request.headers["x-request-id"]);
    const parsed = query.safeParse(request.query ?? {});
    if (!parsed.success)
      return copsInvalid(reply, requestId, "window must be 24h or 7d");
    return copsRun(reply, requestId, () =>
      abuseOverview(
        db,
        {
          creditValueMicros: app.config.PUBLIC_API_CREDIT_VALUE_USD_MICROS,
          spikeMinRequests: app.config.PUBLIC_API_SPIKE_MIN_REQUESTS,
        },
        parsed.data.window === "7d" ? 168 : 24,
      ),
    );
  });
}
