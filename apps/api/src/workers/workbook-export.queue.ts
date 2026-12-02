import { Queue } from "bullmq";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import type { ExportQueue } from "../services/workbook-exports.service.js";

/** Large workbook exports (WB2-090): those emailed as a link. */
export const WORKBOOK_EXPORT_QUEUE = "skout-workbook-export";
export const EXPORT_JOB_ATTEMPTS = 3;
const ENQUEUE_TIMEOUT_MS = 5_000;

let queue: Queue<{ exportId: string }> | null = null;
let override: ExportQueue | null = null;

function getQueue(config: Env) {
  if (!queue) {
    queue = new Queue<{ exportId: string }>(WORKBOOK_EXPORT_QUEUE, {
      connection: redisBullMqConnection(config.REDIS_URL),
      defaultJobOptions: { attempts: EXPORT_JOB_ATTEMPTS, backoff: { type: "exponential", delay: 5_000 }, removeOnComplete: true, removeOnFail: 100 },
    });
    queue.on("error", (err) => console.warn(`[bullmq] ${WORKBOOK_EXPORT_QUEUE} queue error:`, err.message));
  }
  return queue;
}

/** For tests, where there is no Redis. */
export function useWorkbookExportQueue(next: ExportQueue | null) {
  override = next;
}

export function workbookExportQueue(config: Env): ExportQueue {
  return (
    override ?? {
      ready: () => isRedisAvailable(config),
      async enqueue(job) {
        let timer: NodeJS.Timeout | undefined;
        try {
          // With Redis down a queue call waits for it to come back; a request must not.
          await Promise.race([
            getQueue(config).add("export-csv", job, { jobId: job.exportId }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("the queue did not answer in time")), ENQUEUE_TIMEOUT_MS);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      },
    }
  );
}

export async function closeWorkbookExportQueue(): Promise<void> {
  const current = queue;
  queue = null;
  await current?.close();
}
