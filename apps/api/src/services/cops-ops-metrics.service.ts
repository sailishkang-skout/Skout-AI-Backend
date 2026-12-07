import { sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { FEED_SINK } from "./cops-analytics-feed.service.js";

/**
 * COPS-07 operational metrics for dashboards and alerts (Bible p.89): outbox lag, dead-lettered
 * events, provisioning latency against the 2-minute target, payment webhook latency and outcomes,
 * follow-up steps stuck in `executing`, and the COPS-13 analytics feed (lag behind the outbox and
 * the last sink error), and Workbooks V2 (WB2-116): run, import and export failures, queue lag, stuck rows, find rates
 * and open credit-reconciliation findings. Scoped to one workspace for the admin page, or
 * platform-wide (workspaceId null) for the scheduled report that monitors read. Thresholds match
 * docs/runbooks/cops-platform.md and docs/ops/cops-alerts.md.
 */
export type MetricStatus = "ok" | "warn" | "critical";

export interface OpsMetric {
  key: string;
  label: string;
  value: number | null;
  unit: "seconds" | "count" | "ms" | "percent";
  warn_at: number | null;
  critical_at: number | null;
  status: MetricStatus;
  runbook: string;
}

export const PROVISIONING_TARGET_MS = 120_000;
export const STUCK_STEP_MINUTES = 15;

/** Higher is worse unless `lowerIsWorse`. A null value (nothing to measure) is ok. */
export function metricStatus(value: number | null, warnAt: number | null, criticalAt: number | null, lowerIsWorse = false): MetricStatus {
  if (value == null) return "ok";
  const beyond = (limit: number | null) => limit != null && (lowerIsWorse ? value < limit : value >= limit);
  return beyond(criticalAt) ? "critical" : beyond(warnAt) ? "warn" : "ok";
}

function metric(key: string, label: string, value: number | null, unit: OpsMetric["unit"], warnAt: number | null, criticalAt: number | null, runbook: string, lowerIsWorse = false): OpsMetric {
  return { key, label, value, unit, warn_at: warnAt, critical_at: criticalAt, status: metricStatus(value, warnAt, criticalAt, lowerIsWorse), runbook };
}

const one = async <T>(db: Db, query: ReturnType<typeof sql>) => ((await db.execute(query)) as unknown as T[])[0] as T;

/** `feedSink` names the analytics feed checkpoint (tests use their own). */
export async function loadOpsMetrics(db: Db, workspaceId: string | null, opts: { feedSink?: string } = {}): Promise<{ generated_at: string; metrics: OpsMetric[] }> {
  /** One tenant, or every tenant for the platform-wide report. */
  const scope = (column: string) => (workspaceId ? sql`${sql.raw(column)} = ${workspaceId}` : sql`true`);

  const outbox = await one<{ pending: number; oldest_seconds: number | null; dead: number }>(
    db,
    sql`select
          count(*) filter (where published_at is null and dead_lettered_at is null)::int as pending,
          extract(epoch from now() - min(created_at) filter (where published_at is null and dead_lettered_at is null))::int as oldest_seconds,
          count(*) filter (where dead_lettered_at is not null)::int as dead
        from cops_outbox where ${scope("tenant_id")}`
  );
  const prov = await one<{ total: number; failed: number; p50: number | null; p95: number | null; within: number | null }>(
    db,
    sql`select
          count(*)::int as total,
          count(*) filter (where status = 'failed')::int as failed,
          (percentile_cont(0.5) within group (order by duration_ms) filter (where duration_ms is not null))::int as p50,
          (percentile_cont(0.95) within group (order by duration_ms) filter (where duration_ms is not null))::int as p95,
          (100.0 * count(*) filter (where duration_ms <= ${PROVISIONING_TARGET_MS}) / nullif(count(*) filter (where duration_ms is not null), 0))::int as within
        from cops_provisionings where ${scope("workspace_id")} and created_at > now() - interval '30 days'`
  );
  // Latency is provider send time to our receipt; processing is receipt to the applied outcome.
  // Unmatched events have no workspace, so they only count in the platform-wide report.
  const webhooks = await one<{ total: number; rejected: number; latency_p95: number | null; processing_p95: number | null }>(
    db,
    sql`select
          count(*)::int as total,
          count(*) filter (where outcome in ('unmatched', 'received'))::int as rejected,
          (percentile_cont(0.95) within group (order by greatest(0, extract(epoch from received_at - provider_created_at)))
             filter (where provider_created_at is not null))::int as latency_p95,
          (percentile_cont(0.95) within group (order by extract(epoch from processed_at - received_at) * 1000)
             filter (where processed_at is not null))::int as processing_p95
        from payment_provider_events where ${scope("workspace_id")} and received_at > now() - interval '24 hours'`
  );
  const steps = await one<{ stuck: number; failed: number }>(
    db,
    sql`select
          count(*) filter (where s.status = 'executing' and coalesce(s.executed_at, s.scheduled_at) < now() - make_interval(mins => ${STUCK_STEP_MINUTES}))::int as stuck,
          count(*) filter (where s.status = 'failed' and coalesce(s.executed_at, s.scheduled_at) > now() - interval '24 hours')::int as failed
        from sequence_enrollment_steps s
        join sequence_enrollments e on e.id = s.enrollment_id
        where ${scope("e.workspace_id")}`
  );

  // COPS-13 analytics feed. The checkpoint is one per sink (platform-wide); the lag is the age of
  // the oldest published event of this scope still behind it. No checkpoint row: the feed has never
  // run (off, no PostHog key), so there is nothing to measure.
  const feed = await one<{ lag_seconds: number | null; failing: number | null }>(
    db,
    sql`select
          (select extract(epoch from now() - min(o.published_at))::int from cops_outbox o
            where o.published_at is not null and ${scope("o.tenant_id")}
              and (c.last_created_at is null or (date_trunc('milliseconds', o.published_at), o.id) > (c.last_created_at, c.last_event_id))) as lag_seconds,
          (case when c.last_error is null then 0 else 1 end)::int as failing
        from cops_analytics_feed_checkpoints c where c.sink = ${opts.feedSink ?? FEED_SINK}`
  );

  // Workbooks V2 (WB2-116). Failures and find rates are over the last 24 hours; "queued" is how long the oldest queued
  // run has waited, and "stuck" counts rows of running runs that have waited on a provider for over 15 minutes.
  const wb = await one<{ finished: number; failed: number; queued_seconds: number | null; stuck_rows: number; stalled_runs: number; imports_failed: number; exports_failed: number }>(
    db,
    sql`select
          (select count(*) from workbook_runs r join workbooks w on w.id = r.workbook_id
            where ${scope("w.workspace_id")} and r.finished_at > now() - interval '24 hours')::int as finished,
          (select count(*) from workbook_runs r join workbooks w on w.id = r.workbook_id
            where ${scope("w.workspace_id")} and r.status = 'failed' and r.finished_at > now() - interval '24 hours')::int as failed,
          (select extract(epoch from now() - min(r.created_at))::int from workbook_runs r join workbooks w on w.id = r.workbook_id
            where ${scope("w.workspace_id")} and r.status = 'queued') as queued_seconds,
          (select count(*) from workbook_run_rows rr join workbook_runs r on r.id = rr.run_id join workbooks w on w.id = r.workbook_id
            where ${scope("w.workspace_id")} and r.status = 'running' and rr.status in ('calling', 'answered')
              and rr.updated_at < now() - interval '15 minutes')::int as stuck_rows,
          (select count(*) from workbook_runs r join workbooks w on w.id = r.workbook_id
            where ${scope("w.workspace_id")} and r.status = 'running' and r.updated_at < now() - interval '15 minutes'
              and not exists (select 1 from workbook_run_rows rr where rr.run_id = r.id and rr.status <> 'done' and rr.not_before > now()))::int as stalled_runs,
          (select count(*) from workbook_imports i join workbooks w on w.id = i.workbook_id
            where ${scope("w.workspace_id")} and i.status = 'failed' and i.finished_at > now() - interval '24 hours')::int as imports_failed,
          (select count(*) from workbook_exports e join workbooks w on w.id = e.workbook_id
            where ${scope("w.workspace_id")} and e.status = 'failed' and coalesce(e.finished_at, e.updated_at) > now() - interval '24 hours')::int as exports_failed`
  );
  // found ÷ (found + not found + error), by what the column finds. Rows skipped or needing input were never looked up.
  const rates = (await db.execute(
    sql`select c.operation,
          sum(coalesce((r.counts->>'found')::int, 0))::int as found,
          sum(coalesce((r.counts->>'found')::int, 0) + coalesce((r.counts->>'not_found')::int, 0) + coalesce((r.counts->>'error')::int, 0))::int as looked_up
        from workbook_runs r
        join workbooks w on w.id = r.workbook_id
        join workbook_columns c on c.workbook_id = r.workbook_id and c.id = r.column_id
        where ${scope("w.workspace_id")} and r.finished_at > now() - interval '24 hours'
          and c.operation in ('find_email', 'find_phone', 'company_data')
        group by c.operation`
  )) as unknown as Array<{ operation: string; found: number; looked_up: number }>;
  const rate = (operation: string) => {
    const row = rates.find((r) => r.operation === operation);
    return row && row.looked_up > 0 ? Math.round((100 * row.found) / row.looked_up) : null;
  };
  // The nightly reconciliation (WB2-111) covers every workspace, so it is only read for the platform-wide report. Its
  // age is reported too: a reconciliation that stops running would otherwise keep showing its last, clean count.
  const reconciliation = workspaceId
    ? null
    : await one<{ open: number | null; age_seconds: number }>(
        db,
        sql`select (summary->>'open')::int as open, greatest(0, extract(epoch from now() - started_at))::int as age_seconds
              from credit_reconciliation_runs where summary is not null order by started_at desc limit 1`
      );

  const platform = "docs/runbooks/cops-platform.md";
  const commercial = "docs/runbooks/cops-commercial-credits.md";
  const onboarding = "docs/runbooks/cops-onboarding.md#a-step-is-stuck-in-executing";
  const analytics = "docs/runbooks/cops-analytics-ai.md";
  const wbRunbook = "docs/runbooks/workbooks-v2-operations.md";
  return {
    generated_at: new Date().toISOString(),
    metrics: [
      metric("outbox_lag_seconds", "Outbox lag (oldest unpublished event)", outbox.oldest_seconds, "seconds", 60, 300, `${platform}#1-outbox-lag-or-stuck-relay`),
      metric("outbox_pending", "Events waiting to publish", outbox.pending, "count", 500, 5000, `${platform}#1-outbox-lag-or-stuck-relay`),
      metric("outbox_dead_lettered", "Dead-lettered events", outbox.dead, "count", 1, 10, `${platform}#2-replay-dead-lettered-events`),
      metric("provisioning_p95_ms", "Provisioning latency p95 (30 days)", prov.p95, "ms", PROVISIONING_TARGET_MS, PROVISIONING_TARGET_MS * 2, `${commercial}#provisioning-is-slow-or-failed`),
      metric("provisioning_within_target_pct", "Provisionings within 2 minutes (30 days)", prov.within, "percent", 95, 80, `${commercial}#provisioning-is-slow-or-failed`, true),
      metric("provisioning_failed", "Failed provisionings (30 days)", prov.failed, "count", 1, 5, `${commercial}#provisioning-is-slow-or-failed`),
      metric("payment_webhooks_24h", "Payment webhooks received (24 hours)", webhooks.total, "count", null, null, `${commercial}#reconcile-a-payment`),
      metric("payment_webhooks_rejected_24h", "Payment webhooks not applied (24 hours)", webhooks.rejected, "count", 1, 10, `${commercial}#reconcile-a-payment`),
      metric("payment_webhook_latency_p95_seconds", "Payment webhook latency p95, provider to receipt (24 hours)", webhooks.latency_p95, "seconds", 60, 300, `${commercial}#reconcile-a-payment`),
      metric("payment_webhook_processing_p95_ms", "Payment webhook processing p95 (24 hours)", webhooks.processing_p95, "ms", 2000, 10_000, `${commercial}#reconcile-a-payment`),
      metric("workflow_steps_stuck", `Follow-up steps executing for over ${STUCK_STEP_MINUTES} minutes`, steps.stuck, "count", 1, 10, onboarding),
      metric("workflow_steps_failed_24h", "Follow-up steps failed (24 hours)", steps.failed, "count", 5, 25, onboarding),
      metric("workbook_runs_failed_24h", "Workbook runs that failed (24 hours)", wb.failed, "count", 1, 10, `${wbRunbook}#run-failures-and-queue-lag`),
      metric("workbook_run_failure_pct_24h", "Share of finished workbook runs that failed (24 hours)", wb.finished > 0 ? Math.round((100 * wb.failed) / wb.finished) : null, "percent", 10, 25, `${wbRunbook}#run-failures-and-queue-lag`),
      metric("workbook_queue_oldest_seconds", "Oldest workbook run waiting to start", wb.queued_seconds, "seconds", 300, 1800, `${wbRunbook}#run-failures-and-queue-lag`),
      metric("workbook_rows_stuck", "Workbook rows waiting on a provider for over 15 minutes", wb.stuck_rows, "count", 1, 100, `${wbRunbook}#run-failures-and-queue-lag`),
      // No thresholds until they are approved; proposals are in the operations runbook.
      metric("workbook_runs_stalled", "Running workbook runs nothing has worked on for over 15 minutes", wb.stalled_runs, "count", null, null, `${wbRunbook}#run-failures-and-queue-lag`),
      metric("workbook_imports_failed_24h", "Workbook imports that failed (24 hours)", wb.imports_failed, "count", 1, 10, `${wbRunbook}#import-and-export-failures`),
      metric("workbook_exports_failed_24h", "Workbook exports that failed (24 hours)", wb.exports_failed, "count", 1, 10, `${wbRunbook}#import-and-export-failures`),
      metric("workbook_find_rate_email_pct_24h", "Find work email rate (24 hours)", rate("find_email"), "percent", null, null, `${wbRunbook}#find-rates`),
      metric("workbook_find_rate_phone_pct_24h", "Find phone rate (24 hours)", rate("find_phone"), "percent", null, null, `${wbRunbook}#find-rates`),
      metric("workbook_find_rate_company_pct_24h", "Company data match rate (24 hours)", rate("company_data"), "percent", null, null, `${wbRunbook}#find-rates`),
      metric("workbook_reconciliation_open", "Open workbook credit mismatches (last nightly run)", reconciliation?.open ?? null, "count", null, 1, `${wbRunbook}#billing-mismatch`),
      metric("workbook_reconciliation_age_seconds", "Time since the last recorded credit reconciliation", reconciliation?.age_seconds ?? null, "seconds", null, null, `${wbRunbook}#billing-mismatch`),
      metric("analytics_feed_lag_seconds", "Analytics feed lag (oldest event not yet sent)", feed?.lag_seconds ?? null, "seconds", 900, 3600, `${analytics}#the-feed-is-behind-or-failing`),
      metric("analytics_feed_failing", "Analytics feed last batch failed", feed?.failing ?? null, "count", 1, null, `${analytics}#the-feed-is-behind-or-failing`),
    ],
  };
}

interface MetricLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/**
 * Writes the platform-wide metrics as one structured log line each, at info / warn / error by
 * status. Log-based monitors alert on these lines (docs/ops/cops-monitors.json), so alerting needs
 * no metrics agent. Returns the metrics that are not ok.
 */
export async function reportPlatformOpsMetrics(db: Db, log: MetricLogger): Promise<OpsMetric[]> {
  const { metrics } = await loadOpsMetrics(db, null);
  for (const m of metrics) {
    const fields = { cops_metric: m.key, value: m.value, unit: m.unit, metric_status: m.status, warn_at: m.warn_at, critical_at: m.critical_at, runbook: m.runbook };
    if (m.status === "critical") log.error("cops ops metric critical", fields);
    else if (m.status === "warn") log.warn("cops ops metric warning", fields);
    else log.info("cops ops metric", fields);
  }
  return metrics.filter((m) => m.status !== "ok");
}
