import { Worker } from "bullmq";
import { createDb } from "@skout/db";
import { createLogger, withSpan } from "@skout/observability";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import { runExportJob, sweepExports } from "../services/workbook-exports.service.js";
import { importStorage } from "../services/workbook-import-storage.js";
import { WORKBOOK_EXPORT_QUEUE, closeWorkbookExportQueue } from "./workbook-export.queue.js";

const log = createLogger("workbook-export.worker");
const SWEEP_EVERY_MS = 10 * 60_000;

export async function startWorkbookExportWorker(config: Env): Promise<() => Promise<void>> {
  const storage = importStorage(config);
  if (!config.DATABASE_URL || !storage) {
    log.warn("Workbook export worker not started — needs DATABASE_URL and storage (EXPORTS_BUCKET)");
    return async () => {};
  }
  if (!(await isRedisAvailable(config))) {
    log.warn("Workbook export worker not started — Redis unavailable");
    return async () => {};
  }
  const { db, sql } = createDb(config.DATABASE_URL);
  const worker = new Worker<{ exportId: string }>(
    WORKBOOK_EXPORT_QUEUE,
    async (job) => {
      const lastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      await withSpan("workbook-export.worker.process", () => runExportJob(db, config, storage, job.data.exportId, lastAttempt));
    },
    { connection: redisBullMqConnection(config.REDIS_URL), concurrency: 2 }
  );
  worker.on("failed", (job, err) => log.error("Workbook export job failed", err, { exportId: job?.data?.exportId }));
  const sweep = () => void sweepExports(db, config, storage).catch((err) => log.error("Workbook export sweep failed", err));
  const timer = setInterval(sweep, SWEEP_EVERY_MS);
  timer.unref();
  sweep();
  log.info("Workbook export worker started", { queue: WORKBOOK_EXPORT_QUEUE });
  return async () => {
    clearInterval(timer);
    await worker.close();
    await closeWorkbookExportQueue();
    await sql.end();
  };
}
