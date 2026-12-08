import type { IcpConfig, ScoreInput } from "../enrichment/ai-client.js";
import {
  countryOfPerson,
  industrySimilarity,
  isMissing,
  regionOf,
  seniorityFromTitle,
  titleTokens,
  toIso2,
  toSeniorityId,
  type SeniorityId,
} from "./normalize.js";

export type FactorKey = "title" | "seniority" | "industry" | "company_size" | "geography";

export interface FactorResult {
  score: number;
  matched: boolean;
  counted: boolean;
  /** The ICP constrains this factor (counted or unknown); drives coverage. */
  constrained: boolean;
  explanation: string;
}

/** 0-100 from the LLM; used only to raise a factor, never lower it. */
export interface Similarity {
  title?: number;
  industry?: number;
}

export interface FitResult {
  icpScore: number;
  band: "strong" | "medium" | "weak";
  coverage: number;
  lowConfidence: boolean;
  factors: Record<FactorKey, FactorResult>;
}

export type FitInput = ScoreInput & { location?: string; state?: string; city?: string; companyHqCountry?: string };

const WEIGHTS: Record<FactorKey, number> = { title: 25, seniority: 20, industry: 20, company_size: 20, geography: 15 };
const LABELS: Record<FactorKey, string> = {
  title: "Title",
  seniority: "Seniority",
  industry: "Industry",
  company_size: "Company size",
  geography: "Geography",
};
const LADDER: SeniorityId[] = ["individual_contributor", "manager", "head", "director", "vp", "c_level"];
const KEYWORD_BONUS = 20;

const clean = (xs: string[] | undefined): string[] => (xs ?? []).filter((x) => !isMissing(x)).map((x) => x.trim());

const notInIcp = (): FactorResult => ({ score: 0, matched: false, counted: false, constrained: false, explanation: "Not in your ICP" });
const unknown = (k: FactorKey): FactorResult => ({
  score: 0,
  matched: false,
  counted: false,
  constrained: true,
  explanation: `${LABELS[k]} unknown`,
});
const counted = (score: number, explanation: string): FactorResult => ({
  score,
  matched: score >= 60,
  counted: true,
  constrained: true,
  explanation,
});

/** An empty or all-missing list counts as unset, so the onboarding fallback applies. */
const firstNonEmpty = (...lists: (string[] | undefined)[]): string[] => {
  for (const l of lists) {
    const c = clean(l);
    if (c.length) return c;
  }
  return [];
};

function scoreTitle(input: FitInput, icp: IcpConfig, sim?: number): FactorResult {
  const keywords = clean(icp.keywords);
  const departments = clean(icp.onboarding?.people?.departments);
  const titles = clean(icp.titles);
  const targets = titles.length ? titles : [...keywords, ...departments];
  if (!targets.length) return notInIcp();
  if (isMissing(input.title)) return unknown("title");

  const title = input.title!;
  const have = new Set(titleTokens(title));
  let best = 0;
  let bestTarget = targets[0]!;
  for (const target of targets) {
    const tt = titleTokens(target);
    if (!tt.length) continue;
    const overlap = tt.filter((t) => have.has(t)).length / tt.length;
    const s = overlap === 1 ? 100 : overlap >= 0.5 ? Math.round(100 * overlap) : 0;
    if (s > best) {
      best = s;
      bestTarget = target;
    }
  }
  const lower = title.toLowerCase();
  const bonus = [...keywords, ...departments].some((k) => lower.includes(k.toLowerCase()));
  let score = bonus && titles.length ? Math.min(100, best + KEYWORD_BONUS) : best;
  if (sim !== undefined) score = Math.max(score, Math.round(sim));
  const explanation =
    score >= 60 ? `"${title}" matches target title "${bestTarget}"` : `"${title}" does not match your target titles`;
  return counted(score, explanation);
}

function scoreSeniority(input: FitInput, icp: IcpConfig): FactorResult {
  const raw = firstNonEmpty(icp.seniorities, icp.onboarding?.people?.seniorities);
  const targets = raw.map((s) => toSeniorityId(s)).filter((s): s is SeniorityId => !!s);
  if (!targets.length) return notInIcp();
  const have = toSeniorityId(input.seniority) ?? seniorityFromTitle(input.title);
  if (!have) return unknown("seniority");
  const dist = Math.min(...targets.map((t) => Math.abs(LADDER.indexOf(t) - LADDER.indexOf(have))));
  const score = dist === 0 ? 100 : dist === 1 ? 60 : dist === 2 ? 25 : 0;
  const explanation =
    dist === 0
      ? `${have} matches target seniority`
      : `${have} is ${dist} level${dist === 1 ? "" : "s"} from target seniority`;
  return counted(score, explanation);
}

function scoreIndustry(input: FitInput, icp: IcpConfig, sim?: number): FactorResult {
  const targets = firstNonEmpty(icp.industries, icp.onboarding?.icp?.industries);
  if (!targets.length) return notInIcp();
  if (isMissing(input.industry)) return unknown("industry");
  let score = Math.max(...targets.map((t) => industrySimilarity(t, input.industry!)));
  if (sim !== undefined) score = Math.max(score, Math.round(sim));
  const explanation =
    score >= 60 ? `${input.industry} is in target industries` : `${input.industry} not in target industries`;
  return counted(score, explanation);
}

function parseRange(s: string): [number, number] | undefined {
  const t = s.replace(/[,\s]/g, "").replace(/[–—]/g, "-");
  const plus = /^(\d+)\+$/.exec(t);
  if (plus) return [Number(plus[1]), Number.POSITIVE_INFINITY];
  const range = /^(\d+)-(\d+)$/.exec(t);
  if (range) return [Number(range[1]), Number(range[2])];
  return undefined;
}

function sizeScore(n: number, lo: number, hi: number): number {
  if (n >= lo && n <= hi) return 100;
  if (n < lo) return n >= lo * 0.75 ? 60 : n >= lo * 0.5 ? 30 : 0;
  return n <= hi * 1.25 ? 60 : n <= hi * 1.5 ? 30 : 0;
}

function scoreSize(input: FitInput, icp: IcpConfig): FactorResult {
  let ranges: [number, number][] = [];
  if (icp.minEmployees != null || icp.maxEmployees != null) {
    ranges = [[icp.minEmployees ?? 0, icp.maxEmployees ?? Number.POSITIVE_INFINITY]];
  } else {
    ranges = clean(icp.onboarding?.icp?.employeeRanges)
      .map(parseRange)
      .filter((r): r is [number, number] => !!r);
  }
  if (!ranges.length) return notInIcp();
  if (input.employeeCount == null || !Number.isFinite(input.employeeCount) || input.employeeCount < 0) {
    return unknown("company_size");
  }
  const n = input.employeeCount;
  const score = Math.max(...ranges.map(([lo, hi]) => sizeScore(n, lo, hi)));
  const explanation =
    score === 100 ? `${n} employees fits range` : score > 0 ? `${n} employees is close to range` : `${n} employees outside range`;
  return counted(score, explanation);
}

function scoreGeography(input: FitInput, icp: IcpConfig): FactorResult {
  const targets = new Set(
    firstNonEmpty(icp.countries, icp.onboarding?.icp?.countries)
      .map((c) => toIso2(c))
      .filter((c): c is string => !!c),
  );
  if (!targets.size) return notInIcp();
  const have = countryOfPerson(input, input.companyHqCountry);
  if (!have) return unknown("geography");
  if (targets.has(have)) return counted(100, `${have} is in target countries`);
  const region = regionOf(have);
  if (region && [...targets].some((t) => regionOf(t) === region)) {
    return counted(40, `${have} is in the same region as target countries`);
  }
  return counted(0, `${have} not in target countries`);
}

export function scoreFit(input: FitInput, icp: IcpConfig, similarity?: Similarity): FitResult {
  const factors: Record<FactorKey, FactorResult> = {
    title: scoreTitle(input, icp, similarity?.title),
    seniority: scoreSeniority(input, icp),
    industry: scoreIndustry(input, icp, similarity?.industry),
    company_size: scoreSize(input, icp),
    geography: scoreGeography(input, icp),
  };

  let countedWeight = 0;
  let constrainedWeight = 0;
  let sum = 0;
  for (const k of Object.keys(factors) as FactorKey[]) {
    const f = factors[k];
    if (f.constrained) constrainedWeight += WEIGHTS[k];
    if (f.counted) {
      countedWeight += WEIGHTS[k];
      sum += WEIGHTS[k] * f.score;
    }
  }

  const icpScore = countedWeight > 0 ? Math.round(sum / countedWeight) : 50;
  const coverage = constrainedWeight > 0 ? countedWeight / constrainedWeight : 0;
  return {
    icpScore,
    band: icpScore >= 75 ? "strong" : icpScore >= 45 ? "medium" : "weak",
    coverage,
    lowConfidence: coverage < 0.5,
    factors,
  };
}
