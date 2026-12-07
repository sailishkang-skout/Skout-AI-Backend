import { Worker, Queue } from "bullmq";
import { createDb, NIGHTLY_TRIGGERS, reconcileCreditLedger, schema, WORKBOOK_PROBLEMS, type Db } from "@skout/db";
import { and, gte, inArray, lt } from "drizzle-orm";
import { createLogger, withSpan } from "@skout/observability";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import { alertWorkbookMismatches } from "../services/workbook-reconciliation-alert.service.js";
import { openWorkbookHolds } from "../services/workbook-credit-holds.js";
import { alertFields } from "../services/public-api-metrics.service.js";

const log = createLogger("credit-reconciliation.worker");

const QUEUE_NAME = "credit-reconciliation";
/** Daily at 03:15 UTC. */
const CRON = "15 3 * * *";
const DUE = { hour: 3, minute: 15 };
const CATCH_UP = "credit-reconciliation-catch-up";

/**
 * When today's nightly run was due, if that time has passed and no nightly run has been recorded since. A server that is
 * off at 03:15 UTC gets nothing from the scheduler on starting: the missed occurrence is dropped, not made up. Only the
 * current day can be made up; a day on which nothing ran at all stays a missing day.
 */
export async function missedNightlyRun(db: Db, now: Date = new Date()): Promise<Date | null> {
  const due = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), DUE.hour, DUE.minute));
  if (now < due) return null;
  const runs = schema.creditReconciliationRuns;
  const [done] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(inArray(runs.triggeredBy, NIGHTLY_TRIGGERS), gte(runs.startedAt, due), lt(runs.startedAt, new Date(due.getTime() + 86_400_000))))
    .limit(1);
  return done ? null : due;
}

/** Queues one catch-up run if today's nightly run was missed. Several instances starting together queue one. */
export async function queueMissedRun(db: Db, queue: Pick<Queue, "add">, now: Date = new Date()): Promise<boolean> {
  const due = await missedNightlyRun(db, now);
  if (!due) return false;
  log.warn("today's nightly credit reconciliation did not run; queuing it now", { dueAt: due.toISOString() });
  await queue.add(CATCH_UP, {}, { jobId: `${CATCH_UP}-${due.toISOString().slice(0, 10)}`, attempts: 5, backoff: { type: "exponential", delay: 60_000 }, removeOnComplete: true, removeOnFail: true });
  return true;
}

/**
 * COPS-04 daily ledger reconciliation (Bible p.40). Compares every wallet balance with the sum of its
 * append-only ledger and the last balance_after, records the run in credit_reconciliation_runs and
 * logs each mismatch as an error for alerting. It never changes a wallet: a mismatch is corrected by
 * a person with a compensating adjustment (runbook: correct credit ledger via compensating entry).
 */
/** Findings logged one by one; the rest are in the recorded run. */
const LOGGED = 100;

export async function runCreditReconciliation(db: Db, triggeredBy = "schedule", config?: Env) {
  // Null where runs may not hold credits: the record then says no holds were checked.
  const report = await reconcileCreditLedger(db, {
    record: true,
    triggeredBy,
    openWorkbookHolds: config ? await openWorkbookHolds(db, config.NODE_ENV, config.WORKBOOK_CREDIT_HOLDS) : null,
  });
  for (const m of report.mismatches) {
    log.error("credit ledger mismatch", undefined, alertFields("reconciliation_mismatch", { ...m, runId: report.runId }));
  }
  // PAPI-035: public API holds, charges and keys. Each one is an alert, like a wallet mismatch.
  for (const m of report.apiMismatches) {
    log.error("public API credit mismatch", undefined, alertFields("reconciliation_mismatch", { ...m, runId: report.runId }));
  }
  // WB2-111: workbook runs, charges and holds. Open findings are alerts; ones already corrected are only reported.
  const open = report.workbookFindings.filter((f) => f.status === "open");
  for (const finding of open.slice(0, LOGGED)) {
    log.error("workbook credit mismatch", { ...finding, meaning: WORKBOOK_PROBLEMS[finding.problem], runId: finding.run_id, reconciliationRunId: report.runId });
  }
  log.info("workbook credit reconciliation summary", { ...report.workbookSummary, reconciliationRunId: report.runId });
  if (config && open.length) {
    // The record and the logs are written already: an alert that can't be delivered must not fail the run.
    await alertWorkbookMismatches(db, config, report.workbookSummary, report.runId!).catch((error) => log.error("could not alert about workbook credit mismatches", { reconciliationRunId: report.runId, error: error instanceof Error ? error.name : "unknown" }));
  }
  log.info("credit reconciliation finished", {
    runId: report.runId,
    walletsChecked: report.walletsChecked,
    mismatches: report.mismatches.length,
    apiMismatches: report.apiMismatches.length,
    workbookMismatches: open.length,
  });
  return report;
}

export async function startCreditReconciliationWorker(config: Env) {
  if (!config.DATABASE_URL) {
    log.warn("DATABASE_URL not set — credit reconciliation worker disabled");
    return () => Promise.resolve();
  }
  if (!(await isRedisAvailable(config))) {
    log.warn("Redis unavailable — credit reconciliation worker disabled");
    return () => Promise.resolve();
  }
  const connection = redisBullMqConnection(config.REDIS_URL);
  const queue = new Queue(QUEUE_NAME, { connection });
  await queue.upsertJobScheduler("credit-reconciliation-daily", { pattern: CRON }, { name: "credit-reconciliation-daily", data: {} });
  const { db } = createDb(config.DATABASE_URL);
  const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      await withSpan("credit-reconciliation.tick", async () => {
        const catchUp = job.name === CATCH_UP;
        // The scheduled run, or another instance's catch-up, may have run since this one was queued.
        if (catchUp && !(await missedNightlyRun(db))) return;
        await runCreditReconciliation(db, catchUp ? "catch_up" : "schedule", config);
      });
    },
    { connection, concurrency: 1 }
  );
  worker.on("failed", (job, err) => log.error("Credit reconciliation job failed", { jobId: job?.id, err }));
  // Never holds up or fails the start: the next start, or the next night, tries again.
  await queueMissedRun(db, queue).catch((error) => log.error("could not check for a missed credit reconciliation", { error: error instanceof Error ? error.name : "unknown" }));
  log.info(`Credit reconciliation worker started (cron: ${CRON})`);
  return async () => {
    await worker.close();
    await queue.close();
  };
}
