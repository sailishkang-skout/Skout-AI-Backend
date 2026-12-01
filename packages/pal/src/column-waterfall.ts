import { isSyntheticCaptureDomain } from "./capture-domains.js";
import type {
  AttemptLog,
  CompanyData,
  CompanyDomainProvider,
  CredentialSource,
  EmailFinder,
  EmailVerdict,
  EmailVerification,
  EmailVerifier,
  FirmographicsProvider,
  PersonProfile,
  PersonProfileProvider,
  PhoneData,
  PhoneProvider,
} from "./types.js";

/**
 * One workbook enrichment column's waterfall (WB2-040; Workbooks PRD WF-1, WF-5, WF-6).
 *
 * One operation, the providers in the order given, stopping at the first value that passes the column's quality rule.
 * Pure: no database, no billing. The caller says what a value costs from each credential source, so the waterfall can
 * stay within the column's maximum, and charges `credits` of a found result itself.
 *
 * The old fixed sequence (`EnrichmentEngine.enrich`) is separate and unchanged.
 */
export const COLUMN_OPERATIONS = ["find_email", "verify_email", "find_phone", "company_data", "linkedin_profile", "company_domain"] as const;
export type ColumnOperation = (typeof COLUMN_OPERATIONS)[number];

export const COMPANY_FIELDS = ["industry", "headcount", "location", "revenueBand", "linkedinUrl", "description"] as const;
export type CompanyField = (typeof COMPANY_FIELDS)[number];
export const PROFILE_FIELDS = ["title", "seniority", "location", "currentCompany", "startDate"] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];
export type PhoneType = "mobile" | "direct";

export interface ColumnInputs {
  fullName?: string;
  companyDomain?: string;
  companyName?: string;
  linkedinUrl?: string;
  email?: string;
}

interface Common {
  inputs: ColumnInputs;
  /** What a value from this credential source costs, in whole credits. */
  creditsFor: (source: CredentialSource) => number;
  /** The most this cell may cost. A provider whose value would cost more is not called. */
  maxCredits?: number;
}

/**
 * `providers` is the order they are tried in. Each carries `credentialSource` ("workspace" for the customer's own key;
 * "platform" when unset).
 */
export type ColumnRequest = Common &
  (
    | { operation: "find_email"; providers: EmailFinder[]; verifiers: EmailVerifier[]; rule?: { mustBeValid?: boolean; acceptCatchAll?: boolean } }
    | { operation: "verify_email"; providers: EmailVerifier[] }
    | { operation: "find_phone"; providers: PhoneProvider[]; rule?: { phoneTypes?: PhoneType[] } }
    | { operation: "company_data"; providers: FirmographicsProvider[]; rule?: { fields?: CompanyField[] } }
    | { operation: "linkedin_profile"; providers: PersonProfileProvider[]; rule?: { fields?: ProfileField[] } }
    | { operation: "company_domain"; providers: CompanyDomainProvider[] }
  );

export type ColumnValue = string | { mobile?: string; direct?: string } | Partial<Record<CompanyField, string | number>> | PersonProfile;

export type ColumnStatus = "found" | "not_found" | "error" | "skipped" | "needs_input";
export type ColumnReason = "missing_inputs" | "no_providers" | "max_credits" | "no_match" | "quality_rule" | "provider_error" | "verification_unavailable";

/** What the run engine stores for one cell. */
export interface ColumnResult {
  operation: ColumnOperation;
  status: ColumnStatus;
  /** Only on `found`; for `verify_email` also on `not_found` when every verifier answered "unknown". */
  value?: ColumnValue;
  /** The provider the value came from. Server-side only for Skout's own providers (PRD D4). */
  provider?: string;
  credentialSource?: CredentialSource;
  confidence?: number;
  verification?: EmailVerification;
  /** What to charge: 0 unless `found`. */
  credits: number;
  reason?: ColumnReason;
  missingInputs?: string[];
  /** Every provider call, and every provider passed over and why. */
  attempts: AttemptLog[];
}

/** Adapters read this placeholder as "no company website": they search by LinkedIn profile or company name instead. */
const NO_DOMAIN = "linkedin-capture.local";
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const sourceOf = (provider: object): CredentialSource => (provider as { credentialSource?: CredentialSource }).credentialSource ?? "platform";
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

function missingInputs(operation: ColumnOperation, i: ColumnInputs): string[] {
  const need = (...names: Array<keyof ColumnInputs>) => names.filter((n) => !text(i[n]));
  switch (operation) {
    case "verify_email":
      return need("email");
    case "company_domain":
      return need("companyName");
    case "company_data":
      return text(i.companyDomain) || text(i.companyName) ? [] : ["companyDomain", "companyName"];
    case "linkedin_profile":
      if (text(i.linkedinUrl)) return [];
      return [...need("fullName"), ...(text(i.companyName) || text(i.companyDomain) ? [] : ["companyDomain", "companyName"])];
    default:
      return text(i.linkedinUrl) ? [] : need("fullName", "companyDomain");
  }
}

/** One value a provider gave that passes the column's rule. */
interface Passed {
  value: ColumnValue;
  confidence?: number;
  verification?: EmailVerification;
}
/** `rejected`: the provider answered, but not with something that passes. */
type Judged = Passed | { rejected: ColumnReason; why: string; value?: ColumnValue; verification?: EmailVerification };

export async function runColumnWaterfall(request: ColumnRequest): Promise<ColumnResult> {
  const { operation, inputs, maxCredits } = request;
  const attempts: AttemptLog[] = [];
  const done = (status: ColumnStatus, rest: Partial<ColumnResult> = {}): ColumnResult => ({ operation, status, credits: 0, ...rest, attempts });

  const missing = missingInputs(operation, inputs);
  if (missing.length) return done("needs_input", { reason: "missing_inputs", missingInputs: missing });
  if (!request.providers.length) return done("error", { reason: "no_providers" });
  if (request.operation === "find_email" && (request.rule?.mustBeValid ?? true) && !request.verifiers.length) {
    return done("error", { reason: "verification_unavailable" });
  }

  const log = (provider: string, step: string, status: AttemptLog["status"], rest: Partial<AttemptLog> = {}) =>
    attempts.push({ order: attempts.length + 1, provider, operation: step, status, latencyMs: 0, ...rest });

  /** One provider call, logged whatever happens. */
  async function call<T>(provider: { name: string }, step: string, fn: () => Promise<T | null>): Promise<{ value: T | null; failed: boolean }> {
    const started = Date.now();
    const credentialSource = sourceOf(provider);
    try {
      const value = await fn();
      log(provider.name, step, value == null ? "miss" : "ok", { latencyMs: Date.now() - started, credentialSource });
      return { value, failed: false };
    } catch (error) {
      log(provider.name, step, "error", { latencyMs: Date.now() - started, credentialSource, detail: error instanceof Error ? error.message : String(error) });
      return { value: null, failed: true };
    }
  }

  const domain = text(inputs.companyDomain) ?? NO_DOMAIN;
  const fullName = text(inputs.fullName) ?? "";
  const linkedinUrl = text(inputs.linkedinUrl);
  const companyName = text(inputs.companyName);
  /** Verdicts already bought for an address, so two finders that agree are verified once. */
  const verdicts = new Map<string, EmailVerification | null>();

  /** The first definite verdict on an address; null when no verifier could answer. */
  async function verdictOn(address: string, verifiers: EmailVerifier[]): Promise<EmailVerification | null> {
    const key = address.toLowerCase();
    if (verdicts.has(key)) return verdicts.get(key)!;
    let verdict: EmailVerification | null = null;
    for (const verifier of verifiers) {
      const { value } = await call(verifier, "verify", () => verifier.verify(address));
      if (!value) continue;
      verdict = value;
      if (value.status !== "unknown") break;
    }
    verdicts.set(key, verdict);
    return verdict;
  }

  /** Calls one provider and judges what it returns; null when it had nothing. */
  async function ask(provider: ColumnRequest["providers"][number]): Promise<{ judged: Judged | null; failed: boolean }> {
    const answer = async <T>(step: string, fn: () => Promise<T | null>, judge: (value: T) => Judged | Promise<Judged>) => {
      const { value, failed } = await call(provider, step, fn);
      return { judged: value == null ? null : await judge(value), failed };
    };
    switch (request.operation) {
      case "find_email": {
        const p = provider as EmailFinder;
        return answer(
          "findEmail",
          () => p.findEmail(fullName, domain, { companyName, linkedinUrl }),
          async (found): Promise<Judged> => {
            const address = text(found.email);
            if (!address || !EMAIL.test(address)) return { rejected: "quality_rule", why: "not an email address" };
            if (!(request.rule?.mustBeValid ?? true)) return { value: address, confidence: found.confidence };
            const verdict = await verdictOn(address, request.verifiers);
            if (!verdict) return { rejected: "verification_unavailable", why: "no verifier could check the address" };
            const passes = verdict.status === "valid" || (verdict.status === "catch_all" && Boolean(request.rule?.acceptCatchAll));
            return passes
              ? { value: address, confidence: found.confidence, verification: verdict }
              : { rejected: "quality_rule", why: `email status ${verdict.status}` };
          }
        );
      }
      case "verify_email": {
        const p = provider as EmailVerifier;
        return answer("verify", () => p.verify(inputs.email!.trim()), (verdict): Judged => {
          const value: EmailVerdict = verdict.status;
          return value === "unknown" ? { rejected: "no_match", why: "status unknown", value, verification: verdict } : { value, verification: verdict };
        });
      }
      case "find_phone": {
        const p = provider as PhoneProvider;
        const wanted = request.rule?.phoneTypes ?? ["mobile", "direct"];
        return answer("fetchPhone", () => p.fetchPhone(fullName, domain, linkedinUrl, text(inputs.email)), (phone: PhoneData): Judged => {
          // Sample numbers some providers return without a paid plan are not the person's number.
          if (phone.sampleData) return { rejected: "quality_rule", why: "sample data" };
          const value: { mobile?: string; direct?: string } = {};
          for (const type of wanted) {
            const number = text(phone[type]);
            if (number) value[type] = number;
          }
          return Object.keys(value).length ? { value } : { rejected: "quality_rule", why: `no ${wanted.join(" or ")} number` };
        });
      }
      case "company_data": {
        const p = provider as FirmographicsProvider;
        return answer("fetchCompany", () => p.fetchCompany(domain, companyName), (company: CompanyData): Judged => {
          const all: Record<CompanyField, string | number | undefined> = {
            industry: text(company.industry),
            headcount: typeof company.employeeCount === "number" && company.employeeCount > 0 ? company.employeeCount : undefined,
            location: [company.hqCity, company.hqCountry].map(text).filter(Boolean).join(", ") || undefined,
            revenueBand: text(company.revenueBand),
            linkedinUrl: text(company.linkedinUrl),
            description: text(company.description),
          };
          return picked(all, request.rule?.fields ?? [...COMPANY_FIELDS]);
        });
      }
      case "linkedin_profile": {
        const p = provider as PersonProfileProvider;
        return answer(
          "fetchProfile",
          () => p.fetchProfile({ fullName: fullName || undefined, companyName, companyDomain: text(inputs.companyDomain), linkedinUrl }),
          (profile: PersonProfile): Judged =>
            picked(Object.fromEntries(PROFILE_FIELDS.map((f) => [f, text(profile[f])])) as Record<ProfileField, string | undefined>, request.rule?.fields ?? [...PROFILE_FIELDS])
        );
      }
      case "company_domain": {
        const p = provider as CompanyDomainProvider;
        return answer("findDomain", () => p.findDomain(companyName!), (found: string): Judged => {
          const value = found
            .trim()
            .toLowerCase()
            .replace(/^https?:\/\//, "")
            .replace(/^www\./, "")
            .replace(/[/?#].*$/, "");
          return DOMAIN.test(value) && !isSyntheticCaptureDomain(value) ? { value } : { rejected: "quality_rule", why: "not a company domain" };
        });
      }
    }
  }

  let tooDear = 0;
  let answered = false;
  let failed = false;
  /** The most telling reason a value was turned down, and an "unknown" verdict to show with it. */
  let rejected: Extract<Judged, { rejected: ColumnReason }> | null = null;

  for (const provider of request.providers) {
    const source = sourceOf(provider);
    const credits = request.creditsFor(source);
    if (!Number.isInteger(credits) || credits < 0) throw new Error("creditsFor must give a whole number of credits");
    if (maxCredits !== undefined && credits > maxCredits) {
      tooDear += 1;
      log(provider.name, "max-credits", "skipped", { detail: `costs ${credits} credits, more than the column's maximum of ${maxCredits}` });
      continue;
    }
    const outcome = await ask(provider);
    failed ||= outcome.failed;
    answered ||= !outcome.failed;
    if (!outcome.judged) continue;
    if ("rejected" in outcome.judged) {
      rejected = outcome.judged;
      log(provider.name, "quality-gate", "skipped", { detail: outcome.judged.why });
      continue;
    }
    return done("found", { ...outcome.judged, provider: provider.name, credentialSource: source, credits });
  }

  if (tooDear === request.providers.length) return done("skipped", { reason: "max_credits" });
  if (rejected) {
    return done(rejected.rejected === "verification_unavailable" ? "error" : "not_found", {
      reason: rejected.rejected,
      ...(rejected.value === undefined ? {} : { value: rejected.value, verification: rejected.verification }),
    });
  }
  // A miss from any provider means the value was looked for; only failures all round is an error.
  return answered || !failed ? done("not_found", { reason: "no_match" }) : done("error", { reason: "provider_error" });
}

/** The asked-for fields that have a value; a match needs at least one. */
function picked<K extends string>(all: Record<K, string | number | undefined>, fields: readonly K[]): Judged {
  const value = Object.fromEntries(fields.flatMap((f) => (all[f] === undefined ? [] : [[f, all[f]]])));
  return Object.keys(value).length ? { value } : { rejected: "quality_rule", why: "none of the chosen fields" };
}
