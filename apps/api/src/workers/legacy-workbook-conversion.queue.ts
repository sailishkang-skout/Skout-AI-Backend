import { Queue } from "bullmq";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import type { ConversionQueue } from "../services/legacy-workbook-conversion.service.js";

/** Conversions of archived workbooks (WB2-101). */
export const LEGACY_CONVERSION_QUEUE = "skout-legacy-workbook-conversion";
export const CONVERSION_JOB_ATTEMPTS = 3;
const ENQUEUE_TIMEOUT_MS = 5_000;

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

/** For tests, where there is no Redis. */
export function useLegacyConversionQueue(next: ConversionQueue | null) {
  override = next;
}

export function legacyConversionQueue(config: Env): ConversionQueue {
  return (
    override ?? {
      ready: () => isRedisAvailable(config),
      async enqueue(job) {
        let timer: NodeJS.Timeout | undefined;
        try {
          // No job id: a finished or failed job must never stand in the way of trying again. The conversion record
          // itself keeps two jobs from adding anything twice. With Redis down a queue call waits; a request must not.
          await Promise.race([
            getQueue(config).add("convert", job),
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

export async function closeLegacyConversionQueue(): Promise<void> {
  const current = queue;
  queue = null;
  await current?.close();
}
