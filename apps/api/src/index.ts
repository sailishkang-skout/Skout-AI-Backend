import "./instrument.js";
import { initRootLogger, initSentry } from "@skout/observability";
import { loadEnv } from "./config/env.js";
import { ensureClickHouseSchema } from "./lib/clickhouse.js";
import { buildApp } from "./app.js";
import { startCrmExportWorker } from "./workers/crm-export.worker.js";
import { startListScoreWorker } from "./workers/list-score.worker.js";
import { startListEnrichWorker } from "./workers/list-enrich.worker.js";
import { startPublicApiJobsWorker } from "./workers/public-api-jobs.worker.js";
import { startWorkspaceRescoreWorker } from "./workers/workspace-rescore.worker.js";
import { startSequenceEnrollmentWorker } from "./workers/sequence-enrollment.worker.js";
import { startAutomationRunWorker } from "./workers/automation-run.worker.js";
import { startDexterOrchestratorWorker } from "./workers/dexter-orchestrator.worker.js";
import { startImapPollWorker } from "./workers/imap-poll.worker.js";
import { startReplyTagWorker } from "./workers/reply-tag.worker.js";
import { startBlacklistMonitorWorker } from "./workers/blacklist-monitor.worker.js";
import { startWarmupRampWorker } from "./workers/warmup-ramp.worker.js";
import { startWebhookDeliveryWorker } from "./workers/webhook-delivery.worker.js";
import { startSmartListRefreshWorker } from "./workers/smart-list-refresh.worker.js";
import { startSmartListRefreshSweepWorker } from "./workers/smart-list-refresh-sweep.worker.js";
import { startReminderSweepWorker } from "./workers/reminder-sweep.worker.js";
import { startSignalAlertSweepWorker } from "./workers/signal-alert-sweep.worker.js";
import { startSignalActivationSweepWorker } from "./workers/signal-activation-sweep.worker.js";
import { startAlertDigestSweepWorker } from "./workers/alert-digest-sweep.worker.js";
import { startCopsOutboxRelayWorker } from "./workers/cops-outbox-relay.worker.js";
import { startSkoutEventRelayWorker } from "./workers/skout-event-relay.worker.js";
import { startRiskDecaySweepWorker } from "./workers/risk-decay-sweep.worker.js";
import { startDealRiskSweepWorker } from "./workers/deal-risk-sweep.worker.js";
import { startLearningProposalsWorker } from "./workers/learning-proposals.worker.js";
import { startAiRetentionWorker } from "./workers/ai-retention.worker.js";
import { startCreditReconciliationWorker } from "./workers/credit-reconciliation.worker.js";
import { startPublicApiMaintenanceWorker } from "./workers/public-api-maintenance.worker.js";
import { startPublicApiKeyExpiryWorker } from "./workers/public-api-key-expiry.worker.js";
import { startApiSpikeAlertWorker } from "./workers/api-spike-alert.worker.js";
import { startPublicApiMetricsWorker } from "./workers/public-api-metrics.worker.js";
import { startCreditHoldSweeperWorker } from "./workers/credit-hold-sweeper.worker.js";
import { startCopsOnboardingEvaluatorWorker } from "./workers/cops-onboarding-evaluator.worker.js";
import { startRetentionSignalsSweepWorker } from "./workers/retention-signals-sweep.worker.js";
import { startEnrichmentEvidenceRetentionWorker } from "./workers/enrichment-evidence-retention.worker.js";
import { startAccountDeletionWorker } from "./workers/account-deletion.worker.js";
import { startEnrichmentProviderJobWorker } from "./workers/enrichment-provider-job.worker.js";
import { startEnrichmentOpsWorker } from "./workers/enrichment-ops.worker.js";
import { startCaptureAutoWorker } from "./workers/capture-auto.worker.js";
import { describeRelease } from "./services/enrichment/release-gate.js";
import { startWorkbookRunWorker } from "./workers/workbook-run.worker.js";
import { startWorkbookImportWorker } from "./workers/workbook-import.worker.js";
import { startWorkbookExportWorker } from "./workers/workbook-export.worker.js";
import { startLegacyConversionWorker } from "./workers/legacy-workbook-conversion.worker.js";
import { startReportDeliverySweepWorker } from "./workers/report-delivery-sweep.worker.js";
import { startIdentityMergeDiscoveryWorker } from "./workers/identity-merge-discovery.worker.js";
import { startDexterEventWorker } from "./workers/dexter-event.worker.js";
import { startBounceAnomalySweepWorker } from "./workers/bounce-anomaly-sweep.worker.js";
import { startCrmOutboundWriteWorker } from "./workers/crm-outbound-write.worker.js";
import { startCrmSyncPollWorker } from "./workers/crm-sync-poll.worker.js";
import { startGtmLearningSweepWorker } from "./workers/gtm-learning-sweep.worker.js";

/**
 * R20 — a workers-only process: no API routes, just a health endpoint for the container check,
 * and the LLM gateway's metering database (which buildApp would otherwise set up).
 */
async function runWorkersOnly(config: ReturnType<typeof loadEnv>, stopWorkers: () => Promise<void>) {
  const { default: Fastify } = await import("fastify");
  const { createDb } = await import("@skout/db");
  const { setLlmGatewayDb } = await import("./services/llm-gateway.js");
  const database = config.DATABASE_URL ? createDb(config.DATABASE_URL) : null;
  setLlmGatewayDb(database?.db ?? null);
  const health = Fastify({ logger: false });
  health.get("/api/v1/health", async () => ({ status: "ok", role: "workers" }));
  const shutdown = async () => {
    await stopWorkers();
    await health.close();
    await database?.sql.end();
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await health.listen({ port: config.PORT, host: config.HOST });
  console.log(`Skout workers running (role=workers, health on :${config.PORT})`);
}

async function main() {
  const config = loadEnv();

  void ensureClickHouseSchema(config);

  initRootLogger({
    service: config.SERVICE_NAME,
    level: config.LOG_LEVEL,
    environment: config.NODE_ENV,
    version: config.SERVICE_VERSION,
  });

  initSentry({
    dsn: config.SENTRY_DSN,
    service: config.SERVICE_NAME,
    environment: config.NODE_ENV,
    release: config.SERVICE_VERSION,
    tracesSampleRate: config.SENTRY_TRACES_SAMPLE_RATE,
  });

  // R20 (F-23) — which parts this process runs: "all" (default), "api" (HTTP only), or
  // "workers" (background workers only), so slow AI and sweep jobs need not share a process
  // with request handling.
  const role = config.SKOUT_PROCESS_ROLE;
  const workerStarters: Array<(c: typeof config) => Promise<() => Promise<void>>> = [
    startCrmExportWorker,
    startListScoreWorker,
    startListEnrichWorker,
    startPublicApiJobsWorker,
    startWorkspaceRescoreWorker,
    startSequenceEnrollmentWorker,
    startAutomationRunWorker,
    startDexterOrchestratorWorker,
    startImapPollWorker,
    startReplyTagWorker,
    startBlacklistMonitorWorker,
    startWarmupRampWorker,
    startWebhookDeliveryWorker,
    startSmartListRefreshWorker,
    startSmartListRefreshSweepWorker,
    startReminderSweepWorker,
    startSignalAlertSweepWorker,
    startSignalActivationSweepWorker,
    startAlertDigestSweepWorker,
    startRiskDecaySweepWorker,
    startDealRiskSweepWorker,
    startLearningProposalsWorker,
    startAiRetentionWorker,
    startCreditReconciliationWorker,
    startPublicApiMaintenanceWorker,
    startPublicApiKeyExpiryWorker,
    startApiSpikeAlertWorker,
    startPublicApiMetricsWorker,
    startCreditHoldSweeperWorker,
    startCopsOnboardingEvaluatorWorker,
    startRetentionSignalsSweepWorker,
    startEnrichmentEvidenceRetentionWorker,
    startAccountDeletionWorker,
    startEnrichmentProviderJobWorker,
    startEnrichmentOpsWorker,
    startCaptureAutoWorker,
    startWorkbookRunWorker,
    startWorkbookImportWorker,
    startWorkbookExportWorker,
    startLegacyConversionWorker,
    startReportDeliverySweepWorker,
    startIdentityMergeDiscoveryWorker,
    startDexterEventWorker,
    startCopsOutboxRelayWorker,
    startSkoutEventRelayWorker,
    startBounceAnomalySweepWorker,
    startCrmOutboundWriteWorker,
    startCrmSyncPollWorker,
    startGtmLearningSweepWorker,
  ];
  const workerStops: Array<() => Promise<void>> = [];
  if (role !== "api") {
    for (const start of workerStarters) workerStops.push(await start(config));
  }
  const stopWorkers = async () => {
    for (const stop of workerStops.reverse()) await stop();
  };

  if (role === "workers") {
    await runWorkersOnly(config, stopWorkers);
    return;
  }

  const app = await buildApp(config);

  if (app.db) {
    const { bootstrapAdmin } = await import("./services/bootstrap-admin.service.js");
    const outcome = await bootstrapAdmin(app.db, config);
    if (outcome === "created") app.log.info({ email: config.BOOTSTRAP_ADMIN_EMAIL }, "Bootstrap admin created; remove BOOTSTRAP_ADMIN_PASSWORD from the env");
    if (outcome === "rejected_policy") app.log.warn("BOOTSTRAP_ADMIN_PASSWORD does not meet the password policy; no admin created");
  }

  if (app.db && config.INTERNAL_WORKSPACE_ID) {
    // COPS-15 first rollout: current staff get Ops access once, so enforcing never locks them out.
    const { bootstrapOpsAccess } = await import("./services/ops-access.service.js");
    const granted = await bootstrapOpsAccess(app.db, config);
    if (granted > 0) app.log.info({ granted }, "COPS-15: first rollout gave Ops access to every internal workspace member");
  } else if (app.db && config.NODE_ENV === "production") {
    // Chain of trust: with nobody holding Ops access, no one can open CustomerOps or give it.
    const { anyOpsAccessHolder } = await import("./services/ops-access.service.js");
    if (!(await anyOpsAccessHolder(app.db))) {
      app.log.error("COPS-15: nobody holds Ops access yet, so nobody can use CustomerOps. Give one Skout Owner the 'Ops access' role once; after that they give it from People.");
    }
  }

  if (config.RBAC_ENFORCEMENT_ENABLED && app.db) {
    const { assertRbacBackfillReady } = await import("@skout/auth");
    const gate = await assertRbacBackfillReady(app.db);
    if (!gate.ready) {
      app.log.fatal(
        "RBAC_ENFORCEMENT_ENABLED=true but workspace_member_roles is empty — run pnpm --filter @skout/db backfill-rbac before enabling fail-closed RBAC"
      );
      process.exit(1);
    }
    app.log.info(
      gate.freshDatabase
        ? "RBAC fail-closed enforcement enabled (new database: the first provisioned member receives their role)"
        : "RBAC fail-closed enforcement enabled (backfill verified)"
    );
  }

  const shutdown = async () => {
    await stopWorkers();
    await app.close();
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  try {
    await app.listen({ port: config.PORT, host: config.HOST });
    const release = describeRelease(config);
    app.log[release.level]({ enrichmentRelease: release.state }, release.message);
    app.log.info(
      { host: config.HOST, port: config.PORT, service: config.SERVICE_NAME },
      "Skout API listening"
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EADDRINUSE") {
      app.log.error(
        { port: config.PORT },
        `Port ${config.PORT} is already in use — stop the other process and restart the API`
      );
    } else {
      app.log.error({ err }, "API failed to start");
    }
    process.exit(1);
  }
}

main();
