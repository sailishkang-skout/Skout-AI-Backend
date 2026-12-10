// cSpell:ignore revenuebase
import type { CompanyData, FirmographicsProvider } from "../types.js";
import { fetchJson } from "./http.js";

export const REVENUEBASE_BASE_URL = "https://api.revenuebase.ai";

/** One company row; columns are named like EMPLOYEE_COUNT_RANGE_ORG (the `_ORG` suffix may be absent). */
type RevenueBaseRow = Record<string, unknown>;

/** Strip legacy `/v1` suffix so env overrides stay compatible. */
function apiRoot(baseUrl: string): string {
  return baseUrl.replace(/\/v1\/?$/, "").replace(/\/$/, "");
}

/** "https://www.Acme.com/x" → "acme.com". */
export function bareDomain(domain: string): string {
  return (domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#:]/)[0] ?? "").trim();
}

/**
 * A provider's company-size range in one band format: "51 to 200", "51-200 employees" → "51-200";
 * "10,001+", "10001 or more" → "10001+". Anything else → undefined.
 */
export function normalizeEmployeeRange(range: string | undefined | null): string | undefined {
  if (!range) return undefined;
  const text = range.replace(/,/g, "").trim().toLowerCase();
  const span = text.match(/^(\d+)\s*(?:-|to|–)\s*(\d+)/);
  if (span) return `${Number(span[1])}-${Number(span[2])}`;
  const open = text.match(/^(\d+)\s*(?:\+|or more|and above)/);
  return open ? `${Number(open[1])}+` : undefined;
}

/** An approximate count for a band (its midpoint, or the floor of an open band), for ICP scoring. */
export function approximateCount(band: string | undefined): number | undefined {
  if (!band) return undefined;
  const open = band.match(/^(\d+)\+$/);
  if (open) return Number(open[1]);
  const span = band.match(/^(\d+)-(\d+)$/);
  return span ? Math.round((Number(span[1]) + Number(span[2])) / 2) : undefined;
}

/** The first non-empty string column whose name starts with `prefix` (with or without `_ORG`). */
function column(row: RevenueBaseRow, ...prefixes: string[]): string | undefined {
  for (const prefix of prefixes) {
    for (const name of [`${prefix}_ORG`, prefix]) {
      const value = row[name];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return undefined;
}

/**
 * RevenueBase — company lookup by domain (strategy §7.2 / E8.2).
 * POST /v2/contact/company/enrich, key in `X-Key`. 1 credit per matched company; no match is free.
 * The earlier `/v2/organization/resolve` endpoint is not part of RevenueBase's API (it returned 404).
 */
export class RevenueBaseFirmographics implements FirmographicsProvider {
  readonly name = "revenuebase";
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string = REVENUEBASE_BASE_URL,
    private readonly timeoutMs?: number
  ) {}

  async fetchCompany(domain: string, _name?: string): Promise<CompanyData | null> {
    const key = bareDomain(domain);
    if (!key) return null;
    const body = await fetchJson<{ matches?: Record<string, RevenueBaseRow> }>(`${apiRoot(this.baseUrl)}/v2/contact/company/enrich`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Key": this.apiKey },
      // "*" returns every company column; billing is per matched company, not per column.
      body: JSON.stringify({ domains: [key], columns: ["*"] }),
      timeoutMs: this.timeoutMs,
    });
    const matches = body.matches ?? {};
    const row = matches[key] ?? Object.values(matches)[0];
    if (!row) return null;

    const employeeRange = normalizeEmployeeRange(column(row, "EMPLOYEE_COUNT_RANGE"));
    const out: CompanyData = {
      companyName: column(row, "COMPANY_NAME"),
      industry: column(row, "INDUSTRY_LINKEDIN", "INDUSTRY"),
      employeeRange,
      employeeCount: approximateCount(employeeRange),
      hqCountry: column(row, "HEADQUARTERS_COUNTRY_NAME", "COUNTRY_NAME"),
    };
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as CompanyData;
  }
}
