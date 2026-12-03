import { Queue, Worker } from "bullmq";
import { createDb } from "@skout/db";
import { createLogger, withSpan } from "@skout/observability";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import { sweepAiRetention } from "../services/ai-data-governance.service.js";

const log = createLogger("ai-retention.worker");
const QUEUE_NAME = "ai-retention";

/** Phase F / review §10.3 — daily (03:30 UTC): delete settled AI records past their retention. */
export async function startAiRetentionWorker(config: Env) {
  if (!config.DATABASE_URL) {
    log.warn("DATABASE_URL not set — AI retention sweep disabled");
    return () => Promise.resolve();
  }
  if (!(await isRedisAvailable(config))) {
    log.warn("Redis unavailable — AI retention sweep disabled");
    return () => Promise.resolve();
  }
  const connection = redisBullMqConnection(config.REDIS_URL);
  const queue = new Queue(QUEUE_NAME, { connection });
  await queue.upsertJobScheduler("ai-retention-all", { pattern: "30 3 * * *" }, { name: "ai-retention-all", data: {} });
  const { db, sql } = createDb(config.DATABASE_URL);
  const worker = new Worker(
    QUEUE_NAME,
    async () => {
      await withSpan("ai-retention.tick", async () => {
        const removed = await sweepAiRetention(db);
        log.info("AI retention sweep", removed);
      });
    },
    { connection, concurrency: 1 }
  );
  worker.on("failed", (job, err) => log.error("AI retention job failed", err, { jobId: job?.id }));
  return async () => {
    await worker.close();
    await queue.close();
    await sql.end();
  };
}
