import { Queue } from "bullmq";
import { injectTraceContext } from "@skout/observability";
import type { EnrichField } from "@skout/pal";
import type { Env } from "../config/env.js";
import { redisBullMqConnection } from "../lib/redis.js";

/*
 * Bulk "Enrich list" runs here, not in the HTTP request: each member is a full provider waterfall
 * (seconds each, far longer when a provider is slow), so a 15-member list overran the 300s proxy
 * limit and the browser got a 504 while the batch kept running. The route now returns the batch
 * at once and the client polls GET /enrichment/batches/:id.
 */
export const LIST_ENRICH_QUEUE = "skout-list-enrich";

export interface ListEnrichJobPayload {
  batchId: string;
  workspaceId: string;
  listId: string;
  fields?: EnrichField[];
  traceContext?: Record<string, string>;
}

let queue: Queue<ListEnrichJobPayload> | null = null;

export function getListEnrichQueue(config: Env): Queue<ListEnrichJobPayload> {
  if (!queue) {
    queue = new Queue<ListEnrichJobPayload>(LIST_ENRICH_QUEUE, {
      connection: redisBullMqConnection(config.REDIS_URL),
      defaultJobOptions: {
        // No retry: lookups are billed, and a rerun would pay again for members already enriched.
        attempts: 1,
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    });
    queue.on("error", (err) => {
      console.warn(`[bullmq] ${LIST_ENRICH_QUEUE} queue error:`, err.message);
    });
  }
  return queue;
}

export async function enqueueListEnrichJob(config: Env, payload: ListEnrichJobPayload): Promise<void> {
  await getListEnrichQueue(config).add(
    "enrich-list",
    { ...payload, traceContext: payload.traceContext ?? injectTraceContext() },
    { jobId: payload.batchId }
  );
}
