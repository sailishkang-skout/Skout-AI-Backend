import { Worker, Queue } from "bullmq";
import { createDb } from "@skout/db";
import { createLogger, withSpan } from "@skout/observability";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import { reportPublicApiMetrics } from "../services/public-api-metrics.service.js";

const log = createLogger("public-api-metrics.worker");

const QUEUE_NAME = "public-api-metrics";
const CRON = "*/5 * * * *";

/** PAPI-114 (PRD §11): per-endpoint metrics and the error-rate alert, every 5 minutes. */
export async function startPublicApiMetricsWorker(config: Env) {
  if (!config.DATABASE_URL) {
    log.warn("DATABASE_URL not set — public API metrics worker disabled");
    return () => Promise.resolve();
  }
  if (!(await isRedisAvailable(config))) {
    log.warn("Redis unavailable — public API metrics worker disabled");
    return () => Promise.resolve();
  }
  const connection = redisBullMqConnection(config.REDIS_URL);
  const queue = new Queue(QUEUE_NAME, { connection });
  await queue.upsertJobScheduler(
    "public-api-metrics-5m",
    { pattern: CRON },
    { name: "public-api-metrics-5m", data: {} },
  );
  const { db } = createDb(config.DATABASE_URL);
  const worker = new Worker(
    QUEUE_NAME,
    async () => {
      await withSpan("public-api-metrics.tick", async () => {
        await reportPublicApiMetrics(db, log);
      });
    },
    { connection, concurrency: 1 },
  );
  worker.on("failed", (job, err) =>
    log.error("public API metrics job failed", err, { jobId: job?.id }),
  );
  log.info(`Public API metrics worker started (cron: ${CRON})`);
  return async () => {
    await worker.close();
    await queue.close();
  };
}
