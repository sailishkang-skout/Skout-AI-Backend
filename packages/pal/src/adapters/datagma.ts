import { isSyntheticCaptureDomain } from "../capture-domains.js";
import type { CompanyData, EmailFindContext, EmailFinder, FirmographicsProvider, FoundEmail, PhoneData, PhoneProvider } from "../types.js";
import { approximateCount, bareDomain, normalizeEmployeeRange } from "./revenuebase.js";
import { fetchJson, qs } from "./http.js";

/**
 * Datagma — on-demand phone enrichment (strategy §6 / E7.1).
 * Docs: https://datagmaapi.readme.io/reference/find-a-phone-number
 * Key: DATAGMA_API_KEY (query param `apiId`)
 *
 * Prefer v1/search when email or LinkedIn URL is known; otherwise v2/full with phoneFull.
 */
export const DATAGMA_BASE_URL = "https://gateway.datagma.net/api/ingress";

/** Strip legacy `/v8` suffix so env overrides stay compatible. */
function apiRoot(baseUrl: string): string {
  return baseUrl.replace(/\/v8\/?$/, "");
}

/** Datagma returns HTTP 200 with `{ code, message }` on billing/auth errors. */
function assertDatagmaOk(body: Record<string, unknown>, context: string): void {
  const code = body.code;
  if (typeof code === "number" && code !== 0) {
    throw new Error(String(body.message ?? `Datagma ${context} error (code ${code})`));
  }
}

export class DatagmaPhone implements PhoneProvider {
  readonly name = "datagma";
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string = DATAGMA_BASE_URL,
    private readonly timeoutMs?: number
  ) {}

  async fetchPhone(
    fullName: string,
    domain: string,
    linkedinUrl?: string,
    email?: string
  ): Promise<PhoneData | null> {
    const root = apiRoot(this.baseUrl);

    if (email || linkedinUrl) {
      const search = await fetchJson<Record<string, unknown>>(
      `${root}/v1/search?${qs({
        apiId: this.apiKey,
        email,
        username: linkedinUrl,
        minimumMatch: 1,
      })}`, { timeoutMs: this.timeoutMs });
      assertDatagmaOk(search, "search");
      const phones = (search.person as { phones?: Array<{ displayInternational?: string; display?: string }> } | undefined)?.phones;
      const fromSearch = phones?.[0]?.displayInternational ?? phones?.[0]?.display;
      if (fromSearch) return { mobile: fromSearch };
    }

    const enrich = await fetchJson<Record<string, unknown>>(
    `${root}/v2/full?${qs({
      apiId: this.apiKey,
      fullName,
      data: domain,
      phoneFull: "true",
    })}`, { timeoutMs: this.timeoutMs });
    assertDatagmaOk(enrich, "full");
    const phoneFull = enrich.phoneFull as { phones?: Array<{ displayInternational?: string; display?: string }> } | undefined;
    const fromFull =
      phoneFull?.phones?.[0]?.displayInternational ??
      phoneFull?.phones?.[0]?.display;
    if (fromFull) return { mobile: fromFull };

    return null;
  }
}

type Json = Record<string, unknown>;

const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined;

const positiveInt = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(/,/g, "").trim()) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
};

/**
 * Datagma — company lookup by domain: GET /api/ingress/v2/full?data=<domain>&companyPremium=true.
 * The docs name the fields but give no example values, so every documented size field is read:
 * a band ("51-200", "51 to 200") wins over a count, and a count is only used when no band is given.
 */
export class DatagmaFirmographics implements FirmographicsProvider {
  readonly name = "datagma";
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string = DATAGMA_BASE_URL,
    private readonly timeoutMs?: number
  ) {}

  async fetchCompany(domain: string, _name?: string): Promise<CompanyData | null> {
    const key = bareDomain(domain);
    if (!key || isSyntheticCaptureDomain(key)) return null;
    const body = await fetchJson<Json>(
      `${apiRoot(this.baseUrl)}/v2/full?${qs({ apiId: this.apiKey, data: key, companyPremium: "true" })}`,
      { timeoutMs: this.timeoutMs }
    );
    assertDatagmaOk(body, "company");
    const company = (body.company ?? {}) as Json;
    const basic = (company.basic ?? {}) as Json;
    const premium = (company.premium ?? {}) as Json;
    const overview = (((company.full as Json | undefined)?.cards as Json | undefined)?.overviewFields ?? {}) as Json;

    const sizeTexts = [premium.companySize, overview.numEmployeesEnum, overview.numEmployee, basic.size].map(text);
    const employeeRange = sizeTexts.map((t) => normalizeEmployeeRange(t)).find(Boolean);
    const count =
      positiveInt(basic.size) ?? positiveInt(premium.employeesAmountInLinkedin) ?? positiveInt(overview.numEmployee);
    const industries = text(premium.industries);
    const out: CompanyData = {
      companyName: text(basic.name) ?? text(premium.name),
      industry: text(basic.industry) ?? industries?.split(",")[0]?.trim(),
      employeeRange,
      employeeCount: employeeRange ? approximateCount(employeeRange) : count,
      hqCountry: text(basic.country) ?? text(premium.headquaterAddrCountry),
    };
    const clean = Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as CompanyData;
    return Object.keys(clean).length ? clean : null;
  }
}

/** Verified, non-catch-all answers are trusted; Datagma's "most probable" (catch-all) guess is not billed. */
const VERIFIED_CONFIDENCE = 0.9;
const PROBABLE_CONFIDENCE = 0.5;

/**
 * Datagma — work email from name + company: GET /api/ingress/v8/findEmail.
 * Datagma checks MX and SMTP itself; a catch-all domain gives a "most probable" address, which
 * Datagma does not bill for and which we return with a low confidence so verifiers still decide.
 */
export class DatagmaEmailFinder implements EmailFinder {
  readonly name = "datagma";
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string = DATAGMA_BASE_URL,
    private readonly timeoutMs?: number
  ) {}

  async findEmail(fullName: string, domain: string, context?: EmailFindContext): Promise<FoundEmail | null> {
    const name = fullName.trim();
    if (!name) return null;
    const d = bareDomain(domain);
    const company = d && !isSyntheticCaptureDomain(d) ? d : context?.companyName?.trim();
    if (!company) return null;
    const body = await fetchJson<Json>(
      `${apiRoot(this.baseUrl)}/v8/findEmail?${qs({ apiId: this.apiKey, fullName: name, company })}`,
      { timeoutMs: this.timeoutMs }
    );
    assertDatagmaOk(body, "findEmail");
    const email = text(body.email)?.toLowerCase();
    if (!email || !email.includes("@")) return null;
    const status = (text(body.status) ?? "").toLowerCase();
    const catchAll = body.cachAll === true || /probable|catch/.test(status);
    const verified = !catchAll && (body.smtpCheck === true || /valid|verified/.test(status)) && !/unverified|invalid/.test(status);
    return { email, confidence: verified ? VERIFIED_CONFIDENCE : PROBABLE_CONFIDENCE };
  }
}
