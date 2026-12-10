import { injectTraceContext } from "@skout/observability";
import type { Redis } from "ioredis";
import { scoreFit, type FitResult } from "../scoring/fit-score.js";
import { getJudgement } from "../scoring/ai-judgement.js";

export interface ScoreInput {
  prospectId: string;
  fullName?: string;
  title?: string;
  seniority?: string;
  industry?: string;
  country?: string;
  employeeCount?: number;
  companyDomain?: string;
  signals?: string[];
  jobPosts?: { title: string; department?: string }[];
  location?: string;
  state?: string;
  city?: string;
  companyHqCountry?: string;
}

export type IntentType = "in_market" | "researching" | "not_ready" | "unknown";

export interface IntentClassification {
  intent: IntentType;
  intentScore: number;
  confidence: number;
  rationale: string;
  signalsUsed: string[];
  outreachReadiness: string;
  requiresHitl: boolean;
}

export interface IcpConfig {
  industries?: string[];
  countries?: string[];
  seniorities?: string[];
  titles?: string[];
  keywords?: string[];
  minEmployees?: number;
  maxEmployees?: number;
  companyName?: string;
  productDescription?: string;
  customerPainPoints?: string[];
  /** When false, saving ICP does not enqueue a workspace-wide re-score. Default: true. */
  autoRescoreOnChange?: boolean;
  /** R14 — re-score a prospect (or list) after enrichment completes. Spends score credits. Default: false. */
  autoRescoreOnEnrichment?: boolean;
  /** Per-workspace phone lookup gate (integer 0-100): phone lookups run only above this lead score. Unset = platform default. */
  phoneScoreGate?: number;
  /** Raw answers captured by the signup onboarding wizard (stored alongside the derived ICP). */
  onboarding?: OnboardingProfile;
}

/** Structured answers from the signup onboarding wizard. */
export interface OnboardingProfile {
  company?: {
    name?: string;
    industry?: string;
    size?: string;
    website?: string;
    /** Seller HQ / operating country (ISO or label) — §16 regional / i18n */
    hqCountry?: string;
    /** UI/locale preference e.g. en-US */
    locale?: string;
  };
  goals?: string[];
  icp?: {
    industries?: string[];
    employeeRanges?: string[];
    countries?: string[];
    revenue?: string;
  };
  people?: {
    departments?: string[];
    seniorities?: string[];
    titles?: string[];
  };
  market?: string[];
  /** @deprecated kept for backward compatibility — use `connections.crm` instead. */
  crm?: string;
  leadVolume?: string;
  /** How the business makes money — shapes GTM defaults/copy tone Skout suggests. */
  businessModel?: "b2b" | "b2c" | "b2b2c" | "marketplace" | "other";
  /** How cautious to be with prospect/contact data — "strict" = minimal collection/retention. */
  dataPolicy?: "strict" | "standard" | "flexible";
  /** Job-function persona selected at signup, drives which first-run path the wizard shows. */
  persona?:
    | "admin"
    | "bdr_sdr"
    | "ae"
    | "manager"
    | "revops"
    | "marketing_ops"
    | "executive_viewer";
  /** CRM/comms provider connection status collected during onboarding. */
  connections?: {
    crm?: { provider?: string; connected?: boolean };
    comms?: { provider?: string; connected?: boolean };
  };
  /** How much the workspace wants Skout acting without a human in the loop. */
  autonomyMode?: "manual" | "assisted" | "autonomous";
  completedAt?: string;
}

export interface DimensionScore {
  score: number;
  matched: boolean;
  explanation: string;
  /** Whether this factor contributed to the total (ICP constrains it and the prospect value is known). */
  counted?: boolean;
}

export interface ScoreResult {
  prospectId: string;
  icpScore: number;
  icpBand: string;
  coverage: number;
  lowConfidence: boolean;
  intentScore: number;
  painPoints: string[];
  painPointsRationale: string | null;
  outreachReadiness: string;
  reasoning: string;
  source: "rules" | "rules+llm";
  creditsUsed?: number;
  dimensions: Record<string, DimensionScore>;
  intentClassification?: IntentClassification;
}

const READINESS = (icp: number, intent: number) =>
  icp >= 75 && intent >= 60 ? "ready" : icp >= 60 ? "warm" : icp >= 40 ? "nurture" : "not_qualified";

/** Plain-language intent explanation; never includes title or industry. */
function explainIntent(signals: string[], jobPostCount: number): string {
  if (signals.length === 0 && jobPostCount === 0) return "No buying signals found";
  const parts: string[] = [];
  if (signals.length > 0) {
    parts.push(`${signals.length} signal(s): ${signals.map((s) => s.replace(/_/g, " ")).join(", ")}`);
  }
  if (jobPostCount > 0) parts.push(`${jobPostCount} job post(s)`);
  return parts.join("; ");
}

/** Shared FitResult -> ScoreResult mapping (rules source; callers overlay AI fields). */
function toScoreResult(input: ScoreInput, fit: FitResult): ScoreResult {
  const dimensions: Record<string, DimensionScore> = {};
  for (const [k, f] of Object.entries(fit.factors)) {
    dimensions[k] = { score: f.score, matched: f.matched, explanation: f.explanation, counted: f.counted };
  }

  // Signals / intent — mirrors apps/ai _intent_score_from_signals (R5.2)
  const signals = input.signals ?? [];
  let intentScore = Math.min(100, signals.length * 25);
  const strong = new Set(["recent_funding", "recent_hiring", "product_launch", "market_expansion"]);
  const strongCount = signals.filter((s) => strong.has(s)).length;
  if (strongCount > 0) {
    intentScore = Math.min(100, Math.max(intentScore, 50 + 15 * strongCount));
  }
  dimensions.signals = {
    score: signals.length > 0 ? intentScore : 0,
    matched: signals.length > 0,
    explanation: explainIntent(signals, input.jobPosts?.length ?? 0),
  };

  const reasons = Object.values(fit.factors)
    .filter((f) => f.counted && f.matched)
    .map((f) => f.explanation);

  return {
    prospectId: input.prospectId,
    icpScore: fit.icpScore,
    icpBand: fit.band,
    coverage: fit.coverage,
    lowConfidence: fit.lowConfidence,
    intentScore,
    painPoints: [],
    painPointsRationale: null,
    outreachReadiness: READINESS(fit.icpScore, intentScore),
    reasoning: reasons.join("; ") || "baseline score",
    source: "rules",
    dimensions,
  };
}

/** Local deterministic scorer; thin wrapper over the weighted fit scorer (services/scoring/fit-score). */
export function scoreLocally(input: ScoreInput, icp: IcpConfig = {}): ScoreResult {
  return toScoreResult(input, scoreFit(input, icp));
}

const HITL_CONFIDENCE_THRESHOLD = 0.65;

/**
 * Calls the Python AI service /v1/classify for model-derived buying-intent classification.
 * Returns null when the service is unavailable — caller falls back to heuristic intent.
 */
export async function classifyIntent(
  aiServiceUrl: string,
  input: ScoreInput,
  timeoutMs: number
): Promise<IntentClassification | null> {
  try {
    const res = await fetch(`${aiServiceUrl}/v1/classify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...injectTraceContext() },
      body: JSON.stringify({
        prospect_id: input.prospectId,
        signals: (input.signals ?? []).map((s) => ({ type: s })),
        firmographics: {
          industry: input.industry,
          employee_count: input.employeeCount,
          country: input.country,
          company_domain: input.companyDomain,
          title: input.title,
          seniority: input.seniority,
        },
        job_posts: (input.jobPosts ?? []).map((j) => ({ title: j.title, department: j.department })),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    const intent = (["in_market", "researching", "not_ready", "unknown"].includes(String(data.intent))
      ? data.intent
      : "unknown") as IntentType;
    const intentScore = Math.max(0, Math.min(100, Number(data.intent_score ?? 0)));
    const confidence = Math.max(0, Math.min(1, Number(data.confidence ?? 0)));
    return {
      intent,
      intentScore,
      confidence,
      rationale: String(data.rationale ?? ""),
      signalsUsed: Array.isArray(data.signals_used) ? data.signals_used.map(String) : [],
      outreachReadiness: String(data.outreach_readiness ?? "nurture"),
      requiresHitl: confidence < HITL_CONFIDENCE_THRESHOLD,
    };
  } catch {
    return null;
  }
}

/**
 * Scores a prospect: deterministic rules first, then an optional (cached) AI judgement that can only
 * raise the title/industry factors and adds pain points. Intent comes from the Python /v1/classify
 * service only when aiServiceUrl is set AND this score made a live judgement call; otherwise it is the
 * local signal-based intent. `liveAiCall` is true only when a fresh (billable) LLM call was made.
 */
export async function scoreProspect(
  aiServiceUrl: string | undefined,
  input: ScoreInput,
  icp: IcpConfig = {},
  timeoutMs = 5000,
  openrouterApiKey?: string,
  opts: { workspaceId?: string; icpVersion?: number; allowLiveCall?: boolean; redis?: Redis | null } = {}
): Promise<ScoreResult & { liveAiCall: boolean }> {
  const rules = scoreFit(input, icp);
  let result = toScoreResult(input, rules);
  let liveAiCall = false;

  const { judgement, liveCall } = await getJudgement({
    workspaceId: opts.workspaceId,
    icp,
    icpVersion: opts.icpVersion ?? 0,
    input,
    openrouterApiKey,
    allowLiveCall: opts.allowLiveCall ?? true,
    timeoutMs,
    redis: opts.redis ?? null,
  });
  if (judgement) {
    const rescored = toScoreResult(input, scoreFit(input, icp, judgement.similarity));
    result = {
      ...rescored,
      source: "rules+llm",
      painPoints: judgement.painPoints,
      painPointsRationale: judgement.painPointsRationale,
      reasoning: judgement.reasoning ?? result.reasoning,
    };
    liveAiCall = liveCall;
  }

  // /v1/classify can call an LLM, so it runs only when this score already makes a live (paid)
  // judgement call. Rules-only and cached scores keep the local signal-based intent: no AI, no charge.
  if (aiServiceUrl && liveAiCall) {
    const intentResult = await classifyIntent(aiServiceUrl, input, timeoutMs);
    if (intentResult) {
      result = {
        ...result,
        intentScore: intentResult.intentScore,
        outreachReadiness: intentResult.requiresHitl ? "nurture" : intentResult.outreachReadiness,
        intentClassification: intentResult,
      };
    }
  }

  return { ...result, liveAiCall };
}
