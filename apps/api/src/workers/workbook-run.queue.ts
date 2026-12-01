import { Queue } from "bullmq";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import type { RunQueue } from "../services/workbook-run-engine.js";

export const WORKBOOK_RUN_QUEUE = "skout-workbook-run";

export interface WorkbookRunJobPayload {
  runId: string;
  workspaceId: string;
}

let queue: Queue<WorkbookRunJobPayload> | null = null;

export function getWorkbookRunQueue(config: Env): Queue<WorkbookRunJobPayload> {
  if (!queue) {
    queue = new Queue<WorkbookRunJobPayload>(WORKBOOK_RUN_QUEUE, {
      connection: redisBullMqConnection(config.REDIS_URL),
      defaultJobOptions: {
        attempts: 2,
        backoff: { type: "exponential", delay: 5000 },
        removeOnComplete: 50,
        removeOnFail: 100,
      },
    });
    queue.on("error", (err) => {
      console.warn(`[bullmq] ${WORKBOOK_RUN_QUEUE} queue error:`, err.message);
    });
  }
  return queue;
}

/**
 * A pause ends its BullMQ job normally (not a failure) so resume can enqueue a fresh
 * job for the same run — hence the timestamp suffix, since re-adding the exact same
 * jobId after a completed job is a silent no-op in BullMQ, not a re-run.
 */
export async function enqueueWorkbookRunJob(config: Env, payload: WorkbookRunJobPayload): Promise<void> {
  const q = getWorkbookRunQueue(config);
  // BullMQ rejects a custom jobId containing ":" ("Custom Id cannot contain :") — it's
  // reserved for BullMQ's own internal id namespacing.
  let timer: NodeJS.Timeout | undefined;
  try {
    // With Redis down a queue call waits for it to come back; a request must not.
    await Promise.race([
      q.add("run-workbook", payload, { jobId: `${payload.runId}-${Date.now()}` }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("the queue did not answer in time")), ENQUEUE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Workbooks V2 runs (WB2-050), on their own queue beside the old workbooks' so neither's jobs reach the other's runner.
 * One job works through one chunk; the next is queued when it ends, so runs share the workers fairly.
 */
export const WORKBOOK_V2_RUN_QUEUE = "skout-workbook-v2-run";
const ENQUEUE_TIMEOUT_MS = 5_000;

let v2Queue: Queue<WorkbookRunJobPayload> | null = null;
let override: RunQueue | null = null;

function getV2Queue(config: Env): Queue<WorkbookRunJobPayload> {
  if (!v2Queue) {
    v2Queue = new Queue<WorkbookRunJobPayload>(WORKBOOK_V2_RUN_QUEUE, {
      connection: redisBullMqConnection(config.REDIS_URL),
      // The run record holds the progress, so finished jobs aren't kept; retries resume from it.
      defaultJobOptions: { attempts: 5, backoff: { type: "exponential", delay: 5_000 }, removeOnComplete: true, removeOnFail: 100 },
    });
    v2Queue.on("error", (err) => console.warn(`[bullmq] ${WORKBOOK_V2_RUN_QUEUE} queue error:`, err.message));
  }
  return v2Queue;
}

/** For tests, where there is no Redis. */
export function useWorkbookV2RunQueue(queue: RunQueue | null) {
  override = queue;
}

export function workbookV2RunQueue(config: Env): RunQueue {
  return (
    override ?? {
      ready: () => isRedisAvailable(config),
      async enqueue(job, delayMs) {
        let timer: NodeJS.Timeout | undefined;
        try {
          // With Redis down a queue call waits for it to come back; a request must not.
          await Promise.race([
            getV2Queue(config).add("run-workbook-v2", job, { jobId: `${job.runId}-${Date.now()}`, ...(delayMs ? { delay: delayMs } : {}) }),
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

export async function closeWorkbookV2RunQueue(): Promise<void> {
  const current = v2Queue;
  v2Queue = null;
  await current?.close();
}
