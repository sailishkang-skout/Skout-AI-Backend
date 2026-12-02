import { Queue } from "bullmq";
import type { Env } from "../config/env.js";
import { redisBullMqConnection } from "../lib/redis.js";
import type { ConversionQueue } from "../services/legacy-workbook-conversion.service.js";

/** Conversions of archived workbooks (WB2-101). */
export const LEGACY_CONVERSION_QUEUE = "skout-legacy-workbook-conversion";
export const CONVERSION_JOB_ATTEMPTS = 3;
const ENQUEUE_TIMEOUT_MS = 5_000;
const READY_TIMEOUT_MS = 2_000;

let queue: Queue<{ conversionId: string }> | null = null;
let override: ConversionQueue | null = null;

function getQueue(config: Env) {
  if (!queue) {
    queue = new Queue<{ conversionId: string }>(LEGACY_CONVERSION_QUEUE, {
      connection: redisBullMqConnection(config.REDIS_URL),
      defaultJobOptions: { attempts: CONVERSION_JOB_ATTEMPTS, backoff: { type: "exponential", delay: 10_000 }, removeOnComplete: true, removeOnFail: 100 },
    });
    queue.on("error", (err) => console.warn(`[bullmq] ${LEGACY_CONVERSION_QUEUE} queue error:`, err.message));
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
export function useLegacyConversionQueue(next: ConversionQueue | null) {
  override = next;
}

export function legacyConversionQueue(config: Env): ConversionQueue {
  return (
    override ?? {
      // Asked of the queue's own connection each time: the process-wide check remembers the first outage for good,
      // and conversion would stay refused until a restart.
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
        // No job id: a finished or failed job must never stand in the way of trying again. The conversion record
        // itself keeps two jobs from adding anything twice.
        await within(ENQUEUE_TIMEOUT_MS, getQueue(config).add("convert", job));
      },
    }
  );
}

export async function closeLegacyConversionQueue(): Promise<void> {
  const current = queue;
  queue = null;
  await current?.close();
}
