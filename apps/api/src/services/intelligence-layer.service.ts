import type { ActivationRuleDto } from "./activation-rules.service.js";
import type { IcpConfig, ScoreInput, ScoreResult } from "./enrichment/ai-client.js";
import { scoreLocally, scoreProspect } from "./enrichment/ai-client.js";

export type { IcpConfig, ScoreInput, ScoreResult };

/**
 * §6.0 — shared intelligence helpers (not a pipeline): ICP scoring wrappers, next-best-action
 * parsing, activation-rule policy, feedback capture with the sample-size gate, and the Copilot
 * tool-preview contract. The unused ingest/normalise/resolve/derive "steps" were removed (F-17).
 *
 * Callers:
 *  - activation-rules.service.ts → applyPolicy
 *  - next-best-action.service.ts → parseNextBestActionResponse
 *  - enrichment/service.ts → scoreProspectIcp
 *  - ai-workspace-tools.service.ts / ai-planner.service.ts → ToolActionPreview, MUTATING_TOOL_NAMES
 */

// ── Step 5: score ────────────────────────────────────────────────────────────

/** Thin wrapper — enrichment.service calls this instead of ai-client directly. */
export function scoreIcpFitLocally(input: ScoreInput, icp: IcpConfig = {}): ScoreResult {
  return scoreLocally(input, icp);
}

export async function scoreProspectIcp(
  aiServiceUrl: string | undefined,
  input: ScoreInput,
  icp: IcpConfig,
  timeoutMs: number,
  openrouterApiKey?: string,
  opts?: Parameters<typeof scoreProspect>[5]
): Promise<ScoreResult & { liveAiCall: boolean }> {
  return scoreProspect(aiServiceUrl, input, icp, timeoutMs, openrouterApiKey, opts);
}

// ── Step 6: generate ─────────────────────────────────────────────────────────

export interface GeneratedSuggestion {
  actionType: string;
  headline: string;
  rationale: string;
  draftMessage?: string;
}

export function parseNextBestActionResponse(raw: string, validActionTypes: readonly string[]): GeneratedSuggestion {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { actionType: "wait", headline: "Could not parse a suggestion", rationale: raw.slice(0, 300) };
  }

  const actionType = validActionTypes.includes(parsed.actionType as string) ? (parsed.actionType as string) : "wait";

  return {
    actionType,
    headline: typeof parsed.headline === "string" ? parsed.headline : "Review this record",
    rationale: typeof parsed.rationale === "string" ? parsed.rationale : "",
    draftMessage: typeof parsed.draftMessage === "string" ? parsed.draftMessage : undefined,
  };
}

// ── Step 7: apply policy ─────────────────────────────────────────────────────

/**
 * `signalStrengthByType` (SS-08) is the strongest confidence*strength*recency weight seen for
 * each signal type, from signal.service.ts's `signalStrengthByType(computeSignalStackScore(...))`.
 * Optional and additive: a rule with no `minSignalStrength` set matches on type presence alone,
 * exactly as before — this only tightens matching for rules that opt in.
 */
export function applyPolicy(
  rules: ActivationRuleDto[],
  prospectScore: number,
  activeSignalTypes: string[],
  signalStrengthByType: Record<string, number> = {}
): ActivationRuleDto[] {
  return rules.filter((rule) => {
    if (!rule.enabled) return false;
    if (prospectScore < rule.scoreThreshold) return false;
    if (rule.signalType && !activeSignalTypes.includes(rule.signalType)) return false;
    if (rule.signalType && rule.minSignalStrength != null) {
      const strength = signalStrengthByType[rule.signalType] ?? 0;
      if (strength < rule.minSignalStrength) return false;
    }
    return true;
  });
}

// ── Step 8: capture feedback ─────────────────────────────────────────────────

/**
 * SP-03 — minimum observation count before a thresholdDelta can move away from 0.
 * Conservative starting value; a caller reporting fewer observations than this for
 * whatever segment/cohort backs their feedback gets their delta forced to 0 rather
 * than trusted at face value (small samples are noise, not signal).
 */
export const MIN_LEARNING_SAMPLE_SIZE = 20;

export interface IntelligenceFeedback {
  recommendationId: string;
  outcome: "accepted" | "rejected" | "ignored";
  attribution?: string;
  thresholdDelta?: number;
  /** Observation count backing thresholdDelta, for the sample-size gate. Missing/omitted
   * is treated as 0 — fail closed rather than trust an unstated sample size. */
  sampleSize?: number;
}

export interface CapturedFeedback extends IntelligenceFeedback {
  attribution: string;
  thresholdDelta: number;
  /** True when a nonzero thresholdDelta request was zeroed out by the sample-size gate. */
  thresholdDeltaGated: boolean;
  /** Set whenever the gate isn't met, even if thresholdDelta was already 0 — so callers can
   * always see why, rather than the gate silently doing nothing. */
  gateReason: string | null;
}

export function captureFeedback(feedback: IntelligenceFeedback): CapturedFeedback {
  const sampleSize = feedback.sampleSize ?? 0;
  const requestedDelta = feedback.thresholdDelta ?? 0;
  const gateMet = sampleSize >= MIN_LEARNING_SAMPLE_SIZE;

  return {
    ...feedback,
    attribution: feedback.attribution ?? "user_action",
    thresholdDelta: gateMet ? requestedDelta : 0,
    thresholdDeltaGated: !gateMet && requestedDelta !== 0,
    gateReason: gateMet
      ? null
      : `sample size ${sampleSize} is below the minimum of ${MIN_LEARNING_SAMPLE_SIZE} observations required to move thresholdDelta`,
  };
}

// ── §8.13 tool preview (uses policy metadata) ──────────────────────────────

export interface ToolActionPreview {
  toolName: string;
  scope: string;
  assumptions: string[];
  affectedRecordCount: number;
  creditCost: number;
  externalSideEffects: string[];
  args: Record<string, unknown>;
  /** Server-issued id the Confirm button sends to POST /ai/execute-tool. */
  previewId?: string;
}

export const MUTATING_TOOL_NAMES = new Set([
  "create_outbound_sequence",
  "enroll_list",
  "start_enrichment_run",
  "draft_content",
]);
