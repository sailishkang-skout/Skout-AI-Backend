import { Queue, Worker } from "bullmq";
import { createDb } from "@skout/db";
import { createLogger, withSpan } from "@skout/observability";
import type { Env } from "../config/env.js";
import { loadEnv } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import { runWorkbookRunJob } from "../services/workbook-run.runner.js";
import { workbookCreditHolds } from "../services/workbook-credit-holds.js";
import { pruneCellChanges } from "../services/workbook-cell-changes.js";
import { notifyRunFinished, notifyUnannouncedRuns } from "../services/workbook-run-notifications.service.js";
import { pruneConfirmations } from "../services/workbook-action-confirmation.service.js";
import { createProviderThrottle } from "../services/workbook-provider-throttle.js";
import { abandonedRuns, processRunChunk, type EngineDeps, type RunQueue } from "../services/workbook-run-engine.js";
import { WORKBOOK_RUN_QUEUE, WORKBOOK_V2_RUN_QUEUE, closeWorkbookV2RunQueue, workbookV2RunQueue, type WorkbookRunJobPayload } from "./workbook-run.queue.js";

const log = createLogger("workbook-run.worker");

const SWEEP_QUEUE = "skout-workbook-v2-run-sweep";
const SWEEP_EVERY_MS = 60_000;

/** One Workbooks V2 job: a chunk of its run, then whatever comes next. */
export async function handleWorkbookV2RunJob(deps: EngineDeps, queue: RunQueue, job: WorkbookRunJobPayload) {
  const outcome = await processRunChunk(deps, job.workspaceId, job.runId);
  if (outcome.state === "more") await queue.enqueue(job);
  if (outcome.state === "delayed") await queue.enqueue(job, outcome.delayMs);
  // Does nothing unless the run has ended, and nothing twice. The run's own outcome never depends on it.
  if (outcome.state === "completed" || outcome.state === "stopped") {
    await notifyRunFinished(deps.db, deps.config, job.workspaceId, job.runId).catch((error) =>
      log.warn("could not tell anyone a run ended; the sweeper tries again", { runId: job.runId, error: error instanceof Error ? error.name : "unknown" })
    );
  }
  return outcome;
}

/**
 * Queues again every run nobody is working on, frees expired holds of runs that stopped, sends notifications that are
 * still owed and forgets old cell changes.
 */
export async function sweepWorkbookV2Runs(deps: Pick<EngineDeps, "db" | "holds" | "config">, queue: RunQueue) {
  const abandoned = await abandonedRuns(deps.db);
  for (const job of abandoned) await queue.enqueue(job);
  await deps.holds?.releaseExpired();
  await notifyUnannouncedRuns(deps.db, deps.config);
  await pruneCellChanges(deps.db);
  await pruneConfirmations(deps.db);
  return abandoned.length;
}

async function startWorkbookV2RunWorker(config: Env, db: ReturnType<typeof createDb>["db"]): Promise<() => Promise<void>> {
  const holds = workbookCreditHolds(db, config.NODE_ENV, config.WORKBOOK_CREDIT_HOLDS);
  if (!holds) {
    log.warn("Workbooks V2 enrichment runs are paused — the shared credit reservation system doesn't support workbooks yet (WB2-030); AI and action runs work");
  }
  const connection = redisBullMqConnection(config.REDIS_URL);
  const queue = workbookV2RunQueue(config);
  const deps: EngineDeps = { db, config, holds, throttle: await createProviderThrottle(config) };
  const worker = new Worker<WorkbookRunJobPayload>(
    WORKBOOK_V2_RUN_QUEUE,
    async (job) => {
      await withSpan("workbook-v2-run.worker.process", () => handleWorkbookV2RunJob(deps, queue, job.data));
    },
    { connection, concurrency: 2 }
  );
  worker.on("failed", (job, err) => log.error("Workbooks V2 run job failed", err, { runId: job?.data?.runId, workspaceId: job?.data?.workspaceId }));
  const sweepQueue = new Queue(SWEEP_QUEUE, { connection });
  await sweepQueue.upsertJobScheduler("workbook-v2-run-sweep-all", { every: SWEEP_EVERY_MS }, { name: "sweep", data: {}, opts: { removeOnComplete: 10, removeOnFail: 10 } });
  const sweeper = new Worker(
    SWEEP_QUEUE,
    async () => {
      const requeued = await withSpan("workbook-v2-run.sweep", () => sweepWorkbookV2Runs(deps, queue));
      if (requeued) log.info("Workbooks V2 run sweep", { requeued });
    },
    { connection, concurrency: 1 }
  );
  sweeper.on("failed", (_job, err) => log.error("Workbooks V2 run sweep failed", err));
  log.info("Workbooks V2 run worker started", { queue: WORKBOOK_V2_RUN_QUEUE });
  return async () => {
    await worker.close();
    await sweeper.close();
    await sweepQueue.close();
    await closeWorkbookV2RunQueue();
  };
}

export async function startWorkbookRunWorker(config: Env): Promise<() => Promise<void>> {
  if (!config.DATABASE_URL) {
    log.warn("Workbook run worker not started — DATABASE_URL not set");
    return async () => {};
  }

  if (!(await isRedisAvailable(config))) {
    log.warn("Workbook run worker not started — Redis unavailable");
    return async () => {};
  }

  const { db, sql } = createDb(config.DATABASE_URL);

  const worker = new Worker<WorkbookRunJobPayload>(
    WORKBOOK_RUN_QUEUE,
    async (job) => {
      const { runId, workspaceId } = job.data;
      log.info("Processing workbook run job", { runId, workspaceId, attempt: job.attemptsMade });
      await withSpan("workbook-run.worker.process", () =>
        runWorkbookRunJob(db, config, runId, workspaceId)
      );
    },
    {
      connection: redisBullMqConnection(config.REDIS_URL),
      concurrency: 2,
    }
  );

  worker.on("failed", (job, err) => {
    log.error("Workbook run job failed in worker", err, {
      runId: job?.data?.runId,
      workspaceId: job?.data?.workspaceId,
    });
  });

  log.info("Workbook run worker started", { queue: WORKBOOK_RUN_QUEUE });
  const stopV2 = await startWorkbookV2RunWorker(config, db);

  return async () => {
    await stopV2();
    await worker.close();
    await sql.end();
  };
}

async function main() {
  const config = loadEnv();
  const stop = await startWorkbookRunWorker(config);
  const shutdown = async () => {
    await stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isMain =
  process.argv[1]?.includes("workbook-run.worker") ||
  process.env.WORKBOOK_RUN_WORKER_STANDALONE === "true";

if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
