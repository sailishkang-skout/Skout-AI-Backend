// cSpell:ignore wiza datagma contactout linkedin
import { createHash } from "node:crypto";
import { generateCompanyId, normalizeDomain } from "@skout/shared";
import type { ProspectDocument, SearchFilters } from "@skout/opensearch";
import { createLogger } from "@skout/observability";
import type { Env } from "../config/env.js";
import type { ProviderCall } from "./provider-cost.service.js";

const log = createLogger("vendor-search.service");

/** Vendors that offer a people-search API we can call. Datagma has no find_people route on its
 *  gateway for our account (404), so it is used for phone reveal only. */
export type VendorName = "wiza" | "contactout";

/** A person as returned by a vendor search — identity/company only, no contact details. */
export interface VendorPerson {
  vendor: VendorName;
  fullName: string;
  title?: string;
  linkedinUrl?: string;
  companyName?: string;
  companyDomain?: string;
  industry?: string;
  country?: string;
  location?: string;
  seniority?: string;
  employeeCount?: number;
  /** Company-size band ("51-200") when the vendor gives a band and no count. */
  employeeBucket?: string;
}

/**
 * A vendor's company size as a count (50, "1,200") or a band ("51-200", "51 - 200 employees",
 * "10001+"). ContactOut sends a number; Wiza's list contacts send strings in either form.
 */
export function vendorCompanySize(size: unknown, range?: unknown): { employeeCount?: number; employeeBucket?: string } {
  for (const raw of [size, range]) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return { employeeCount: Math.round(raw) };
    if (typeof raw !== "string") continue;
    const text = raw.replace(/,/g, "").trim();
    if (/^\d+$/.test(text) && Number(text) > 0) return { employeeCount: Number(text) };
    const band = text.match(/^(\d+)\s*-\s*(\d+)/);
    if (band) return { employeeBucket: `${band[1]}-${band[2]}` };
    const open = text.match(/^(\d+)\s*\+/);
    if (open) return { employeeBucket: `${open[1]}+` };
  }
  return {};
}

export interface VendorSearchOutcome {
  people: VendorPerson[];
  /** Largest total-match count any vendor reported (undefined if none reported one). */
  total?: number;
  /** Vendors that were attempted, and which of them errored. */
  attempted: VendorName[];
  /**
   * `retryable` is false when sending the same search again cannot help: the vendor rejected the
   * request (4xx other than 429) or our key cannot serve real results.
   */
  failed: { vendor: VendorName; error: string; retryable: boolean }[];
}

/** A vendor call that failed, and whether sending the same request again could succeed. */
export class VendorCallError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean
  ) {
    super(message);
    this.name = "VendorCallError";
  }
}

/** Timeouts, network errors and anything unrecognised count as worth retrying. */
const isRetryable = (err: unknown): boolean => !(err instanceof VendorCallError) || err.retryable;

type Json = Record<string, unknown>;

/** Reports each external vendor call, so its cost can be recorded (PAPI-013). Must not throw. */
export type VendorCallRecorder = (call: ProviderCall) => void;

const TIMEOUT_MS = 15_000;

function isLive(key: string | undefined): key is string {
  if (!key?.trim()) return false;
  return !["replace-me", "changeme", "placeholder"].includes(key.trim().toLowerCase());
}

/** Vendors we have a live key for. */
export function enabledVendors(env: Env): VendorName[] {
  const out: VendorName[] = [];
  if (isLive(env.WIZA_API_KEY)) out.push("wiza");
  if (isLive(env.CONTACTOUT_API_KEY)) out.push("contactout");
  return out;
}

async function http<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) {
    // 429 and 5xx are passing; any other 4xx means this exact request will keep failing.
    const retryable = res.status === 429 || res.status >= 500;
    throw new VendorCallError(`HTTP ${res.status} ${res.statusText} from ${new URL(url).host}`, retryable);
  }
  return (await res.json()) as T;
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

const root = (u: string) => u.replace(/\/$/, "");

/** Wiza returns LinkedIn URLs without a scheme; the UI needs a clickable absolute URL. */
const absoluteUrl = (v: string | undefined): string | undefined =>
  v ? (/^https?:\/\//i.test(v) ? v : `https://${v.replace(/^\/+/, "")}`) : undefined;

// ---------------------------------------------------------------------------
// Filter translation helpers
// ---------------------------------------------------------------------------

/** Skout seniority → Wiza job_title_level. */
const WIZA_LEVEL: Record<string, string> = {
  founder: "Owner",
  co_founder: "Owner",
  ceo: "CXO",
  c_level: "CXO",
  vp: "VP",
  director: "Director",
  head: "Director",
  manager: "Manager",
  individual_contributor: "Senior",
};

/** Skout seniority → ContactOut seniority. */
const CONTACTOUT_LEVEL: Record<string, string> = {
  founder: "Owner",
  co_founder: "Owner",
  ceo: "C-Level",
  c_level: "C-Level",
  vp: "VP",
  director: "Director",
  head: "Director",
  manager: "Manager",
  individual_contributor: "Senior",
};

function seniorities(f: SearchFilters): string[] {
  return [...new Set([f.seniority, ...(f.seniorities ?? [])].filter((s): s is string => !!s))];
}

function countries(f: SearchFilters): string[] {
  return [...new Set([f.country, ...(f.countries ?? [])].filter((s): s is string => !!s))];
}

/** Free-text hint used when no structured title was extracted. */
function titleTerm(f: SearchFilters): string | undefined {
  return str(f.jobTitle);
}

function locationParts(f: SearchFilters): string[] {
  const city = str(f.city);
  const state = str(f.state);
  const cs = countries(f);
  if (city) return [[city, state, cs[0]].filter(Boolean).join(", ")];
  if (state) return [[state, cs[0]].filter(Boolean).join(", ")];
  return cs;
}

// ---------------------------------------------------------------------------
// Wiza — POST /api/prospects/search (free; masked profiles, up to 30)
// ---------------------------------------------------------------------------

interface WizaLocation {
  location: { v: string; b: string; s: string }[];
  /** Set when Wiza was sent a wider place than asked for: the city and state results must match. */
  keep?: { city?: string; state?: string };
}

/**
 * Wiza only accepts a city as "city, state, country", a state as "state, country" and a country
 * alone, and answers 400 to anything else (e.g. "Bengaluru, India"). When the filters do not name
 * a place fully, Wiza is sent the widest place it accepts and `keep` says what to filter results by.
 */
export function wizaLocation(f: SearchFilters): WizaLocation {
  const city = str(f.city);
  const state = str(f.state);
  const cs = countries(f);
  const country = cs[0];
  if (city && state && country) return { location: [{ v: `${city}, ${state}, ${country}`, b: "city", s: "i" }] };
  const keep = city || state ? { city, state } : undefined;
  if (state && country) return { location: [{ v: `${state}, ${country}`, b: "state", s: "i" }], keep: city ? { city } : undefined };
  return { location: cs.map((c) => ({ v: c, b: "country", s: "i" })), keep };
}

const fold = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/** True when a vendor's location text ("Bengaluru, Karnataka, India") names the kept city and state. */
function inPlace(location: string | undefined, keep: NonNullable<WizaLocation["keep"]>): boolean {
  if (!location) return false;
  const parts = location.split(",").map(fold);
  return [keep.city, keep.state].every((want) => !want || parts.some((part) => part.includes(fold(want))));
}

export function buildWizaFilters(f: SearchFilters): Json {
  const filters: Json = {};
  const title = titleTerm(f);
  if (title) filters.job_title = [{ v: title, s: "i" }];
  const levels = [...new Set(seniorities(f).map((s) => WIZA_LEVEL[s]).filter(Boolean))];
  if (levels.length) filters.job_title_level = levels;

  const loc = wizaLocation(f).location;
  if (loc.length) filters.location = loc;

  const company = str(f.companyName);
  if (company) filters.job_company = [{ v: company, s: "i" }];

  const name = str(f.fullName);
  if (name) {
    const [first, ...rest] = name.split(/\s+/);
    if (first) filters.first_name = [first];
    if (rest.length) filters.last_name = [rest.join(" ")];
  }
  return filters;
}

interface VendorPage {
  people: VendorPerson[];
  total?: number;
}

/** Wiza's search returns at most 30 people per call and has no offset or cursor. */
const WIZA_MAX_RESULTS = 30;

/** Most people one search may pull in total via a Wiza list; 0 when deeper pages are off. */
export function wizaDeepMax(env: Env): number {
  if (!isLive(env.WIZA_API_KEY)) return 0;
  const n = Number(env.WIZA_DEEP_SEARCH_MAX ?? 0);
  return Number.isFinite(n) && n > WIZA_MAX_RESULTS ? Math.floor(n) : 0;
}

/**
 * Wiza only serves page 1. We always ask for its maximum (30) regardless of the UI page size, so
 * one search stores everything Wiza will give for those filters and page 2 onward is answered
 * from our own index. The reported total is capped at 30 because that is all we can ever reach:
 * Wiza's own total (e.g. 41) would otherwise promise pages that come back empty.
 */
async function searchWiza(env: Env, f: SearchFilters, size: number, page: number): Promise<VendorPage> {
  const filters = buildWizaFilters(f);
  if (page > 1 || Object.keys(filters).length === 0) return { people: [] };
  const body = await http<{ data?: { profiles?: Json[]; total?: number } }>(
    `${root(env.WIZA_BASE_URL)}/api/prospects/search`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${env.WIZA_API_KEY}`,
      },
      body: JSON.stringify({ filters, size: WIZA_MAX_RESULTS }),
    }
  );
  const out: VendorPerson[] = [];
  for (const p of body.data?.profiles ?? []) {
    const fullName = str(p.full_name);
    if (!fullName) continue;
    out.push({
      vendor: "wiza",
      fullName,
      title: str(p.job_title) ?? str(p.title),
      linkedinUrl: absoluteUrl(str(p.linkedin_url)),
      companyName: str(p.job_company_name) ?? str(p.company),
      companyDomain: str(p.job_company_website),
      industry: str(p.industry),
      location: str(p.location_name),
    });
  }
  const { keep } = wizaLocation(f);
  if (keep) {
    // Wiza searched a wider place; its total counts that place, so only the kept people are promised.
    const kept = out.filter((p) => inPlace(p.location, keep));
    return { people: kept, total: kept.length };
  }
  const reachableMax = Math.max(WIZA_MAX_RESULTS, wizaDeepMax(env));
  const reachable = typeof body.data?.total === "number" ? Math.min(body.data.total, reachableMax) : undefined;
  return { people: out, total: reachable };
}

// ---------------------------------------------------------------------------
// Wiza prospect LIST — how a search goes past the 30 people the search call returns.
// Creating a list is asynchronous and costs 1 credit per person (even with enrichment off), so it
// is only used on demand and capped by WIZA_DEEP_SEARCH_MAX. Results are stored in our index.
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function fetchWizaDeepList(
  env: Env,
  f: SearchFilters,
  maxProfiles: number,
  opts: { pollMs?: number; timeoutMs?: number; onCall?: VendorCallRecorder } = {}
): Promise<VendorPerson[]> {
  const started = Date.now();
  try {
    const people = await fetchWizaDeepListOnce(env, f, maxProfiles, opts);
    opts.onCall?.({
      provider: "wiza",
      operation: "deep_list",
      outcome: people.length > 0 ? "ok" : "miss",
      units: people.length,
      latencyMs: Date.now() - started,
    });
    return people;
  } catch (err) {
    opts.onCall?.({
      provider: "wiza",
      operation: "deep_list",
      outcome: "error",
      units: 0,
      latencyMs: Date.now() - started,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

async function fetchWizaDeepListOnce(
  env: Env,
  f: SearchFilters,
  maxProfiles: number,
  opts: { pollMs?: number; timeoutMs?: number }
): Promise<VendorPerson[]> {
  const filters = buildWizaFilters(f);
  if (Object.keys(filters).length === 0 || maxProfiles <= 0) return [];
  const base = root(env.WIZA_BASE_URL);
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: `Bearer ${env.WIZA_API_KEY}`,
  };

  const created = await http<{ data?: { id?: number } }>(`${base}/api/prospects/create_prospect_list`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      list: { name: `skout-${Date.now()}`, max_profiles: maxProfiles, enrichment_level: "none" },
      filters,
    }),
  });
  const id = created.data?.id;
  if (!id) throw new Error("list was not created");

  const pollMs = opts.pollMs ?? 2_000;
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  for (;;) {
    const list = await http<{ data?: { status?: string } }>(`${base}/api/lists/${id}`, { headers });
    const status = list.data?.status;
    if (status === "finished") break;
    if (status === "failed" || status === "error") throw new Error(`list ${status}`);
    if (Date.now() >= deadline) throw new Error("list timed out");
    await sleep(pollMs);
  }

  const contacts = await http<{ data?: Json[] }>(`${base}/api/lists/${id}/contacts?segment=people`, { headers });
  const out: VendorPerson[] = [];
  for (const c of contacts.data ?? []) {
    const fullName = str(c.full_name);
    if (!fullName) continue;
    out.push({
      vendor: "wiza",
      fullName,
      title: str(c.title),
      linkedinUrl: absoluteUrl(str(c.linkedin_profile_url) ?? str(c.linkedin) ?? str(c.profile_url)),
      companyName: str(c.company),
      companyDomain: str(c.company_domain),
      industry: str(c.company_industry),
      location: str(c.location),
      ...vendorCompanySize(c.company_size, c.company_size_range),
    });
    if (out.length >= maxProfiles) break;
  }
  const { keep } = wizaLocation(f);
  return keep ? out.filter((p) => inPlace(p.location, keep)) : out;
}

// ---------------------------------------------------------------------------
// ContactOut — POST /v1/people/search (1 search credit per profile; no reveal)
// ---------------------------------------------------------------------------

export function buildContactOutBody(f: SearchFilters, size: number, page: number): Json {
  const body: Json = { page, page_size: Math.min(size, 25), reveal_info: false };
  const name = str(f.fullName);
  if (name) body.name = name;
  const title = titleTerm(f);
  if (title) body.job_title = [title];
  const levels = [...new Set(seniorities(f).map((s) => CONTACTOUT_LEVEL[s]).filter(Boolean))];
  if (levels.length) body.seniority = levels;
  const loc = locationParts(f);
  if (loc.length) body.location = loc;
  const company = str(f.companyName);
  if (company) body.company = [company];
  const domain = str(f.companyDomain);
  if (domain) body.domain = [normalizeDomain(domain)];
  const industries = [...new Set([f.industry, ...(f.industries ?? [])].filter((s): s is string => !!s))];
  if (industries.length) body.industry = industries;
  const keyword = str(f.keyword);
  if (keyword) body.keyword = keyword;
  return body;
}

async function searchContactOut(env: Env, f: SearchFilters, size: number, page: number): Promise<VendorPage> {
  const reqBody = buildContactOutBody(f, size, page);
  if (Object.keys(reqBody).length <= 3) return { people: [] }; // only page/page_size/reveal_info → too broad to bill
  const body = await http<{
    message?: string;
    metadata?: { total_results?: number };
    profiles?: Record<string, Json> | Json[];
  }>(
    `${root(env.CONTACTOUT_BASE_URL)}/v1/people/search`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        token: env.CONTACTOUT_API_KEY!,
      },
      body: JSON.stringify(reqBody),
    }
  );
  // A sample-only key returns fabricated people with this message — never accept or store them.
  if (/sample response/i.test(body.message ?? "")) {
    throw new VendorCallError(
      "ContactOut key is sample-only (returns fake profiles); upgrade the plan or use a full-access key",
      false
    );
  }
  // Documented as an object keyed by LinkedIn URL; tolerate an array too.
  const entries: [string | undefined, Json][] = Array.isArray(body.profiles)
    ? body.profiles.map((p) => [undefined, p])
    : Object.entries(body.profiles ?? {});
  const out: VendorPerson[] = [];
  for (const [key, p] of entries) {
    const fullName = str(p.full_name);
    if (!fullName) continue;
    const company = (p.company ?? {}) as Json;
    const li = key && /linkedin\.com/i.test(key) ? key : str(p.li_vanity) ? `https://www.linkedin.com/in/${str(p.li_vanity)}` : undefined;
    out.push({
      vendor: "contactout",
      fullName,
      title: str(p.title) ?? str(p.headline),
      linkedinUrl: li,
      companyName: str(company.name),
      companyDomain: str(company.domain),
      industry: str(p.industry) ?? str(company.industry),
      country: str(p.country),
      location: str(p.location),
      seniority: str(p.seniority),
      ...vendorCompanySize(company.size),
    });
  }
  return { people: out, total: body.metadata?.total_results };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/** Stable key for de-duplicating the same person across vendors. */
export function personKey(p: VendorPerson): string {
  const li = p.linkedinUrl?.toLowerCase().match(/linkedin\.com\/in\/([^/?#]+)/)?.[1];
  if (li) return `li:${li}`;
  return `nm:${p.fullName.toLowerCase()}|${(p.companyDomain ?? p.companyName ?? "").toLowerCase()}`;
}

/** Merge people across vendors; first vendor to supply a field wins, gaps are back-filled. */
export function mergePeople(people: VendorPerson[]): (VendorPerson & { vendors: VendorName[] })[] {
  const map = new Map<string, VendorPerson & { vendors: VendorName[] }>();
  for (const p of people) {
    const k = personKey(p);
    const cur = map.get(k);
    if (!cur) {
      map.set(k, { ...p, vendors: [p.vendor] });
      continue;
    }
    for (const field of Object.keys(p) as (keyof VendorPerson)[]) {
      if (cur[field] == null && p[field] != null) (cur as unknown as Record<string, unknown>)[field] = p[field];
    }
    if (!cur.vendors.includes(p.vendor)) cur.vendors.push(p.vendor);
  }
  return [...map.values()];
}

export async function searchVendors(
  env: Env,
  filters: SearchFilters,
  pageSize: number,
  page = 1,
  onCall?: VendorCallRecorder
): Promise<VendorSearchOutcome> {
  const attempted = enabledVendors(env);
  const tasks: Record<VendorName, () => Promise<VendorPage>> = {
    wiza: () => searchWiza(env, filters, pageSize, page),
    contactout: () => searchContactOut(env, filters, pageSize, page),
  };
  // PAPI-013: every vendor call is reported, including empty and failed ones.
  const timed = async (vendor: VendorName): Promise<VendorPage> => {
    const started = Date.now();
    try {
      const result = await tasks[vendor]();
      onCall?.({
        provider: vendor,
        operation: "search",
        outcome: result.people.length > 0 ? "ok" : "miss",
        units: result.people.length,
        latencyMs: Date.now() - started,
      });
      return result;
    } catch (err) {
      onCall?.({
        provider: vendor,
        operation: "search",
        outcome: "error",
        units: 0,
        latencyMs: Date.now() - started,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  };
  const settled = await Promise.allSettled(attempted.map((v) => timed(v)));
  const people: VendorPerson[] = [];
  const failed: VendorSearchOutcome["failed"] = [];
  let total: number | undefined;
  settled.forEach((r, i) => {
    const vendor = attempted[i]!;
    if (r.status === "fulfilled") {
      people.push(...r.value.people);
      if (r.value.total != null) total = Math.max(total ?? 0, r.value.total);
    } else {
      const error = r.reason instanceof Error ? r.reason.message : String(r.reason);
      log.error("vendor search failed", r.reason, { vendor });
      failed.push({ vendor, error, retryable: isRetryable(r.reason) });
    }
  });
  return { people: mergePeople(people), total, attempted, failed };
}

/** Deterministic id from the LinkedIn slug (or name+company) so re-searches upsert, not duplicate. */
export function vendorProspectId(p: VendorPerson): string {
  return createHash("sha256").update(`vendor:${personKey(p)}`).digest("hex");
}

export function toProspectDocument(p: VendorPerson & { vendors?: VendorName[] }): ProspectDocument {
  const domain = p.companyDomain ? normalizeDomain(p.companyDomain) : "";
  const companyId = domain
    ? generateCompanyId(domain)
    : createHash("sha256").update(`vendor-company:${(p.companyName ?? p.fullName).toLowerCase()}`).digest("hex");
  const parts = (p.location ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  const lastPart = parts[parts.length - 1];
  return {
    prospectId: vendorProspectId(p),
    companyId,
    fullName: p.fullName,
    title: p.title,
    seniority: p.seniority?.toLowerCase().replace(/[\s-]+/g, "_"),
    linkedinUrl: p.linkedinUrl,
    // Placeholder when the vendor gave no website: the enrichment engine treats this as a
    // LinkedIn-only identity (resolves via profile URL / company name) and the API requires a value.
    companyDomain: domain || "linkedin-capture.local",
    companyName: p.companyName,
    industry: p.industry,
    country: p.country ?? lastPart,
    city: parts[0],
    // "City, State, Country": the middle part is the state, so state filters can find the person.
    state: parts.length === 3 ? parts[1] : undefined,
    employeeCount: p.employeeCount,
    employeeBucket: p.employeeCount == null ? p.employeeBucket : undefined,
    dataSource: "vendor",
    dataVendors: p.vendors ?? [p.vendor],
    updatedAt: new Date().toISOString(),
  };
}
