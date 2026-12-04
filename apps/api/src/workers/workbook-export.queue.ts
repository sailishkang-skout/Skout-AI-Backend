import { Queue } from "bullmq";
import type { Env } from "../config/env.js";
import { redisBullMqConnection } from "../lib/redis.js";
import type { ExportQueue } from "../services/workbook-exports.service.js";

/** Large workbook exports (WB2-090): those emailed as a link. */
export const WORKBOOK_EXPORT_QUEUE = "skout-workbook-export";
export const EXPORT_JOB_ATTEMPTS = 3;
// A request asks whether the queue answers, then queues. Together these stay well inside the five seconds an export is
// to be accepted in (EXPORT_ACCEPT_TARGET_MS), leaving the rest for the database.
export const READY_TIMEOUT_MS = 1_000;
export const ENQUEUE_TIMEOUT_MS = 2_500;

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

/** With Redis down a queue call waits for it to come back; a request must not. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("the queue did not answer in time")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** For tests, where there is no Redis. */
export function useWorkbookExportQueue(next: ExportQueue | null) {
  override = next;
}

export function workbookExportQueue(config: Env): ExportQueue {
  return (
    override ?? {
      // Asked of the queue's own connection each time: the process-wide check remembers the first outage for good,
      // and large exports would stay refused until a restart.
      async ready() {
        if (!config.REDIS_URL) return false;
        try {
          await within(READY_TIMEOUT_MS, getQueue(config).client.then((client) => client.info()));
          return true;
        } catch {
          return false;
        }
      },
      async enqueue(job) {
        await within(ENQUEUE_TIMEOUT_MS, getQueue(config).add("export-csv", job, { jobId: job.exportId }));
      },
    }
  );
}

export async function closeWorkbookExportQueue(): Promise<void> {
  const current = queue;
  queue = null;
  await current?.close();
}
