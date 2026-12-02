import { and, gte, lt, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import type { SkoutLogger } from "@skout/observability";

const { apiRequestLog } = schema;

export const METRICS_WINDOW_MS = 5 * 60_000;
/** PRD §11: alert when the error rate is over 2% for 5 minutes. */
export const ERROR_RATE_ALERT = 0.02;
/** Below this many requests in the window one failure would be over 2%, so nothing is alerted. */
export const ERROR_RATE_MIN_REQUESTS = 20;
export const PUBLIC_API_ALERT_RUNBOOK = "docs/ops/public-api-alerts.md";

/**
 * Names of the public API alerts. Terraform (deploy/gcp/terraform/monitoring-public-api.tf) alerts on
 * any log line carrying one of these in `papi_alert`.
 */
export type PublicApiAlert = "error_rate" | "reconciliation_mismatch" | "spike";

/** The fields every public API alert line carries. Ids and counts only: never a key, email or IP. */
export function alertFields(
  alert: PublicApiAlert,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  return { ...fields, papi_alert: alert, runbook: PUBLIC_API_ALERT_RUNBOOK };
}

export interface EndpointMetrics {
  /** "POST /people/search": the route pattern, never the raw URL. "ALL" is every endpoint together. */
  endpoint: string;
  requests: number;
  /** 4xx: the caller's mistake, so it never alerts. */
  client_errors: number;
  /** 5xx: ours. */
  server_errors: number;
  error_rate: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  credits: number;
}

/** PAPI-114: rate, errors, latency and credits per endpoint for [from, to), from the request log. */
export async function endpointMetrics(
  db: Db,
  from: Date,
  to: Date,
): Promise<EndpointMetrics[]> {
  const name = sql<string>`case when grouping(${apiRequestLog.endpoint}) = 1 then 'ALL' else ${apiRequestLog.method} || ' ' || ${apiRequestLog.endpoint} end`;
  const pct = (p: number) =>
    sql<number>`coalesce(round(percentile_cont(${sql.raw(String(p))}) within group (order by ${apiRequestLog.latencyMs})), 0)::int`;
  const rows = await db
    .select({
      endpoint: name,
      requests: sql<number>`count(*)::int`,
      client_errors: sql<number>`count(*) filter (where ${apiRequestLog.statusCode} between 400 and 499)::int`,
      server_errors: sql<number>`count(*) filter (where ${apiRequestLog.statusCode} >= 500)::int`,
      p50_ms: pct(0.5),
      p95_ms: pct(0.95),
      p99_ms: pct(0.99),
      credits: sql<number>`coalesce(sum(${apiRequestLog.creditsCharged}), 0)::int`,
    })
    .from(apiRequestLog)
    .where(
      and(gte(apiRequestLog.createdAt, from), lt(apiRequestLog.createdAt, to)),
    )
    .groupBy(
      sql`grouping sets ((${apiRequestLog.method}, ${apiRequestLog.endpoint}), ())`,
    );
  return rows
    .map((r) => ({
      ...r,
      error_rate: r.requests ? r.server_errors / r.requests : 0,
    }))
    .sort((a, b) => b.requests - a.requests);
}

export function isErrorRateAlert(m: EndpointMetrics): boolean {
  return (
    m.requests >= ERROR_RATE_MIN_REQUESTS && m.error_rate > ERROR_RATE_ALERT
  );
}

/**
 * Writes one log line per endpoint (`papi_metric`) for the last 5 full minutes, and one error line
 * (`papi_alert`) per endpoint whose error rate is too high. Log-based metrics and alerts read these.
 */
export async function reportPublicApiMetrics(
  db: Db,
  log: Pick<SkoutLogger, "info" | "error">,
  now = new Date(),
): Promise<{ metrics: EndpointMetrics[]; alerts: EndpointMetrics[] }> {
  const to = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const from = new Date(to.getTime() - METRICS_WINDOW_MS);
  const metrics = await endpointMetrics(db, from, to);
  for (const m of metrics)
    log.info("public API endpoint metrics", {
      papi_metric: m.endpoint,
      ...m,
      window_start: from.toISOString(),
    });
  const alerts = metrics.filter(isErrorRateAlert);
  for (const m of alerts)
    log.error(
      "public API error rate is too high",
      undefined,
      alertFields("error_rate", { ...m, window_start: from.toISOString() }),
    );
  return { metrics, alerts };
}
