import { and, eq, gte, sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema } from "@skout/db";
import { aiFeatureLabel } from "./ai-data-processing.js";

const { approvalRequests, attentionItems, automationRunSteps, automationRuns, llmCalls, modelDecisionEvents, policyDecisions, skoutEvents } = schema;

const n = (v: unknown) => Number(v ?? 0);

/**
 * Phase F / review §12.3 — the AI operations view for one workspace: approvals and how long they
 * wait, policy outcomes (and what the kill switch or caps held), LLM cost by feature,
 * event-outbox health, attention-queue acceptance, automation outcomes and reply-tag acceptance.
 * Counts and timings only: no payloads, prompts or record contents.
 */
export async function getAiOpsReport(db: Db, workspaceId: string, since: Date) {
  const [approvals, approvalLatency, policies, llm, outbox, attentionOpen, attentionResolved, runs, unknownSteps, tags] = await Promise.all([
    db
      .select({ status: approvalRequests.status, kind: approvalRequests.kind, count: sql<string>`count(*)` })
      .from(approvalRequests)
      .where(and(eq(approvalRequests.workspaceId, workspaceId), gte(approvalRequests.createdAt, since)))
      .groupBy(approvalRequests.status, approvalRequests.kind),
    db
      .select({
        p50: sql<string>`percentile_cont(0.5) within group (order by extract(epoch from ${approvalRequests.decidedAt} - ${approvalRequests.createdAt}))`,
        p90: sql<string>`percentile_cont(0.9) within group (order by extract(epoch from ${approvalRequests.decidedAt} - ${approvalRequests.createdAt}))`,
      })
      .from(approvalRequests)
      .where(and(eq(approvalRequests.workspaceId, workspaceId), gte(approvalRequests.createdAt, since), sql`${approvalRequests.decidedAt} is not null`)),
    db
      .select({
        actionKey: policyDecisions.actionKey,
        outcome: policyDecisions.outcome,
        heldBy: sql<string | null>`${policyDecisions.detail}->>'held_by'`,
        count: sql<string>`count(*)`,
      })
      .from(policyDecisions)
      .where(and(eq(policyDecisions.workspaceId, workspaceId), gte(policyDecisions.createdAt, since)))
      .groupBy(policyDecisions.actionKey, policyDecisions.outcome, sql`${policyDecisions.detail}->>'held_by'`),
    db
      .select({
        purpose: llmCalls.purpose,
        calls: sql<string>`count(*)`,
        errors: sql<string>`count(*) filter (where ${llmCalls.status} <> 'ok')`,
        tokens: sql<string>`coalesce(sum(${llmCalls.promptTokens} + ${llmCalls.completionTokens}), 0)`,
        costUsd: sql<string>`coalesce(sum(${llmCalls.costUsd}), 0)`,
        p50LatencyMs: sql<string>`percentile_cont(0.5) within group (order by ${llmCalls.latencyMs})`,
      })
      .from(llmCalls)
      .where(and(eq(llmCalls.workspaceId, workspaceId), gte(llmCalls.createdAt, since)))
      .groupBy(llmCalls.purpose),
    db
      .select({
        waiting: sql<string>`count(*) filter (where ${skoutEvents.publishedAt} is null and ${skoutEvents.deadLetteredAt} is null)`,
        deadLettered: sql<string>`count(*) filter (where ${skoutEvents.deadLetteredAt} is not null)`,
        oldestWaitingSeconds: sql<string>`extract(epoch from now() - min(${skoutEvents.createdAt}) filter (where ${skoutEvents.publishedAt} is null and ${skoutEvents.deadLetteredAt} is null))`,
      })
      .from(skoutEvents)
      .where(eq(skoutEvents.workspaceId, workspaceId)),
    db
      .select({ reasonCode: attentionItems.reasonCode, count: sql<string>`count(*)` })
      .from(attentionItems)
      .where(and(eq(attentionItems.workspaceId, workspaceId), sql`${attentionItems.status} in ('open', 'snoozed')`))
      .groupBy(attentionItems.reasonCode),
    db
      .select({ status: attentionItems.status, count: sql<string>`count(*)` })
      .from(attentionItems)
      .where(and(eq(attentionItems.workspaceId, workspaceId), sql`${attentionItems.status} in ('done', 'dismissed')`, gte(attentionItems.resolvedAt, since)))
      .groupBy(attentionItems.status),
    db
      .select({ status: automationRuns.status, count: sql<string>`count(*)` })
      .from(automationRuns)
      .where(and(eq(automationRuns.workspaceId, workspaceId), eq(automationRuns.isSimulation, false), gte(automationRuns.createdAt, since)))
      .groupBy(automationRuns.status),
    db
      .select({ count: sql<string>`count(*)` })
      .from(automationRunSteps)
      .innerJoin(automationRuns, eq(automationRuns.id, automationRunSteps.automationRunId))
      .where(and(eq(automationRuns.workspaceId, workspaceId), eq(automationRunSteps.status, "outcome_unknown"), gte(automationRuns.createdAt, since))),
    db
      .select({ outcome: modelDecisionEvents.outcome, count: sql<string>`count(*)` })
      .from(modelDecisionEvents)
      .where(and(eq(modelDecisionEvents.workspaceId, workspaceId), eq(modelDecisionEvents.surface, "reply_classification"), gte(modelDecisionEvents.createdAt, since)))
      .groupBy(modelDecisionEvents.outcome),
  ]);

  const done = n(attentionResolved.find((r) => r.status === "done")?.count);
  const dismissed = n(attentionResolved.find((r) => r.status === "dismissed")?.count);
  const accepted = n(tags.find((r) => r.outcome === "accepted")?.count);
  const overridden = n(tags.find((r) => r.outcome === "overridden")?.count);
  const llmRows = llm.map((r) => ({ purpose: r.purpose, feature: aiFeatureLabel(r.purpose), calls: n(r.calls), errors: n(r.errors), tokens: n(r.tokens), costUsd: n(r.costUsd), p50LatencyMs: n(r.p50LatencyMs) }));

  return {
    since: since.toISOString(),
    approvals: {
      byStatus: approvals.map((r) => ({ status: r.status, kind: r.kind, count: n(r.count) })),
      decisionSeconds: { p50: approvalLatency[0]?.p50 == null ? null : n(approvalLatency[0].p50), p90: approvalLatency[0]?.p90 == null ? null : n(approvalLatency[0].p90) },
    },
    policy: policies.map((r) => ({ actionKey: r.actionKey, outcome: r.outcome, heldBy: r.heldBy, count: n(r.count) })),
    llm: {
      byFeature: llmRows.sort((a, b) => b.costUsd - a.costUsd),
      totalCostUsd: llmRows.reduce((s, r) => s + r.costUsd, 0),
      totalCalls: llmRows.reduce((s, r) => s + r.calls, 0),
      errorRate: llmRows.reduce((s, r) => s + r.calls, 0) ? llmRows.reduce((s, r) => s + r.errors, 0) / llmRows.reduce((s, r) => s + r.calls, 0) : null,
    },
    eventSpine: {
      waiting: n(outbox[0]?.waiting),
      deadLettered: n(outbox[0]?.deadLettered),
      oldestWaitingSeconds: outbox[0]?.oldestWaitingSeconds == null ? null : Math.round(n(outbox[0].oldestWaitingSeconds)),
    },
    attention: {
      openByReason: attentionOpen.map((r) => ({ reasonCode: r.reasonCode, count: n(r.count) })),
      done,
      dismissed,
      acceptanceRate: done + dismissed ? done / (done + dismissed) : null,
    },
    automations: { runsByStatus: runs.map((r) => ({ status: r.status, count: n(r.count) })), outcomeUnknownSteps: n(unknownSteps[0]?.count) },
    replyTagging: { accepted, overridden, acceptanceRate: accepted + overridden ? accepted / (accepted + overridden) : null },
  };
}
