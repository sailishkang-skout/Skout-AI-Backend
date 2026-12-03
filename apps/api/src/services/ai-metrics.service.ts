import { and, gte, inArray, sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema } from "@skout/db";
import { LLM_PURPOSES } from "./llm-gateway.js";

const { approvalRequests, llmCalls, skoutEvents } = schema;

const CACHE_MS = 30_000;
const LLM_WINDOW_MS = 15 * 60 * 1000;
let cached: { at: number; body: string } | null = null;

export interface AiMetricsSnapshot {
  outboxWaiting: number;
  outboxOldestWaitingSeconds: number;
  llmCalls15m: number;
  llmErrors15m: number;
  llmP95LatencyMs15m: number;
  approvalsPending: number;
  approvalsOldestPendingSeconds: number;
}

const n = (v: unknown) => (v == null ? 0 : Number(v));

/**
 * Review §12.3 / F-21 — platform-wide AI-layer gauges for the SLO dashboard: event-outbox lag
 * (the spine's freshness), LLM error rate and latency over the last 15 minutes, and how long
 * approvals wait. Totals only, no workspace label, so the scrape has fixed cardinality and no
 * tenant data. Dead-lettered events are left to the per-workspace ops report (no index makes a
 * platform-wide count cheap). Each query uses an index: the partial unpublished-events index, llm_calls
 * (purpose, created_at), approval_requests (status, expires_at).
 */
export async function aiMetricsSnapshot(db: Db, now = new Date()): Promise<AiMetricsSnapshot> {
  const [outbox, llm, approvals] = await Promise.all([
    db
      .select({
        waiting: sql<string>`count(*)`,
        oldest: sql<string>`coalesce(extract(epoch from now() - min(${skoutEvents.createdAt})), 0)`,
      })
      .from(skoutEvents)
      .where(sql`${skoutEvents.publishedAt} is null and ${skoutEvents.deadLetteredAt} is null`),
    db
      .select({
        calls: sql<string>`count(*)`,
        errors: sql<string>`count(*) filter (where ${llmCalls.status} <> 'ok')`,
        p95: sql<string>`coalesce(percentile_cont(0.95) within group (order by ${llmCalls.latencyMs}), 0)`,
      })
      .from(llmCalls)
      .where(and(inArray(llmCalls.purpose, [...LLM_PURPOSES]), gte(llmCalls.createdAt, new Date(now.getTime() - LLM_WINDOW_MS)))),
    db
      .select({
        pending: sql<string>`count(*)`,
        oldest: sql<string>`coalesce(extract(epoch from now() - min(${approvalRequests.createdAt})), 0)`,
      })
      .from(approvalRequests)
      .where(sql`${approvalRequests.status} = 'pending'`),
  ]);
  return {
    outboxWaiting: n(outbox[0]?.waiting),
    outboxOldestWaitingSeconds: Math.round(n(outbox[0]?.oldest)),
    llmCalls15m: n(llm[0]?.calls),
    llmErrors15m: n(llm[0]?.errors),
    llmP95LatencyMs15m: Math.round(n(llm[0]?.p95)),
    approvalsPending: n(approvals[0]?.pending),
    approvalsOldestPendingSeconds: Math.round(n(approvals[0]?.oldest)),
  };
}

const GAUGES: Array<[keyof AiMetricsSnapshot, string, string]> = [
  ["outboxWaiting", "skout_ai_outbox_waiting", "Events in the outbox not yet published"],
  ["outboxOldestWaitingSeconds", "skout_ai_outbox_oldest_waiting_seconds", "Age of the oldest unpublished event (spine lag)"],
  ["llmCalls15m", "skout_ai_llm_calls_15m", "LLM calls in the last 15 minutes"],
  ["llmErrors15m", "skout_ai_llm_errors_15m", "LLM calls that failed in the last 15 minutes"],
  ["llmP95LatencyMs15m", "skout_ai_llm_latency_p95_ms_15m", "p95 LLM call latency over the last 15 minutes"],
  ["approvalsPending", "skout_ai_approvals_pending", "Approval requests waiting for a person"],
  ["approvalsOldestPendingSeconds", "skout_ai_approvals_oldest_pending_seconds", "Age of the oldest pending approval request"],
];

export function formatAiMetricsPrometheus(s: AiMetricsSnapshot): string {
  return GAUGES.flatMap(([key, name, help]) => [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${s[key]}`]).join("\n");
}

const UP = (v: 0 | 1) => `# HELP skout_ai_metrics_up 1 if AI-layer metrics could be read\n# TYPE skout_ai_metrics_up gauge\nskout_ai_metrics_up ${v}`;

/** Never throws: the scrape must not fail because one section could not be read. Cached for 30s. */
export async function aiMetricsPrometheus(db: Db | null | undefined, now = Date.now()): Promise<string> {
  if (!db) return "";
  if (cached && now - cached.at < CACHE_MS) return cached.body;
  try {
    const body = `${formatAiMetricsPrometheus(await aiMetricsSnapshot(db, new Date(now)))}\n${UP(1)}`;
    cached = { at: now, body };
    return body;
  } catch {
    return UP(0);
  }
}

/** Test hook. */
export function resetAiMetricsCache(): void {
  cached = null;
}
