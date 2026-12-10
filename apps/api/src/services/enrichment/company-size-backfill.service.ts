// Fills in company size for prospects already in the shared search index. Most indexed people
// came from vendor search, which rarely returns a company size (Wiza's search never does), so a
// TAM or search filtered on size could not count them. This looks each company up once, by
// domain, with the configured company-data providers, and writes the size onto every record at
// that domain. It is a platform-level run: provider calls are not charged to any workspace.
import { setCompanyFirmographics, unsizedCompanyDomains, type OpenSearchConfig } from "@skout/opensearch";
import { isSyntheticCaptureDomain, type FirmographicsProvider } from "@skout/pal";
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
  sample?: string[];
}

/** A domain a provider can look up: not a capture placeholder and not a reserved example domain. */
function lookupable(domain: string): boolean {
  return !isSyntheticCaptureDomain(domain) && !isExampleData({ companyDomain: domain, email: undefined } as never) && domain.includes(".");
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
  };
  if (opts.dryRun) return { ...result, sample: candidates.slice(0, 20).map((d) => d.domain) };

  // One domain at a time: providers rate-limit, and a run is capped, not urgent.
  for (const { domain } of candidates) {
    let found: { employeeCount: number; industry?: string; provider: string } | undefined;
    for (const provider of live) {
      result.providerCalls++;
      try {
        const company = await provider.fetchCompany(domain);
        if (company?.employeeCount != null && company.employeeCount > 0) {
          found = { employeeCount: Math.round(company.employeeCount), industry: company.industry, provider: provider.name };
          break;
        }
      } catch (err) {
        result.providerErrors++;
        log.warn("company lookup failed", { provider: provider.name, domain, err });
      }
    }
    if (!found) {
      result.notFound.push(domain);
      continue;
    }
    const written = await setCompanyFirmographics(cfg, domain, { employeeCount: found.employeeCount, industry: found.industry });
    result.enriched++;
    result.recordsUpdated += written.updated;
    result.byProvider[found.provider] = (result.byProvider[found.provider] ?? 0) + 1;
  }
  log.info("company size backfill finished", { ...result, notFound: result.notFound.length });
  return result;
}
