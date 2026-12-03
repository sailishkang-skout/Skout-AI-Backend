import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedById, scopedTo } from "@skout/db";
import { createApprovalRequest } from "./approval-requests.service.js";
import { raiseAttention } from "./attention.service.js";

const { activationRules, approvalRequests, gtmLearningOutcomes } = schema;

/**
 * Phase E / N8 (review §14) — learning proposals. Weekly, measured outcomes become proposed
 * changes a person reviews; nothing is self-applied (review: "No self-modification").
 *  - raise an activation rule's threshold when prospects just above it reply far less than
 *    higher-scoring ones: an approval request; an admin's approval applies it;
 *  - pause a sequence variant that replies significantly worse than its best sibling: a
 *    recommendation in the attention queue; a person acts in the sequence editor.
 * Both need MIN_SAMPLE touchpoints per group and a two-proportion z-test at p < 0.05.
 */
export const MIN_SAMPLE = 50;
const P_MAX = 0.05;
export const LEARNING_RAISE_THRESHOLD_ACTION = "learning.raise_rule_threshold";

export interface Group {
  n: number;
  replies: number;
}

/** Two-sided p-value for a difference between two reply rates (normal approximation). */
export function twoProportionP(a: Group, b: Group): number {
  if (a.n === 0 || b.n === 0) return 1;
  const p1 = a.replies / a.n;
  const p2 = b.replies / b.n;
  const pooled = (a.replies + b.replies) / (a.n + b.n);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / a.n + 1 / b.n));
  if (se === 0) return p1 === p2 ? 1 : 0;
  const z = Math.abs(p1 - p2) / se;
  // Abramowitz-Stegun approximation of the normal CDF tail.
  const t = 1 / (1 + 0.2316419 * z);
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const tail = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return Math.min(1, 2 * tail);
}

export interface ThresholdEvidence {
  threshold: number;
  nearBand: Group;
  aboveBand: Group;
  pValue: number;
}

/** Propose +10 when the band [T, T+10) replies at under half the rate of >= T+10, significantly. */
export function shouldRaiseThreshold(e: ThresholdEvidence): boolean {
  if (e.nearBand.n < MIN_SAMPLE || e.aboveBand.n < MIN_SAMPLE || e.threshold > 90) return false;
  const near = e.nearBand.replies / e.nearBand.n;
  const above = e.aboveBand.replies / e.aboveBand.n;
  return above > 0 && near < above / 2 && e.pValue < P_MAX;
}

export interface VariantEvidence {
  sequenceId: string;
  variantKey: string;
  variant: Group;
  bestKey: string;
  best: Group;
  pValue: number;
}

export function shouldPauseVariant(e: VariantEvidence): boolean {
  if (e.variant.n < MIN_SAMPLE || e.best.n < MIN_SAMPLE || e.variantKey === e.bestKey) return false;
  const rate = e.variant.replies / e.variant.n;
  const bestRate = e.best.replies / e.best.n;
  return bestRate > 0 && rate < bestRate / 2 && e.pValue < P_MAX;
}

const pct = (g: Group) => `${((100 * g.replies) / Math.max(1, g.n)).toFixed(1)}% of ${g.n}`;

/** Reply counts in [t, t+10) and >= t+10 over the last 90 days. */
async function thresholdBands(db: Db, workspaceId: string, t: number): Promise<{ nearBand: Group; aboveBand: Group }> {
  const since = sql`now() - interval '90 days'`;
  const [row] = await db
    .select({
      nearN: sql<string>`count(*) filter (where ${gtmLearningOutcomes.icpScore} >= ${t} and ${gtmLearningOutcomes.icpScore} < ${t + 10})`,
      nearR: sql<string>`count(*) filter (where ${gtmLearningOutcomes.icpScore} >= ${t} and ${gtmLearningOutcomes.icpScore} < ${t + 10} and ${gtmLearningOutcomes.replied})`,
      aboveN: sql<string>`count(*) filter (where ${gtmLearningOutcomes.icpScore} >= ${t + 10})`,
      aboveR: sql<string>`count(*) filter (where ${gtmLearningOutcomes.icpScore} >= ${t + 10} and ${gtmLearningOutcomes.replied})`,
    })
    .from(gtmLearningOutcomes)
    .where(and(eq(gtmLearningOutcomes.workspaceId, workspaceId), sql`${gtmLearningOutcomes.touchpointAt} >= ${since}`));
  return {
    nearBand: { n: Number(row?.nearN ?? 0), replies: Number(row?.nearR ?? 0) },
    aboveBand: { n: Number(row?.aboveN ?? 0), replies: Number(row?.aboveR ?? 0) },
  };
}

/** Weekly per workspace. Returns how many proposals were raised. `bands` is a test seam. */
export async function generateLearningProposals(
  db: Db,
  workspaceId: string,
  deps: { bands?: typeof thresholdBands } = {}
): Promise<{ thresholdProposals: number; variantRecommendations: number }> {
  const bands = deps.bands ?? thresholdBands;
  let thresholdProposals = 0;
  let variantRecommendations = 0;
  const since = sql`now() - interval '90 days'`;

  const rules = await db
    .select()
    .from(activationRules)
    .where(scopedTo(activationRules, workspaceId, eq(activationRules.enabled, true), isNull(activationRules.deletedAt)));
  for (const rule of rules) {
    const t = rule.scoreThreshold;
    const { nearBand, aboveBand } = await bands(db, workspaceId, t);
    const evidence: ThresholdEvidence = { threshold: t, nearBand, aboveBand, pValue: twoProportionP(nearBand, aboveBand) };
    if (!shouldRaiseThreshold(evidence)) continue;

    const [pending] = await db
      .select({ id: approvalRequests.id })
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.workspaceId, workspaceId),
          eq(approvalRequests.actionKey, LEARNING_RAISE_THRESHOLD_ACTION),
          eq(approvalRequests.status, "pending"),
          sql`${approvalRequests.payload}->>'ruleId' = ${rule.id}`
        )
      )
      .limit(1);
    if (pending) continue;

    await createApprovalRequest(db, {
      workspaceId,
      kind: "plan",
      actionKey: LEARNING_RAISE_THRESHOLD_ACTION,
      policyKey: "activation_rule.fire",
      requestedBy: { type: "system", id: "learning-proposals" },
      payload: { ruleId: rule.id, from: t, to: t + 10 },
      preview: {
        scope: `Raise rule "${rule.name}" from score ${t} to ${t + 10}.`,
        affectedRecordCount: 1,
        externalSideEffects: [],
        reversible: true,
        evidence,
      },
      rationale: `Prospects scoring ${t}-${t + 9} replied ${pct(nearBand)}; those ${t + 10}+ replied ${pct(aboveBand)} (p=${evidence.pValue.toFixed(3)}, last 90 days).`,
      requiredPermission: "automation:manage",
      ttlMs: 14 * 24 * 60 * 60 * 1000,
    });
    thresholdProposals++;
  }

  const variants = await db
    .select({
      sequenceId: gtmLearningOutcomes.sequenceId,
      variantKey: gtmLearningOutcomes.variantKey,
      n: sql<string>`count(*)`,
      replies: sql<string>`count(*) filter (where ${gtmLearningOutcomes.replied})`,
    })
    .from(gtmLearningOutcomes)
    .where(and(eq(gtmLearningOutcomes.workspaceId, workspaceId), sql`${gtmLearningOutcomes.variantKey} is not null`, sql`${gtmLearningOutcomes.touchpointAt} >= ${since}`))
    .groupBy(gtmLearningOutcomes.sequenceId, gtmLearningOutcomes.variantKey);
  const bySequence = new Map<string, Array<{ key: string; g: Group }>>();
  for (const v of variants) {
    if (!v.sequenceId || !v.variantKey) continue;
    const list = bySequence.get(v.sequenceId) ?? [];
    list.push({ key: v.variantKey, g: { n: Number(v.n), replies: Number(v.replies) } });
    bySequence.set(v.sequenceId, list);
  }
  for (const [sequenceId, list] of bySequence) {
    const eligible = list.filter((x) => x.g.n >= MIN_SAMPLE);
    if (eligible.length < 2) continue;
    const best = eligible.reduce((a, b) => (b.g.replies / b.g.n > a.g.replies / a.g.n ? b : a));
    for (const v of eligible) {
      const e: VariantEvidence = { sequenceId, variantKey: v.key, variant: v.g, bestKey: best.key, best: best.g, pValue: twoProportionP(v.g, best.g) };
      if (!shouldPauseVariant(e)) continue;
      const raised = await raiseAttention(db, {
        workspaceId,
        entityType: "sequence",
        entityId: sequenceId,
        title: `Variant ${v.key} replies at ${pct(v.g)} vs ${best.key} at ${pct(best.g)} — consider pausing it`,
        reasonCode: "risk_signal",
        detail: { kind: "learning_variant", sequenceId, evidence: e, href: `/sequences/${sequenceId}` },
        score: 40,
        dedupeKey: `learning-variant:${sequenceId}:${v.key}`,
      });
      if (raised) variantRecommendations++;
    }
  }
  return { thresholdProposals, variantRecommendations };
}

/** Executor: an admin approved raising the threshold. Applies only if nobody changed it since. */
export async function applyThresholdProposal(db: Db, workspaceId: string, payload: { ruleId: string; from: number; to: number }) {
  const [rule] = await db.select().from(activationRules).where(scopedById(activationRules, workspaceId, payload.ruleId)).limit(1);
  if (!rule || rule.deletedAt) return { ok: false, result: { error: "rule_not_found" } };
  if (rule.scoreThreshold !== payload.from) return { ok: false, result: { error: "rule_changed_since_proposal", current: rule.scoreThreshold } };
  await db
    .update(activationRules)
    .set({ scoreThreshold: payload.to, updatedAt: new Date() })
    .where(scopedById(activationRules, workspaceId, payload.ruleId));
  return { ok: true, result: { ruleId: rule.id, from: payload.from, to: payload.to } };
}
