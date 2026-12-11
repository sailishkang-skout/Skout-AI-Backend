// cSpell:ignore opensearch OPENSEARCH
import { seniorityEnum, type SearchProspectsRequest, type SearchProspectsResponse } from "@skout/shared";
import {
  buildDemoCorpus,
  filterDemoCorpus,
  bulkCreateProspects,
  getProspectById as osGetById,
  searchProspects as osSearch,
  type OpenSearchConfig,
  type ProspectDocument,
  type SearchFilters,
} from "@skout/opensearch";
import { createLogger } from "@skout/observability";
import type { Db } from "@skout/db";
import type { Env } from "../config/env.js";
import { HttpError } from "../utils/http.js";
import { createHash } from "node:crypto";
import { getRedis } from "../lib/redis.js";
import { hashSearchFilters } from "./recent-searches.service.js";
import {
  enabledVendors,
  fetchWizaDeepList,
  mergePeople,
  searchVendors,
  toProspectDocument,
  wizaDeepMax,
  type VendorCallRecorder,
} from "./vendor-search.service.js";
import { createProviderCostRecorder, type ProviderCall, type ProviderCostContext } from "./provider-cost.service.js";
import { suppressedEmailsAmong } from "./suppression.service.js";

/** Who a search runs for, so the vendor calls it triggers can be costed (PAPI-013). */
export type SearchCostContext = Omit<ProviderCostContext, "source"> & {
  /**
   * PAPI-051 (PRD §9.6): leave out people whose email this workspace has suppressed. Used by the
   * public API; the app's own search is unchanged.
   */
  excludeSuppressed?: boolean;
};
import { 
  listSignalsForEntities, 
  computeSignalStackScore, 
  signalStackWeightsFromEnv,
  type SignalStackScore 
} from "./signal.service.js";

/** Seniority tiers treated as a reachable decision-maker (matches signal.service.ts) */
const DECISION_MAKER_SENIORITIES = new Set([
  "founder",
  "co_founder",
  "ceo",
  "c_level",
  "vp",
  "director",
  "head",
]);

const log = createLogger("search.service");

let cachedDemoCorpus: ProspectDocument[] | null = null;

function demoCorpus(env: Env): ProspectDocument[] {
  if (!cachedDemoCorpus) {
    cachedDemoCorpus = buildDemoCorpus(env.DEMO_CORPUS_SIZE);
  }
  return cachedDemoCorpus;
}

function osConfig(env: Env): OpenSearchConfig | null {
  if (!env.OPENSEARCH_URL) return null;
  return {
    url: env.OPENSEARCH_URL,
    username: env.OPENSEARCH_USERNAME,
    password: env.OPENSEARCH_PASSWORD,
    index: env.OPENSEARCH_INDEX,
  };
}

/** dataSource of documents indexed from LinkedIn profile captures. */
export const LINKEDIN_CAPTURE_SOURCE = "linkedin_capture";

function toFilters(body: SearchProspectsRequest): SearchFilters {
  const f = body.filters ?? {};
  return {
    query: body.query,
    fullName: f.fullName,
    jobTitle: f.jobTitle,
    department: f.department,
    seniority: f.seniority,
    jobFunction: f.jobFunction,
    emailAvailable: f.emailAvailable,
    phoneAvailable: f.phoneAvailable,
    linkedInAvailable: f.linkedInAvailable,
    minYearsAtCompany: f.minYearsAtCompany,
    minYearsInRole: f.minYearsInRole,
    minTotalYearsExperience: f.minTotalYearsExperience,
    previousCompany: f.previousCompany,
    minFoundedYear: f.minFoundedYear,
    maxFoundedYear: f.maxFoundedYear,
    minHeadcountGrowth: f.minHeadcountGrowth,
    companyEmailProvider: f.companyEmailProvider,
    minIntentScore: f.minIntentScore,
    excludeDuplicates: f.excludeDuplicates,
    maxPerCompany: f.maxPerCompany,
    contactSignals: f.contactSignals,
    companyName: f.companyName,
    companyDomain: f.companyDomain,
    keyword: f.keyword,
    industry: f.industry,
    subIndustry: f.subIndustry,
    country: f.country,
    state: f.state,
    city: f.city,
    minEmployees: f.minEmployees,
    maxEmployees: f.maxEmployees,
    companyStage: f.companyStage,
    lastFundingRound: f.lastFundingRound,
    minRevenue: f.minRevenue,
    maxRevenue: f.maxRevenue,
    currentlyHiring: f.currentlyHiring,
    hiringDepartments: f.hiringDepartments,
    companySignals: f.companySignals,
    industries: f.industries,
    countries: f.countries,
    seniorities: f.seniorities,
    employeeBuckets: f.employeeBuckets,
    tech: f.tech,
    signal: f.signal,
  };
}

const VALID_SENIORITIES = new Set(seniorityEnum.options);

function recordTypeFor(doc: ProspectDocument): "person" | "company" {
  if (doc.title || doc.email || doc.fullName) return "person";
  return "company";
}

function mapDocToSummary(doc: ProspectDocument, signalStackScore?: SignalStackScore) {
  return {
    prospectId: doc.prospectId,
    companyId: doc.companyId,
    fullName: doc.fullName ?? doc.companyName ?? "Unknown",
    title: doc.title ?? "",
    seniority: VALID_SENIORITIES.has(doc.seniority as (typeof seniorityEnum.options)[number])
      ? (doc.seniority as (typeof seniorityEnum.options)[number])
      : ("unknown" as const),
    country: doc.country ?? "",
    industry: doc.industry ?? "",
    companyDomain: doc.companyDomain,
    companyName: doc.companyName,
    linkedinUrl: doc.linkedinUrl,
    city: doc.city,
    origin: doc.dataSource === LINKEDIN_CAPTURE_SOURCE ? ("extension" as const) : undefined,
    recordType: recordTypeFor(doc),
    employeeCount: doc.employeeCount,
    // Fit score: ICP/firmographic match (original icpScore)
    fitScore: doc.icpScore,
    // Timing score: signal-stacking score
    timingScore: signalStackScore?.score,
    // Keep existing fields for backward compatibility temporarily
    icpScore: doc.icpScore,
    intentScore: doc.intentScore,
    painPoints: doc.painPoints,
    outreachReadiness: doc.outreachReadiness,
    signals: doc.signals?.slice(0, 5),
    techStack: doc.techStack?.slice(0, 6),
    updatedAt: doc.updatedAt,
  };
}

function mapDocToDetail(doc: ProspectDocument, signalStackScore?: SignalStackScore) {
  return {
    ...mapDocToSummary(doc, signalStackScore),
    signals: doc.signals,
    techStack: doc.techStack,
    email: doc.email,
    phone: doc.phone,
    linkedinUrl: doc.linkedinUrl,
    department: doc.department,
    jobFunction: doc.jobFunction,
    subIndustry: doc.subIndustry,
    state: doc.state,
    city: doc.city,
    employeeBucket: doc.employeeBucket,
    companyStage: doc.companyStage,
    annualRevenue: doc.annualRevenue,
    lastFundingRound: doc.lastFundingRound,
    lastFundingDate: doc.lastFundingDate,
    totalFunding: doc.totalFunding,
    currentlyHiring: doc.currentlyHiring,
    foundedYear: doc.foundedYear,
    headcountGrowth: doc.headcountGrowth,
    companyEmailProvider: doc.companyEmailProvider,
    yearsAtCompany: doc.yearsAtCompany,
    yearsInRole: doc.yearsInRole,
    totalYearsExperience: doc.totalYearsExperience,
    previousCompany: doc.previousCompany,
  };
}

function normalizeSeniority(value: unknown): (typeof seniorityEnum.options)[number] {
  const raw = typeof value === "string" ? value.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
  return VALID_SENIORITIES.has(raw as (typeof seniorityEnum.options)[number])
    ? (raw as (typeof seniorityEnum.options)[number])
    : ("unknown" as const);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Build a prospect detail from a stored activation snapshot (LinkedIn capture / manual add). */
export function buildDetailFromSnapshot(
  prospectId: string,
  companyId: string,
  snapshot: Record<string, unknown>,
  updatedAt?: string
) {
  const fullName = str(snapshot.fullName) ?? str(snapshot.companyName) ?? "Unknown";
  const company = (snapshot.company as Record<string, unknown> | undefined) ?? undefined;
  return {
    prospectId,
    companyId,
    fullName,
    title: str(snapshot.title) ?? str(snapshot.headline) ?? "",
    seniority: normalizeSeniority(snapshot.seniority),
    country: str(snapshot.country) ?? "",
    industry: str(snapshot.industry) ?? str(company?.industry) ?? "",
    companyDomain: str(snapshot.companyDomain) ?? "",
    companyName: str(snapshot.companyName) ?? str(company?.name),
    recordType: "person" as const,
    employeeCount: typeof snapshot.employeeCount === "number" ? snapshot.employeeCount : undefined,
    updatedAt: updatedAt ?? new Date().toISOString(),
    email: str(snapshot.email),
    phone: str(snapshot.phone),
    linkedinUrl: str(snapshot.linkedinUrl),
    city: str(snapshot.city),
    state: str(snapshot.state),
  };
}

/**
 * Search service — OpenSearch corpus with demo fallback when OPENSEARCH_URL unset.
 */
const DEEP_CLAIM_TTL_SECONDS = 7 * 24 * 3600;
const deepClaims = new Map<string, number>();

function deepClaimKey(filters: unknown): string {
  return `deep-fetch:${createHash("sha256").update(JSON.stringify(filters)).digest("hex")}`;
}

const COMPANY_SIZE_CLAIM_TTL_SECONDS = 30 * 24 * 3600;

/** True the first time a company domain is offered for a size lookup in 30 days (needs Redis). */
async function claimCompanySizeLookup(env: Env, domain: string): Promise<boolean> {
  const redis = getRedis(env);
  if (!redis) return false; // no shared memo: don't risk paying for the same miss on every search
  try {
    if (redis.status === "wait") await redis.connect();
    return (await redis.set(`company-size:tried:${domain}`, "1", "EX", COMPANY_SIZE_CLAIM_TTL_SECONDS, "NX")) === "OK";
  } catch {
    return false;
  }
}

/**
 * Vendor results arrive without a company size (Wiza's search never returns one), so a TAM or a
 * size filter could not count them until the backfill was rerun. Look their companies up now,
 * off the request path; the search response does not wait for it.
 */
function sizeVendorCompaniesInBackground(env: Env, cfg: OpenSearchConfig, docs: ProspectDocument[]): void {
  void (async () => {
    // Loaded lazily: the enrichment module graph imports this file.
    const [{ createRegistryFromConfig }, { palConfigFromEnv }, { sizeNewCompanies }] = await Promise.all([
      import("@skout/pal"),
      import("./enrichment/index.js"),
      import("./enrichment/company-size-backfill.service.js"),
    ]);
    const providers = createRegistryFromConfig(palConfigFromEnv(env)).firmographics;
    await sizeNewCompanies(cfg, providers, docs, (domain) => claimCompanySizeLookup(env, domain));
  })().catch((err: unknown) => log.warn("sizing new vendor companies failed", { err }));
}

/** True for the first caller per search for a week, so one search never creates a second paid list. */
async function claimDeepFetch(env: Env, key: string): Promise<boolean> {
  const redis = getRedis(env);
  if (redis) {
    try {
      if (redis.status === "wait") await redis.connect();
      return (await redis.set(key, "1", "EX", DEEP_CLAIM_TTL_SECONDS, "NX")) === "OK";
    } catch {
      // fall through to the in-process claim
    }
  }
  const now = Date.now();
  const expires = deepClaims.get(key);
  if (expires && expires > now) return false;
  deepClaims.set(key, now + DEEP_CLAIM_TTL_SECONDS * 1000);
  return true;
}

async function releaseDeepFetch(env: Env, key: string): Promise<void> {
  deepClaims.delete(key);
  const redis = getRedis(env);
  if (redis) await redis.del(key).catch(() => undefined);
}

/** Vendor pages already paid for. A re-run of the same search page within 10 days is served from our index. */
const VENDOR_PAGE_TTL_SECONDS = 10 * 24 * 3600;
const vendorPages = new Map<string, number>();
const VENDOR_PAGE_MAX_ENTRIES = 5000;

export function vendorPageKey(filters: unknown, page: number, pageSize: number): string {
  return `vendor-page:${hashSearchFilters(filters)}:${page}:${pageSize}`;
}

export async function wasVendorPageFetched(env: Env, key: string): Promise<boolean> {
  const redis = getRedis(env);
  if (redis) {
    try {
      if (redis.status === "wait") await redis.connect();
      return (await redis.exists(key)) === 1;
    } catch {
      // fall through to the in-process memo
    }
  }
  const expires = vendorPages.get(key);
  if (expires && expires > Date.now()) return true;
  vendorPages.delete(key);
  return false;
}

export async function markVendorPageFetched(env: Env, key: string): Promise<void> {
  const now = Date.now();
  if (vendorPages.size >= VENDOR_PAGE_MAX_ENTRIES) {
    for (const [k, expires] of vendorPages) if (expires <= now) vendorPages.delete(k);
  }
  vendorPages.set(key, now + VENDOR_PAGE_TTL_SECONDS * 1000);
  const redis = getRedis(env);
  if (redis) {
    try {
      if (redis.status === "wait") await redis.connect();
      await redis.set(key, "1", "EX", VENDOR_PAGE_TTL_SECONDS);
    } catch {
      // the in-process memo above still covers this instance
    }
  }
}

/** Test-only: forget the in-process vendor-page memo. */
export function resetVendorPageMemoForTests(): void {
  vendorPages.clear();
}

export class SearchService {
  constructor(private readonly env: Env, private readonly db: Db) {}

  /** Emails of documents seen in this search (summaries don't carry them), for the suppression filter. */
  private readonly emailsByProspect = new Map<string, string>();
  private rememberEmails(docs: { prospectId: string; email?: string }[]) {
    for (const d of docs) if (d.email) this.emailsByProspect.set(d.prospectId, d.email);
  }

  /**
   * §8.2 SS-04 — same per-hit signal-stack computation `searchProspects` already does for list
   * results, but for a single doc, so `timingScore` isn't silently undefined on detail/lookup
   * responses just because they take a different code path through this service.
   */
  private async computeStackScoreForDoc(doc: ProspectDocument, workspaceId?: string): Promise<SignalStackScore | undefined> {
    // R1 — signals are workspace-private: without a workspace there is no stack score.
    if (!workspaceId || !this.db || typeof this.db.select !== "function") return undefined;

    const entityIds = [doc.prospectId];
    if (doc.companyId && doc.companyId !== doc.prospectId) entityIds.push(doc.companyId);
    const byEntity = await listSignalsForEntities(this.db, workspaceId, entityIds);
    const mergedSignals = [
      ...(byEntity.get(doc.prospectId) ?? []),
      ...(doc.companyId && doc.companyId !== doc.prospectId ? (byEntity.get(doc.companyId) ?? []) : []),
    ];
    const reachableDecisionMaker = Boolean(
      doc.seniority && DECISION_MAKER_SENIORITIES.has(doc.seniority.toLowerCase())
    );
    return computeSignalStackScore(mergedSignals, {
      weights: signalStackWeightsFromEnv(this.env),
      reachableDecisionMaker,
    });
  }

  /**
   * A few people to show before anyone has searched. Reads our own index only: it never calls a
   * vendor and never costs credits. LinkedIn captures are left out, since each belongs to the
   * workspace that captured it.
   */
  async previewProspects(limit: number) {
    const cfg = osConfig(this.env);
    if (!cfg) return demoCorpus(this.env).slice(0, limit).map((doc) => mapDocToSummary(doc));
    const res = await osSearch(cfg, { dataSource: ["vendor"], stableOrder: true }, 1, limit);
    return res.hits.slice(0, limit).map((doc) => mapDocToSummary(doc));
  }

  /** True when this id resolves to a real OpenSearch/demo doc (not the hardcoded fallback). */
  async findExistingProspect(prospectId: string, workspaceId?: string) {
    const cfg = osConfig(this.env);
    if (cfg) {
      const doc = await osGetById(cfg, prospectId).catch(() => null);
      if (doc) return mapDocToDetail(doc, await this.computeStackScoreForDoc(doc, workspaceId));
    }
    const doc = demoCorpus(this.env).find((row) => row.prospectId === prospectId);
    return doc ? mapDocToDetail(doc, await this.computeStackScoreForDoc(doc, workspaceId)) : null;
  }

  /**
   * @param ctx who the search runs for; vendor calls it triggers are recorded against this
   *   workspace (and API key / request, for public API calls) in provider_cost_events (PAPI-013).
   */
  async searchProspects(body: SearchProspectsRequest, ctx: SearchCostContext = {}): Promise<SearchProspectsResponse> {
    const page = body.page ?? 1;
    const pageSize = body.pageSize ?? 25;
    const cfg = osConfig(this.env);

    // Real data: when any vendor key is configured, serve real people only — from our own
    // index first (free), topping up from Wiza/ContactOut/Datagma when the index is thin.
    if (enabledVendors(this.env).length > 0) {
      const calls: ProviderCall[] = [];
      try {
        const res = await this.vendorBackedSearch(body, page, pageSize, cfg, (call) => calls.push(call));
        return ctx.excludeSuppressed && ctx.workspaceId ? await this.withoutSuppressed(res, ctx.workspaceId) : res;
      } finally {
        if (calls.length > 0) {
          await createProviderCostRecorder(this.db, this.env.PROVIDER_UNIT_COSTS_JSON)(calls, { source: "search", ...ctx });
        }
      }
    }

    if (cfg) {
      try {
        const res = await osSearch(cfg, toFilters(body), page, pageSize);
        log.debug("prospect search completed", {
          page,
          pageSize,
          total: res.total,
          source: "opensearch",
        });

        let results;
        // Only load signals and compute stack scores if this.db is a valid database instance
        if (ctx.workspaceId && this.db && typeof this.db.select === "function") {
          // Batch load all signals for entities in search results to compute signal stack scores
          const entityIds = new Set<string>();
          res.hits.forEach(hit => {
            entityIds.add(hit.prospectId);
            if (hit.companyId && hit.companyId !== hit.prospectId) {
              entityIds.add(hit.companyId);
            }
          });

          // Compute which entities have reachable decision-makers
          const reachableDecisionMakerByEntity = new Set<string>();
          res.hits.forEach(hit => {
            if (hit.seniority && DECISION_MAKER_SENIORITIES.has(hit.seniority.toLowerCase())) {
              reachableDecisionMakerByEntity.add(hit.companyId);
            }
          });

          // Load all signals from database
          const byEntity = await listSignalsForEntities(this.db, ctx.workspaceId, Array.from(entityIds));
          const weights = signalStackWeightsFromEnv(this.env);

          // Compute signal stack score for each hit
          results = res.hits.map(hit => {
            // Merge prospect and company signals
            const mergedSignals = [
              ...(byEntity.get(hit.prospectId) ?? []),
              ...(hit.companyId && hit.companyId !== hit.prospectId ? (byEntity.get(hit.companyId) ?? []) : []),
            ];
            // Compute stack score
            const stackScore = computeSignalStackScore(mergedSignals, {
              weights,
              reachableDecisionMaker: reachableDecisionMakerByEntity.has(hit.companyId),
            });
            return mapDocToSummary(hit, stackScore);
          });
        } else {
          // Fallback for tests/demo mode where database isn't fully initialized
          log.debug("Database not available, skipping signal stack score calculation", { page, pageSize });
          results = res.hits.map(hit => mapDocToSummary(hit));
        }

        return {
          results,
          total: res.total,
          page,
          pageSize,
          cached: false,
          source: "opensearch" as const,
        };
      } catch (err) {
        log.error("prospect search failed", err, { page, pageSize });
        throw new HttpError(
          "search_index_unavailable",
          502,
          err instanceof Error ? err.message : "OpenSearch query failed"
        );
      }
    }

    return this.demoSearch(body, page, pageSize);
  }

  /**
   * Index-first, vendor-top-up search. Stored vendor docs (dataSource "vendor") cost nothing to
   * serve. Only when the index can't fill the requested page do we spend vendor credits (page N
   * asks ContactOut for page N), and every result is saved create-only so later searches — and
   * deeper pages — are answered from our own index. Index order is oldest-first so pages stay
   * stable while the index grows.
   */
  private async vendorBackedSearch(
    body: SearchProspectsRequest,
    page: number,
    pageSize: number,
    cfg: OpenSearchConfig | null,
    onCall?: VendorCallRecorder
  ): Promise<SearchProspectsResponse> {
    const filters = toFilters(body);
    // Real people only: vendor results and LinkedIn captures from every workspace.
    const storedFilters = { ...filters, dataSource: ["vendor", LINKEDIN_CAPTURE_SOURCE], stableOrder: true };
    const lookup = async () => {
      if (!cfg) return { hits: [] as ProspectDocument[], total: 0, ok: false };
      try {
        return { ...(await osSearch(cfg, storedFilters, page, pageSize)), ok: true };
      } catch (err) {
        log.error("stored vendor-prospect lookup failed", err, { page, pageSize });
        return { hits: [] as ProspectDocument[], total: 0, ok: false };
      }
    };

    let stored = await lookup();
    this.rememberEmails(stored.hits);
    if (stored.hits.length >= pageSize) {
      return {
        results: stored.hits.map((h) => ({ ...mapDocToSummary(h), resultSource: "index" as const })),
        sourceCounts: { index: stored.hits.length, vendor: 0 },
        total: stored.total,
        page,
        pageSize,
        cached: false,
        source: "opensearch",
      };
    }

    const memoKey = vendorPageKey(filters, page, pageSize);
    // Only trust the memo when the index answered; otherwise an empty page would be served for 10 days.
    if (stored.ok && (await wasVendorPageFetched(this.env, memoKey))) {
      // Vendors were already asked for this exact page; don't pay for it again.
      return {
        results: stored.hits.map((h) => ({ ...mapDocToSummary(h), resultSource: "index" as const })),
        sourceCounts: { index: stored.hits.length, vendor: 0 },
        total: stored.total,
        page,
        pageSize,
        cached: false,
        source: "opensearch",
      };
    }

    const outcome = await searchVendors(this.env, filters, pageSize, page, onCall);
    const vendorSucceeded = outcome.attempted.length > outcome.failed.length;
    if (outcome.attempted.length > 0 && outcome.failed.length === outcome.attempted.length && stored.hits.length === 0) {
      // Provider names and errors are logged by searchVendors; the user only needs to know to retry.
      throw new HttpError("vendor_search_unavailable", 502, "Prospect data is temporarily unavailable. Please try again.");
    }

    // The first page beyond what we already hold pulls the rest of this search (up to the cap) in
    // one go, once per search; every later page is then served from our own index.
    let people = outcome.people;
    let deepFailed = false;
    const deepMax = wizaDeepMax(this.env);
    if (page > 1 && deepMax > 0 && (page - 1) * pageSize < deepMax) {
      const claim = deepClaimKey(filters);
      if (await claimDeepFetch(this.env, claim)) {
        try {
          people = mergePeople([...people, ...(await fetchWizaDeepList(this.env, filters, deepMax, { onCall }))]);
        } catch (err) {
          log.error("deeper results fetch failed", err, { page });
          deepFailed = true;
          await releaseDeepFetch(this.env, claim);
        }
      }
    }

    const fresh = people.map(toProspectDocument);
    this.rememberEmails(fresh);
    let hits = stored.hits;
    let total = Math.max(stored.total, outcome.total ?? 0);
    let persisted = fresh.length === 0;
    if (fresh.length > 0) {
      if (cfg) {
        try {
          const r = await bulkCreateProspects(cfg, fresh);
          log.info("vendor prospects saved", { ...r, vendors: outcome.attempted, page });
          persisted = true;
          sizeVendorCompaniesInBackground(this.env, cfg, fresh);
          stored = await lookup(); // now includes the new docs, in stable order
          this.rememberEmails(stored.hits);
          hits = stored.hits;
        } catch (err) {
          log.error("saving vendor prospects failed", err);
        }
      }
      if (hits.length === 0) hits = fresh.slice(0, pageSize); // no index / save failed: serve directly
      total = Math.max(total, stored.total, hits.length);
    }

    // Memoize only once the people this page paid for are in our index, so a re-run can be served from it.
    if (cfg && vendorSucceeded && persisted && !deepFailed) await markVendorPageFetched(this.env, memoKey);

    // PAPI-050: a result is "vendor" when a vendor call in this request returned it, else "index".
    const fromVendors = new Set(fresh.map((d) => d.prospectId));
    const results = hits.map((h) => ({ ...mapDocToSummary(h), resultSource: fromVendors.has(h.prospectId) ? ("vendor" as const) : ("index" as const) }));
    const vendorCount = results.filter((r) => r.resultSource === "vendor").length;
    return {
      results,
      sourceCounts: { index: results.length - vendorCount, vendor: vendorCount },
      total,
      page,
      pageSize,
      cached: false,
      source: fresh.length > 0 ? "vendor" : "opensearch",
    };
  }

  /** Drops results whose email the workspace has suppressed, and recounts the sources. */
  private async withoutSuppressed(res: SearchProspectsResponse, workspaceId: string): Promise<SearchProspectsResponse> {
    const emails = new Map<string, string>();
    for (const r of res.results) {
      const email = (r as { email?: string }).email ?? this.emailsByProspect.get(r.prospectId);
      if (email) emails.set(r.prospectId, email.toLowerCase());
    }
    if (emails.size === 0 || !this.db || typeof this.db.select !== "function") return res;
    const suppressed = await suppressedEmailsAmong(this.db, workspaceId, [...emails.values()]);
    if (suppressed.size === 0) return res;
    const results = res.results.filter((r) => !suppressed.has(emails.get(r.prospectId) ?? ""));
    const vendor = results.filter((r) => r.resultSource === "vendor").length;
    return { ...res, results, sourceCounts: res.sourceCounts ? { index: results.length - vendor, vendor } : undefined };
  }

  async getProspectById(prospectId: string, workspaceId?: string) {
    const cfg = osConfig(this.env);
    if (cfg) {
      const doc = await osGetById(cfg, prospectId).catch(() => null);
      if (doc) return mapDocToDetail(doc, await this.computeStackScoreForDoc(doc, workspaceId));
    }

    const doc = demoCorpus(this.env).find((row) => row.prospectId === prospectId);
    if (doc) return mapDocToDetail(doc, await this.computeStackScoreForDoc(doc, workspaceId));

    return null;
  }

  private demoSearch(body: SearchProspectsRequest, page: number, pageSize: number): SearchProspectsResponse {
    const filtered = filterDemoCorpus(demoCorpus(this.env), toFilters(body));
    // Compute which entities have reachable decision-makers for signal stack consistency
    const reachableDecisionMakerByEntity = new Set<string>();
    filtered.forEach(hit => {
      if (hit.seniority && DECISION_MAKER_SENIORITIES.has(hit.seniority.toLowerCase())) {
        reachableDecisionMakerByEntity.add(hit.companyId);
      }
    });
    const weights = signalStackWeightsFromEnv(this.env);
    const start = (page - 1) * pageSize;
    const slice = filtered.slice(start, start + pageSize);
    return {
      results: slice.map(hit => {
        // Compute dummy stack score for consistency with OpenSearch path
        const stackScore = computeSignalStackScore([], {
          weights,
          reachableDecisionMaker: reachableDecisionMakerByEntity.has(hit.companyId),
        });
        return mapDocToSummary(hit, stackScore);
      }),
      total: filtered.length,
      page,
      pageSize,
      cached: false,
      source: "demo" as const,
    };
  }
}

export function createSearchService(env: Env, db: Db) {
  return new SearchService(env, db);
}