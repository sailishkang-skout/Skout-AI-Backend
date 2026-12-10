// Fills in company size for prospects already in the shared search index. Most indexed people
// came from vendor search, which rarely returns a company size (Wiza's search never does), so a
// TAM or search filtered on size could not count them. This looks each company up once, by
// domain, with the configured company-data providers, and writes the size onto every record at
// that domain. It is a platform-level run: provider calls are not charged to any workspace.
import {
  setCompanyFirmographics,
  unsizedCompanyDomains,
  type OpenSearchConfig,
  type ProspectDocument,
} from "@skout/opensearch";
import { isSyntheticCaptureDomain, type CompanyData, type FirmographicsProvider } from "@skout/pal";
import { createLogger } from "@skout/observability";
import { isExampleData } from "./capture-search-index.js";

const log = createLogger("enrichment.company-size-backfill");

export interface CompanySizeBackfillResult {
  dryRun: boolean;
  /** Company domains looked up (or that would be, in a dry run). */
  domains: number;
  /** Indexed records at those domains with no size. */
  records: number;
  enriched: number;
  notFound: string[];
  recordsUpdated: number;
  byProvider: Record<string, number>;
  providerCalls: number;
  providerErrors: number;
  /** Providers dropped mid-run after failing on every one of their first calls (bad key, no credits, wrong endpoint). */
  providersStopped: Record<string, string>;
  sample?: string[];
}

/** Errors in a row, with no success yet, after which a provider is not called again this run. */
export const STOP_AFTER_ERRORS = 5;

/** A domain a provider can look up: not a capture placeholder and not a reserved example domain. */
function lookupable(domain: string): boolean {
  return !isSyntheticCaptureDomain(domain) && !isExampleData({ companyDomain: domain, email: undefined } as never) && domain.includes(".");
}

/** The size facts to store from a provider's answer, or null when it gave no size. */
function sizeOf(company: CompanyData | null | undefined): { employeeCount?: number; employeeBucket?: string; industry?: string } | null {
  // A band stays a band: a provider's range must not be stored as if it were a real count.
  const band = company?.employeeRange;
  const count = !band && company?.employeeCount != null && company.employeeCount > 0 ? Math.round(company.employeeCount) : undefined;
  return band || count != null ? { employeeCount: count, employeeBucket: band, industry: company?.industry } : null;
}

export async function backfillCompanySizes(
  cfg: OpenSearchConfig,
  providers: FirmographicsProvider[],
  opts: { limit: number; dryRun?: boolean }
): Promise<CompanySizeBackfillResult> {
  // Stubs invent answers; a backfill must never write made-up sizes into the shared index.
  const live = providers.filter((p) => !p.name.startsWith("stub-"));
  if (!opts.dryRun && !live.length) throw new Error("No company-data provider is configured");

  // Ask for more than the limit: placeholder and example domains are dropped below.
  const candidates = (await unsizedCompanyDomains(cfg, opts.limit * 2 + 10)).filter((d) => lookupable(d.domain)).slice(0, opts.limit);
  const result: CompanySizeBackfillResult = {
    dryRun: !!opts.dryRun,
    domains: candidates.length,
    records: candidates.reduce((sum, d) => sum + d.records, 0),
    enriched: 0,
    notFound: [],
    recordsUpdated: 0,
    byProvider: {},
    providerCalls: 0,
    providerErrors: 0,
    providersStopped: {},
  };
  if (opts.dryRun) return { ...result, sample: candidates.slice(0, 20).map((d) => d.domain) };

  // One domain at a time: providers rate-limit, and a run is capped, not urgent.
  const errorsInARow = new Map<string, number>();
  const everAnswered = new Set<string>();
  for (const { domain } of candidates) {
    let found: { employeeCount?: number; employeeBucket?: string; industry?: string; provider: string } | undefined;
    for (const provider of live) {
      if (result.providersStopped[provider.name]) continue;
      result.providerCalls++;
      try {
        const company = await provider.fetchCompany(domain);
        errorsInARow.set(provider.name, 0);
        everAnswered.add(provider.name);
        // The first provider that knows the company ends the lookup, size or not: asking the next
        // one too would bill a second provider for the same company.
        if (company) {
          const size = sizeOf(company);
          if (size) found = { ...size, provider: provider.name };
          break;
        }
      } catch (err) {
        result.providerErrors++;
        const inARow = (errorsInARow.get(provider.name) ?? 0) + 1;
        errorsInARow.set(provider.name, inARow);
        const message = err instanceof Error ? err.message : String(err);
        log.warn("company lookup failed", { provider: provider.name, domain, err });
        if (inARow >= STOP_AFTER_ERRORS && !everAnswered.has(provider.name)) {
          result.providersStopped[provider.name] = message;
          log.error("company lookup provider stopped for this run", { provider: provider.name, message });
        }
      }
    }
    if (!found) {
      result.notFound.push(domain);
      if (live.every((p) => result.providersStopped[p.name])) break;
      continue;
    }
    const written = await setCompanyFirmographics(cfg, domain, {
      employeeCount: found.employeeCount,
      employeeBucket: found.employeeBucket,
      industry: found.industry,
    });
    result.enriched++;
    result.recordsUpdated += written.updated;
    result.byProvider[found.provider] = (result.byProvider[found.provider] ?? 0) + 1;
  }
  log.info("company size backfill finished", { ...result, notFound: result.notFound.length });
  return result;
}

/** Companies one vendor search may look up; the rest wait for a later search or the backfill. */
export const NEW_COMPANIES_PER_SEARCH = 25;

/**
 * Size the companies of freshly indexed vendor results, so a TAM or size filter counts them
 * without waiting for someone to rerun the backfill. Vendor search rarely carries a size (Wiza's
 * never does), so this runs after each save, off the request path. `claim` must return true only
 * the first time a domain is offered in a long window: a company no provider knows is then not
 * paid for again on every search that turns it up.
 */
export async function sizeNewCompanies(
  cfg: OpenSearchConfig,
  providers: FirmographicsProvider[],
  docs: Pick<ProspectDocument, "companyDomain" | "employeeCount" | "employeeBucket">[],
  claim: (domain: string) => Promise<boolean>,
  opts: { max?: number } = {}
): Promise<{ looked: number; sized: number }> {
  const live = providers.filter((p) => !p.name.startsWith("stub-"));
  const out = { looked: 0, sized: 0 };
  if (!live.length) return out;

  const domains = new Set<string>();
  for (const d of docs) {
    const domain = d.companyDomain?.trim().toLowerCase();
    if (!domain || d.employeeCount != null || d.employeeBucket || !lookupable(domain)) continue;
    domains.add(domain);
  }

  const max = opts.max ?? NEW_COMPANIES_PER_SEARCH;
  for (const domain of domains) {
    if (out.looked >= max) break;
    if (!(await claim(domain))) continue;
    out.looked++;
    for (const provider of live) {
      let company: CompanyData | null = null;
      try {
        company = await provider.fetchCompany(domain);
      } catch (err) {
        log.warn("company lookup failed", { provider: provider.name, domain, err });
        continue;
      }
      if (!company) continue;
      // First provider that knows the company ends it, size or not: one company, one bill.
      const size = sizeOf(company);
      if (size) {
        await setCompanyFirmographics(cfg, domain, size);
        out.sized++;
      }
      break;
    }
  }
  if (out.looked) log.info("sized new vendor companies", out);
  return out;
}
