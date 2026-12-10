import { eq, inArray } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedTo, scopedById } from "@skout/db";
import {
  aggregateDemoCorpus,
  aggregateProspects,
  buildDemoCorpus,
  countProspects,
  type OpenSearchConfig,
  type ProspectDocument,
  type SearchFilters,
  type SegmentBucket,
} from "@skout/opensearch";
import { normalizeSeniority } from "@skout/shared";
import type { Env } from "../config/env.js";
import { HttpError } from "../utils/http.js";
import { getWorkspaceIcp } from "./icp.service.js";
import { createSmartList, getProspectFacets, type SmartListRecord } from "./smart-list.service.js";
import { countryInFilter, countryLabel, industryInFilter, resolveSmartListFilters } from "./smart-list-filters.js";

const { tams, prospectActivations, enrichmentJobs, sequenceEnrollments, inboxThreads, companies, deals } = schema;

/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md for the full audit and rationale; one of the 9
 * confirmed instances listed there (formalized in Task 17).
 *   - Tables touched directly: deals (owned by apps/crm) - read only
 *   - Owning service: apps/crm (apps/api has direct Postgres access via the shared instance)
 *   - Reason: TAM coverage-funnel computation reads deals alongside prospect/enrichment/
 *     sequence/OpenSearch data in one aggregation pass; splitting the deals read into a
 *     separate HTTP call into apps/crm would fragment a single-transaction-shaped read into
 *     two round trips for no correctness benefit
 *   - Review date: revisit once apps/crm's internal API surface exists (Wave 2)
 */

export interface TamFilterConfig {
  industries?: string[];
  countries?: string[];
  seniorities?: string[];
  minEmployees?: number;
  maxEmployees?: number;
}

export interface CoverageFunnel {
  total: number;
  activated: number;
  enriched: number;
  contacted: number;
  replied: number;
  deal: number;
}

export type TamDataSource = "opensearch" | "demo_corpus";

export interface CountryConfidence {
  country: string;
  count: number;
  /** 0-1, derived purely from sample size in this TAM's own computed segments — a small country
   * bucket is statistically noisier than a large one, independent of anything provider-specific. */
  confidence: number;
  confidenceLabel: "high" | "medium" | "low";
}

export interface DataCoverageDisclosure {
  source: TamDataSource | null;
  note: string;
}

export interface TamDto {
  id: string;
  workspaceId: string;
  name: string;
  filterConfig: TamFilterConfig | null;
  totalCount: number;
  segmentBreakdown: SegmentBucket[];
  coverage: CoverageFunnel;
  /** 8.2 Ask — "market-sizing confidence figure to country drill-down alongside the count." */
  countryConfidence: CountryConfidence[];
  /** 8.2 Ask — "disclose provider/licensing data-coverage limits inline." */
  dataCoverageDisclosure: DataCoverageDisclosure;
  lastComputedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

const EMPTY_COVERAGE: CoverageFunnel = { total: 0, activated: 0, enriched: 0, contacted: 0, replied: 0, deal: 0 };

/** A country bucket at or above this count is treated as a statistically solid sample. Below
 * it, confidence scales down linearly rather than dropping off a cliff. Not user-tunable yet —
 * no real usage data exists to calibrate against, same situation SIGNAL_STACK_* started from. */
const HIGH_CONFIDENCE_SAMPLE_SIZE = 100;
const MEDIUM_CONFIDENCE_SAMPLE_SIZE = 20;

function confidenceLabelFor(count: number): CountryConfidence["confidenceLabel"] {
  if (count >= HIGH_CONFIDENCE_SAMPLE_SIZE) return "high";
  if (count >= MEDIUM_CONFIDENCE_SAMPLE_SIZE) return "medium";
  return "low";
}

export function computeCountryConfidence(segments: SegmentBucket[]): CountryConfidence[] {
  return segments
    .filter((s) => s.dimension === "geo")
    .map((s) => ({
      country: s.value,
      count: s.count,
      confidence: Math.round(Math.min(1, s.count / HIGH_CONFIDENCE_SAMPLE_SIZE) * 100) / 100,
      confidenceLabel: confidenceLabelFor(s.count),
    }));
}

export function buildDataCoverageDisclosure(source: TamDataSource | null): DataCoverageDisclosure {
  if (source === "opensearch") {
    return {
      source,
      note:
        "Counts are from a live query against the OpenSearch prospect index. Coverage still varies by " +
        "geography and industry depending on the underlying data providers' licensing and reach — a low " +
        "count for a market can mean genuinely few accounts, or thinner provider coverage there.",
    };
  }
  if (source === "demo_corpus") {
    return {
      source,
      note: "Counts are from the local synthetic demo corpus (no OpenSearch index configured for this workspace) — not real market data.",
    };
  }
  return { source: null, note: "Data source unknown — this TAM was last computed before source tracking was added." };
}

function toDto(row: typeof tams.$inferSelect): TamDto {
  // Merged on read too, so TAMs computed before geo rows were merged show one row per country.
  const segmentBreakdown = mergeGeoSegments((row.segmentBreakdown as SegmentBucket[]) ?? []);
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    filterConfig: (row.filterConfig as TamFilterConfig | null) ?? null,
    totalCount: row.totalCount,
    segmentBreakdown,
    coverage: (row.coverage as CoverageFunnel) ?? EMPTY_COVERAGE,
    countryConfidence: computeCountryConfidence(segmentBreakdown),
    dataCoverageDisclosure: buildDataCoverageDisclosure((row.dataSource as TamDataSource | null) ?? null),
    lastComputedAt: row.lastComputedAt ? row.lastComputedAt.toISOString() : null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** ICP config → corpus search filters. Only the dimensions the TAM breakdown reports on
 * (industry/size/geo) plus seniority; `titles`/`keywords`/`productDescription` drive AI
 * scoring, not corpus membership, so they're intentionally not part of a TAM's match set. */
function icpToFilterConfig(icp: { industries?: string[]; countries?: string[]; seniorities?: string[]; minEmployees?: number; maxEmployees?: number }): TamFilterConfig {
  return {
    industries: icp.industries,
    countries: icp.countries,
    seniorities: icp.seniorities,
    minEmployees: icp.minEmployees,
    maxEmployees: icp.maxEmployees,
  };
}

/** Seniorities that also count as C-Level: at the small companies most ICPs target, the founder or CEO is the executive buyer. */
const C_LEVEL_ALSO = ["ceo", "founder", "co_founder"];

function widenSeniorities(values: string[] | undefined): string[] | undefined {
  if (!values?.length) return values;
  const out = values.flatMap((v) => (normalizeSeniority(v) === "c_level" ? [v, ...C_LEVEL_ALSO] : [v]));
  return [...new Set(out)];
}

function toSearchFilters(cfg: TamFilterConfig): SearchFilters {
  return {
    industries: cfg.industries,
    countries: cfg.countries,
    seniorities: widenSeniorities(cfg.seniorities),
    minEmployees: cfg.minEmployees,
    maxEmployees: cfg.maxEmployees,
  };
}

function osConfig(env: Env): OpenSearchConfig | null {
  if (!env.OPENSEARCH_URL) return null;
  return { url: env.OPENSEARCH_URL, username: env.OPENSEARCH_USERNAME, password: env.OPENSEARCH_PASSWORD, index: env.OPENSEARCH_INDEX };
}

let cachedDemoCorpus: ProspectDocument[] | null = null;
function demoCorpus(env: Env): ProspectDocument[] {
  if (!cachedDemoCorpus) cachedDemoCorpus = buildDemoCorpus(env.DEMO_CORPUS_SIZE);
  return cachedDemoCorpus;
}

/**
 * The index stores one country under several spellings ("GB" from seeded data, "United Kingdom"
 * from captures), so its geo aggregation splits one country into several rows. Shows one row per
 * country, named in full, with the counts added up. Values it can't place stay as they are.
 */
export function mergeGeoSegments(segments: SegmentBucket[]): SegmentBucket[] {
  const geo = new Map<string, number>();
  const others: SegmentBucket[] = [];
  for (const s of segments) {
    if (s.dimension !== "geo") {
      others.push(s);
      continue;
    }
    const label = countryLabel(s.value);
    geo.set(label, (geo.get(label) ?? 0) + s.count);
  }
  const merged = [...geo].map(([value, count]) => ({ dimension: "geo" as const, value, count }));
  merged.sort((a, b) => b.count - a.count);
  return [...others, ...merged];
}

/** Segment label for records with no stored company size; never part of the TAM total. */
export const SIZE_UNKNOWN = "Size unknown";

async function runAggregate(env: Env, entered: SearchFilters): Promise<{ total: number; segments: SegmentBucket[]; source: TamDataSource }> {
  const cfg = osConfig(env);
  // Same resolution smart lists and drill-ins get: the ICP says "UK" and "Software", the index
  // stores "GB"/"United Kingdom" and "Software & SaaS"; exact terms would silently match nothing.
  const filters = resolveSmartListFilters(entered, cfg ? await getProspectFacets(cfg) : null);
  // Most indexed prospects have no company size (vendor search rarely returns one), so a size
  // filter drops them. They are not counted, but shown as their own segment so the gap is visible.
  const sized = filters.minEmployees != null || filters.maxEmployees != null;
  const { minEmployees: _min, maxEmployees: _max, ...withoutSize } = filters;
  const unknownFilters: SearchFilters = { ...withoutSize, sizeUnknown: true };
  const withUnknown = (segments: SegmentBucket[], unknown: number): SegmentBucket[] =>
    sized && unknown > 0 ? [...segments, { dimension: "size", value: SIZE_UNKNOWN, count: unknown }] : segments;

  if (!cfg) {
    const corpus = demoCorpus(env);
    const result = aggregateDemoCorpus(corpus, filters);
    const unknown = sized ? aggregateDemoCorpus(corpus, unknownFilters).total : 0;
    return { total: result.total, segments: withUnknown(mergeGeoSegments(result.segments), unknown), source: "demo_corpus" };
  }
  try {
    const [result, unknown] = await Promise.all([
      aggregateProspects(cfg, filters),
      sized ? countProspects(cfg, unknownFilters) : Promise.resolve(0),
    ]);
    return { total: result.total, segments: withUnknown(mergeGeoSegments(result.segments), unknown), source: "opensearch" };
  } catch (err) {
    // aggregateProspects/osFetch throws a plain Error on any non-2xx OpenSearch response
    // (missing index, bad field mapping, auth) — left as-is it becomes an opaque 500 with no
    // hint to the caller. Wrapping in HttpError still gets full detail logged server-side
    // (app.ts's error handler logs HttpErrors at warn with the original message) while giving
    // the client something actionable instead of "An internal server error occurred."
    throw new HttpError("Could not reach the search backend to compute this TAM — try again in a moment.", 502, {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Does an activation's captured snapshot fall inside the TAM's industry/country/employee filter? */
function matchesFilterConfig(snapshot: Record<string, unknown>, cfg: TamFilterConfig): boolean {
  const industry = typeof snapshot.industry === "string" ? snapshot.industry : undefined;
  const country = typeof snapshot.country === "string" ? snapshot.country : undefined;
  const employeeCount = typeof snapshot.employeeCount === "number" ? snapshot.employeeCount : undefined;

  // Same meaning-based match the corpus count uses, so "UK" covers a prospect saved as "United Kingdom".
  if (cfg.industries?.length && (!industry || !industryInFilter(industry, cfg.industries))) return false;
  if (cfg.countries?.length && (!country || !countryInFilter(country, cfg.countries))) return false;
  if (cfg.minEmployees != null && (employeeCount == null || employeeCount < cfg.minEmployees)) return false;
  if (cfg.maxEmployees != null && (employeeCount == null || employeeCount > cfg.maxEmployees)) return false;
  return true;
}

/**
 * R12.2 — workspace-local coverage funnel: of this workspace's activated prospects that fall
 * inside the TAM's segment, how many progressed through enrichment/sequence/reply/deal.
 * Computed from Postgres (not the corpus) since this is inherently workspace-scoped data.
 */
async function computeCoverage(db: Db, workspaceId: string, filterConfig: TamFilterConfig, totalCount: number): Promise<CoverageFunnel> {
  const activations = await db
    .select({ id: prospectActivations.id, prospectId: prospectActivations.prospectId, companyId: prospectActivations.companyId, snapshot: prospectActivations.snapshot })
    .from(prospectActivations)
    .where(scopedTo(prospectActivations, workspaceId));

  const inTam = activations.filter((a) => matchesFilterConfig((a.snapshot as Record<string, unknown>) ?? {}, filterConfig));
  if (inTam.length === 0) return { ...EMPTY_COVERAGE, total: totalCount };

  const prospectIds = inTam.map((a) => a.prospectId);
  // company_id is nullable since ENR-01; activations without a company cannot match a deal.
  const companyIds = [...new Set(inTam.map((a) => a.companyId).filter((id): id is string => id !== null))];

  const [enrichedRows, sequencedRows, threadRows, dealCompanyRows] = await Promise.all([
    db
      .select({ prospectId: enrichmentJobs.prospectId })
      .from(enrichmentJobs)
      .where(scopedTo(enrichmentJobs, workspaceId, eq(enrichmentJobs.status, "completed"), inArray(enrichmentJobs.prospectId, prospectIds))),
    db
      .select({ prospectId: sequenceEnrollments.prospectId })
      .from(sequenceEnrollments)
      .where(scopedTo(sequenceEnrollments, workspaceId, inArray(sequenceEnrollments.prospectId, prospectIds))),
    db
      .select({ prospectId: inboxThreads.prospectId })
      .from(inboxThreads)
      .where(scopedTo(inboxThreads, workspaceId, inArray(inboxThreads.prospectId, prospectIds))),
    db
      .select({ sourceProspectCompanyId: companies.sourceProspectCompanyId })
      .from(deals)
      .innerJoin(companies, eq(companies.id, deals.companyId))
      .where(scopedTo(deals, workspaceId, inArray(companies.sourceProspectCompanyId, companyIds))),
  ]);

  const enrichedSet = new Set(enrichedRows.map((r) => r.prospectId));
  const contactedSet = new Set(sequencedRows.map((r) => r.prospectId));
  const repliedSet = new Set(
    threadRows.filter((r) => r.prospectId).map((r) => r.prospectId as string)
  );
  const dealCompanySet = new Set(dealCompanyRows.map((r) => r.sourceProspectCompanyId).filter((v): v is string => v != null));

  return {
    total: totalCount,
    activated: inTam.length,
    enriched: inTam.filter((a) => enrichedSet.has(a.prospectId)).length,
    contacted: inTam.filter((a) => contactedSet.has(a.prospectId)).length,
    replied: inTam.filter((a) => repliedSet.has(a.prospectId)).length,
    deal: inTam.filter((a) => a.companyId !== null && dealCompanySet.has(a.companyId)).length,
  };
}

export async function listTams(db: Db, workspaceId: string): Promise<TamDto[]> {
  const rows = await db.select().from(tams).where(scopedTo(tams, workspaceId));
  return rows.map(toDto);
}

export async function getTam(db: Db, workspaceId: string, id: string): Promise<TamDto | null> {
  const [row] = await db.select().from(tams).where(scopedById(tams, workspaceId, id)).limit(1);
  return row ? toDto(row) : null;
}

/** R12.1 create + R12.2 initial coverage. `filterConfig` override, or the current workspace ICP. */
export async function createTam(
  db: Db,
  env: Env,
  workspaceId: string,
  input: { name: string; filterConfig?: TamFilterConfig },
  createdBy?: string
): Promise<TamDto> {
  if (!input.name?.trim()) throw new HttpError("name is required", 422);

  const effectiveFilter = input.filterConfig ?? icpToFilterConfig(await getWorkspaceIcp(db, workspaceId));
  const { total, segments, source } = await runAggregate(env, toSearchFilters(effectiveFilter));
  const coverage = await computeCoverage(db, workspaceId, effectiveFilter, total);

  const [row] = await db
    .insert(tams)
    .values({
      workspaceId,
      name: input.name.trim(),
      filterConfig: input.filterConfig ?? null,
      totalCount: total,
      segmentBreakdown: segments,
      coverage,
      dataSource: source,
      lastComputedAt: new Date(),
      createdBy: createdBy ?? null,
    })
    .returning();
  return toDto(row!);
}

/** R12.1/R12.2 — re-run both the corpus aggregation and the coverage funnel together. */
export async function recomputeTam(db: Db, env: Env, workspaceId: string, id: string): Promise<TamDto> {
  const existing = await getTam(db, workspaceId, id);
  if (!existing) throw new HttpError("tam_not_found", 404);

  const effectiveFilter = existing.filterConfig ?? icpToFilterConfig(await getWorkspaceIcp(db, workspaceId));
  const { total, segments, source } = await runAggregate(env, toSearchFilters(effectiveFilter));
  const coverage = await computeCoverage(db, workspaceId, effectiveFilter, total);

  const [row] = await db
    .update(tams)
    .set({
      totalCount: total,
      segmentBreakdown: segments,
      coverage,
      dataSource: source,
      lastComputedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(scopedById(tams, workspaceId, id))
    .returning();
  return toDto(row!);
}

/**
 * R12.3 — "drill into a segment as a live, filtered dynamic list." Rather than a bespoke
 * TAM-specific export/push-to-sequence path, this narrows the TAM's filter to one segment
 * (or leaves it as the whole TAM when no dimension/value given) and hands it to the existing
 * smart-list pipeline — which already supports run, CSV export, and pushing into a sequence.
 */
export async function drillIntoTamSegment(
  db: Db,
  workspaceId: string,
  id: string,
  input: { name: string; dimension?: "industry" | "size" | "geo"; value?: string }
): Promise<SmartListRecord> {
  const tam = await getTam(db, workspaceId, id);
  if (!tam) throw new HttpError("tam_not_found", 404);

  const baseFilter = tam.filterConfig ?? icpToFilterConfig(await getWorkspaceIcp(db, workspaceId));
  const filters = toSearchFilters(baseFilter);
  if (input.dimension === "industry" && input.value) filters.industries = [input.value];
  if (input.dimension === "geo" && input.value) filters.countries = [input.value];
  // "size" segments come from employeeBucket, which the search filter model doesn't expose as
  // a discrete term filter today — that segment still drills in as the whole TAM's filter.

  return createSmartList(db, workspaceId, input.name, filters);
}
