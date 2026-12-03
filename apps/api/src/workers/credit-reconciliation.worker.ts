import { Worker, Queue } from "bullmq";
import { createDb, reconcileCreditLedger, WORKBOOK_PROBLEMS, type Db } from "@skout/db";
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

/**
 * COPS-04 daily ledger reconciliation (Bible p.40). Compares every wallet balance with the sum of its
 * append-only ledger and the last balance_after, records the run in credit_reconciliation_runs and
 * logs each mismatch as an error for alerting. It never changes a wallet: a mismatch is corrected by
 * a person with a compensating adjustment (runbook: correct credit ledger via compensating entry).
 */
/** Findings logged one by one; the rest are in the recorded run. */
const LOGGED = 100;

export async function runCreditReconciliation(db: Db, triggeredBy = "schedule", config?: Env) {
  // Shared holds are really checked. The stand-in's are listed too, but the record says they were only the stand-in's.
  const report = await reconcileCreditLedger(db, {
    record: true,
    triggeredBy,
    openWorkbookHolds: config ? await openWorkbookHolds(db, config.NODE_ENV, config.WORKBOOK_CREDIT_HOLDS) : null,
    workbookHoldsFromStandIn: config?.WORKBOOK_CREDIT_HOLDS !== "shared",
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
    async () => {
      await withSpan("credit-reconciliation.tick", async () => {
        await runCreditReconciliation(db, "schedule", config);
      });
    },
    { connection, concurrency: 1 }
  );
  worker.on("failed", (job, err) => log.error("Credit reconciliation job failed", { jobId: job?.id, err }));
  log.info(`Credit reconciliation worker started (cron: ${CRON})`);
  return async () => {
    await worker.close();
    await queue.close();
  };
}
