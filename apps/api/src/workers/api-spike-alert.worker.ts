import { Worker, Queue } from "bullmq";
import { createDb } from "@skout/db";
import { createLogger, withSpan } from "@skout/observability";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import { runApiSpikeAlerts } from "../services/api-spike-alert.service.js";

const log = createLogger("api-spike-alert.worker");

const QUEUE_NAME = "public-api-spike-alert";
/** Hourly, at minute 7. */
const CRON = "7 * * * *";

/** PAPI-094 / PRD §9.4: hourly check for API keys over 5× their 7-day average; alerts CustomerOps. */
export async function startApiSpikeAlertWorker(config: Env) {
  if (!config.DATABASE_URL) {
    log.warn("DATABASE_URL not set — API spike alert worker disabled");
    return () => Promise.resolve();
  }
  if (!(await isRedisAvailable(config))) {
    log.warn("Redis unavailable — API spike alert worker disabled");
    return () => Promise.resolve();
  }
  const connection = redisBullMqConnection(config.REDIS_URL);
  const queue = new Queue(QUEUE_NAME, { connection });
  await queue.upsertJobScheduler(
    "public-api-spike-alert-hourly",
    { pattern: CRON },
    { name: "public-api-spike-alert-hourly", data: {} },
  );
  const { db } = createDb(config.DATABASE_URL);
  const worker = new Worker(
    QUEUE_NAME,
    async () => {
      await withSpan("public-api-spike-alert.tick", async () => {
        await runApiSpikeAlerts(db, {
          opsWorkspaceId: config.OPS_ALERT_WORKSPACE_ID,
          INTERNAL_WORKSPACE_ID: config.INTERNAL_WORKSPACE_ID,
          spikeMinRequests: config.PUBLIC_API_SPIKE_MIN_REQUESTS,
        });
      });
    },
    { connection, concurrency: 1 },
  );
  worker.on("failed", (job, err) =>
    log.error("API spike alert job failed", { jobId: job?.id, err }),
  );
  log.info(`API spike alert worker started (cron: ${CRON})`);
  return async () => {
    await worker.close();
    await queue.close();
  };
}
