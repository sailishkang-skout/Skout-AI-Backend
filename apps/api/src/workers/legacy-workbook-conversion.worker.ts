import { Worker } from "bullmq";
import { createDb } from "@skout/db";
import { createLogger, withSpan } from "@skout/observability";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import { runConversionJob, sweepConversions } from "../services/legacy-workbook-conversion.service.js";
import { LEGACY_CONVERSION_QUEUE, closeLegacyConversionQueue, legacyConversionQueue } from "./legacy-workbook-conversion.queue.js";

const log = createLogger("legacy-workbook-conversion.worker");
const SWEEP_EVERY_MS = 5 * 60_000;

export async function startLegacyConversionWorker(config: Env): Promise<() => Promise<void>> {
  if (!config.DATABASE_URL || !(await isRedisAvailable(config))) {
    log.warn("Workbook conversion worker not started — needs DATABASE_URL and Redis");
    return async () => {};
  }
  const { db, sql } = createDb(config.DATABASE_URL);
  const worker = new Worker<{ conversionId: string }>(
    LEGACY_CONVERSION_QUEUE,
    async (job) => {
      const lastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      await withSpan("legacy-workbook-conversion.worker.process", () => runConversionJob(db, job.data.conversionId, lastAttempt));
    },
    { connection: redisBullMqConnection(config.REDIS_URL), concurrency: 1 }
  );
  worker.on("failed", (job, err) => log.error("Workbook conversion job failed", err, { conversionId: job?.data?.conversionId }));
  const sweep = () => void sweepConversions(db, legacyConversionQueue(config)).catch((err) => log.error("Workbook conversion sweep failed", err));
  const timer = setInterval(sweep, SWEEP_EVERY_MS);
  timer.unref();
  sweep();
  log.info("Workbook conversion worker started", { queue: LEGACY_CONVERSION_QUEUE });
  return async () => {
    clearInterval(timer);
    await worker.close();
    await closeLegacyConversionQueue();
    await sql.end();
  };
}
