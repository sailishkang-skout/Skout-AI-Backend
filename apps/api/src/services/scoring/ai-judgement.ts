import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import { llmChat, resolveModel } from "../llm-gateway.js";
import type { IcpConfig, ScoreInput } from "../enrichment/ai-client.js";
import type { Similarity } from "./fit-score.js";
import { isMissing, normalizeIndustry, seniorityFromTitle, titleTokens, toSeniorityId } from "./normalize.js";

export const PAIN_POINT_ENUM = [
  "scaling", "hiring", "tooling", "technical_debt", "data_quality",
  "compliance", "cost_reduction", "integration", "customer_retention",
  "pipeline", "reporting", "onboarding",
] as const;

export interface Judgement {
  similarity: Similarity;
  painPoints: string[];
  painPointsRationale: string | null;
  reasoning: string | null;
}

const TTL_SECONDS = 30 * 24 * 60 * 60;

const memoryCache = new Map<string, { judgement: Judgement; expiresAt: number }>();

/** Test-only: clears the in-memory judgement cache. */
export function __resetJudgementCacheForTests(): void {
  memoryCache.clear();
}

/** Test-only: primes the in-memory cache. */
export function __primeJudgementCacheForTests(key: string, judgement: Judgement): void {
  memoryCache.set(key, { judgement, expiresAt: Date.now() + TTL_SECONDS * 1000 });
}

/**
 * Cache key for one judgement. Scoped to the workspace: ICP versions are per-workspace counters, so
 * two workspaces on the same version have different ICPs and must never share judgements.
 */
export function judgementCacheKey(
  workspaceId: string,
  icpVersion: number,
  title: string | undefined,
  industry: string | undefined,
  signals: string[],
  seniority?: string,
): string {
  const t = isMissing(title) ? "" : titleTokens(title!).join(" ");
  const i = isMissing(industry) ? "" : normalizeIndustry(industry!);
  const s = [...signals].sort().join(",");
  const sen = isMissing(seniority) ? "" : (toSeniorityId(seniority) ?? seniority!.trim().toLowerCase());
  const hash = createHash("sha256").update(`${t}|${i}|${s}|${sen}`).digest("hex");
  return `score-judge:v2:${workspaceId}:${icpVersion}:${hash}`;
}

const clamp = (v: unknown): number | undefined => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : undefined;
};

const cap = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim().slice(0, 500);
  return t || null;
};

function parseJudgement(raw: string): Judgement {
  const data = JSON.parse(raw) as Record<string, unknown>;
  const similarity: Similarity = {};
  const title = clamp(data.title_similarity);
  const industry = clamp(data.industry_similarity);
  if (title !== undefined) similarity.title = title;
  if (industry !== undefined) similarity.industry = industry;
  const painPoints = Array.isArray(data.pain_points)
    ? data.pain_points.map(String).filter((p) => (PAIN_POINT_ENUM as readonly string[]).includes(p))
    : [];
  return {
    similarity,
    painPoints,
    painPointsRationale: cap(data.pain_rationale),
    reasoning: cap(data.reasoning),
  };
}

async function readCache(key: string, redis?: Redis | null): Promise<Judgement | null> {
  if (redis) {
    try {
      const raw = await redis.get(key);
      if (raw) return JSON.parse(raw) as Judgement;
    } catch {
      /* fall through to memory */
    }
  }
  const hit = memoryCache.get(key);
  if (hit) {
    if (hit.expiresAt > Date.now()) return hit.judgement;
    memoryCache.delete(key);
  }
  return null;
}

async function writeCache(key: string, judgement: Judgement, redis?: Redis | null): Promise<void> {
  if (redis) {
    try {
      await redis.set(key, JSON.stringify(judgement), "EX", TTL_SECONDS);
      return;
    } catch {
      /* fall back to memory */
    }
  }
  memoryCache.set(key, { judgement, expiresAt: Date.now() + TTL_SECONDS * 1000 });
}

function buildSystemPrompt(icp: IcpConfig): string {
  return [
    "You are a B2B sales intelligence engine. Judge how well a prospect matches the ICP below.",
    "Return JSON only, with keys:",
    "title_similarity (0-100: how close the prospect title is to any ICP title),",
    "industry_similarity (0-100: how close the prospect industry is to any ICP industry),",
    `pain_points (string[] - only values from: ${PAIN_POINT_ENUM.join(", ")}),`,
    "pain_rationale (string - one sentence explaining the pain points),",
    "reasoning (string - one sentence).",
    "",
    "ICP CONFIGURATION:",
    `seller_company: ${icp.companyName || "not specified"}`,
    `product: ${icp.productDescription || "not specified"}`,
    `customer_pains_solved: ${icp.customerPainPoints?.join(", ") || "none"}`,
    `industries: ${icp.industries?.join(", ") || "any"}`,
    `titles: ${icp.titles?.join(", ") || "any"}`,
  ].join("\n");
}

function buildUserPrompt(input: ScoreInput): string {
  return JSON.stringify({
    title: input.title,
    industry: input.industry,
    seniority: input.seniority,
    signals: input.signals ?? [],
  });
}

export async function getJudgement(opts: {
  /** Scopes the cache. Without it the cache is skipped entirely (never shared across tenants). */
  workspaceId?: string;
  icp: IcpConfig;
  icpVersion: number;
  input: ScoreInput;
  openrouterApiKey?: string;
  allowLiveCall: boolean;
  timeoutMs: number;
  redis?: Redis | null;
}): Promise<{ judgement: Judgement | null; liveCall: boolean }> {
  const { workspaceId, icp, icpVersion, input, openrouterApiKey, allowLiveCall, timeoutMs, redis } = opts;
  try {
    const seniority = toSeniorityId(input.seniority) ?? seniorityFromTitle(input.title) ?? "";
    const key = workspaceId
      ? judgementCacheKey(workspaceId, icpVersion, input.title, input.industry, input.signals ?? [], seniority)
      : null;
    const cached = key ? await readCache(key, redis) : null;
    if (cached) return { judgement: cached, liveCall: false };
    if (!allowLiveCall || !openrouterApiKey) return { judgement: null, liveCall: false };

    const res = await llmChat({ purpose: "enrichment_score", apiKey: openrouterApiKey, timeoutMs }, {
      model: resolveModel("enrichment_score"),
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: buildSystemPrompt(icp) },
        { role: "user", content: buildUserPrompt(input) },
      ],
    });
    const judgement = parseJudgement(res.choices[0]?.message?.content ?? "{}");
    const empty =
      judgement.similarity.title === undefined &&
      judgement.similarity.industry === undefined &&
      judgement.painPoints.length === 0 &&
      !judgement.painPointsRationale &&
      !judgement.reasoning;
    if (empty) return { judgement: null, liveCall: false };
    if (key) await writeCache(key, judgement, redis);
    return { judgement, liveCall: true };
  } catch (err) {
    console.error("[getJudgement] failed, using rules only:", err);
    return { judgement: null, liveCall: false };
  }
}
