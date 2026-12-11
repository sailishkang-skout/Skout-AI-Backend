import { Worker } from "bullmq";
import { context as otelContext } from "@opentelemetry/api";
import { createDb, type Db } from "@skout/db";
import { createLogger, extractTraceContext, withSpan } from "@skout/observability";
import type { Env } from "../config/env.js";
import { loadEnv } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import { buildEnrichmentService } from "../services/enrichment/index.js";
import { emitSkoutEvent } from "../services/skout-event.service.js";
import { LIST_ENRICH_QUEUE, type ListEnrichJobPayload } from "./list-enrich.queue.js";

const log = createLogger("list-enrich.worker");

/** Enrich every member of the list into the batch the route created, then announce completion. */
export async function runListEnrichJob(db: Db, config: Env, payload: ListEnrichJobPayload): Promise<void> {
  const { batchId, workspaceId, listId, fields } = payload;
  const svc = buildEnrichmentService(db, config);
  let batch;
  try {
    batch = await svc.runListEnrichment(workspaceId, listId, batchId, { fields });
  } catch (err) {
    await svc.failListEnrichment(batchId).catch(() => undefined);
    throw err;
  }
  if (batch.status !== "completed") return;
  await emitSkoutEvent(db, config, {
    type: "enrichment.completed",
    tenantId: workspaceId,
    aggregateId: batch.id,
    data: { workspaceId, listId, batchId: batch.id, status: batch.status, total: batch.total, trigger: "list_enrich" },
  }).catch((err: unknown) => log.warn("failed to emit enrichment.completed", { batchId: batch.id, err }));
}

export async function startListEnrichWorker(config: Env): Promise<() => Promise<void>> {
  if (!config.DATABASE_URL) {
    log.warn("List enrich worker not started — DATABASE_URL not set");
    return async () => {};
  }
  if (!(await isRedisAvailable(config))) {
    log.warn("List enrich worker not started — Redis unavailable");
    return async () => {};
  }

  const { db, sql } = createDb(config.DATABASE_URL);

  const worker = new Worker<ListEnrichJobPayload>(
    LIST_ENRICH_QUEUE,
    async (job) => {
      log.info("Processing list enrich job", {
        batchId: job.data.batchId,
        workspaceId: job.data.workspaceId,
        listId: job.data.listId,
      });
      await otelContext.with(extractTraceContext(job.data.traceContext), () =>
        withSpan("list-enrich.worker.process", () => runListEnrichJob(db, config, job.data))
      );
    },
    {
      connection: redisBullMqConnection(config.REDIS_URL),
      concurrency: 2,
      // A big list legitimately runs for many minutes; don't let BullMQ declare it stalled.
      lockDuration: 10 * 60_000,
    }
  );

  worker.on("failed", (job, err) => {
    log.error("List enrich job failed in worker", err, { batchId: job?.data?.batchId });
  });

  log.info("List enrich worker started", { queue: LIST_ENRICH_QUEUE });

  return async () => {
    await worker.close();
    await sql.end();
  };
}

async function main() {
  const config = loadEnv();
  const stop = await startListEnrichWorker(config);
  const shutdown = async () => {
    await stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isMain =
  process.argv[1]?.includes("list-enrich.worker") || process.env.LIST_ENRICH_WORKER_STANDALONE === "true";

if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
