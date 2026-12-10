/** Fields the engine can enrich, in waterfall order. */
export type EnrichField = "company" | "email" | "validation" | "phone";

export interface EnrichmentInput {
  prospectId: string;
  companyDomain: string;
  companyName?: string;
  fullName?: string;
  title?: string;
  /** Existing email, if any — skips finding, still validated. */
  email?: string;
  linkedinUrl?: string;
  /** Activation / corpus cache — internal_graph step (no external spend). */
  cachedEmail?: string;
  cachedCompany?: CompanyData;
  /** AI lead score (0–100). Phone enrichment is gated on this (> 80). */
  leadScore?: number;
  /** Per-request: look up the phone even when the lead score is at or below the gate (name gate still applies). */
  bypassPhoneGate?: boolean;
  /** Per-workspace score gate; overrides the engine option when set. */
  phoneScoreGate?: number;
  /** Re-score after firmographics, right before the phone gate. */
  resolveLeadScoreForPhone?: (company?: CompanyData) => Promise<number>;
  /** Which fields to enrich. Defaults to company + email + validation. */
  fields?: EnrichField[];
  /**
   * 0-1 minimum email-finder confidence to accept before trying the next provider
   * (8.3 workbook quality thresholds). Default 0 keeps the original behavior: accept
   * the first provider that returns any email, regardless of confidence. Per-call
   * (not constructor-level) so a shared, cached engine instance can serve both plain
   * enrichment and workbook runs with different thresholds.
   */
  emailQualityThreshold?: number;
}

export type CredentialSource = "workspace" | "platform";

export type WithCredential<T> = T & { credentialSource?: CredentialSource };

export interface FieldResult {
  field: string;
  value?: string;
  valueJson?: unknown;
  provider: string;
  confidence?: number;
  validationStatus?: string;
  isPrimary?: boolean;
  billingSource?: CredentialSource;
}

export type AttemptStatus = "ok" | "miss" | "error" | "skipped" | "bypassed";

export interface AttemptLog {
  order: number;
  provider: string;
  operation: string;
  status: AttemptStatus;
  latencyMs: number;
  detail?: string;
  /** Whose provider key made the call; set on real provider calls (PAPI-013 cost tracking). */
  credentialSource?: CredentialSource;
}

export interface EnrichmentOutcome {
  prospectId: string;
  results: FieldResult[];
  attempts: AttemptLog[];
  /** Billable outcomes (one per successful paid step). */
  creditsUsed: number;
}

// --- Company firmographics --------------------------------------------------

export interface CompanyData {
  companyName?: string;
  industry?: string;
  employeeCount?: number;
  /**
   * The provider's size band ("51-200", "10001+") when it gives a range, not a count. Then
   * `employeeCount` is only an approximation for scoring; never store it as the real count.
   */
  employeeRange?: string;
  annualRevenue?: number;
  hqCountry?: string;
  hqCity?: string;
  foundedDate?: string;
  /** Returned by providers that have them; Workbooks V2 company columns can show these. */
  revenueBand?: string;
  linkedinUrl?: string;
  description?: string;
}

export interface FirmographicsProvider {
  readonly name: string;
  fetchCompany(domain: string, name?: string): Promise<CompanyData | null>;
}

// --- Email finding ----------------------------------------------------------

export interface FoundEmail {
  email: string;
  confidence: number;
}

/** Extra context for email finders when companyDomain is a LinkedIn capture placeholder. */
export interface EmailFindContext {
  companyName?: string;
  linkedinUrl?: string;
}

export interface EmailFinder {
  readonly name: string;
  findEmail(
    fullName: string,
    domain: string,
    context?: EmailFindContext
  ): Promise<FoundEmail | null>;
}

// --- Email verification -----------------------------------------------------

export type EmailVerdict = "valid" | "invalid" | "catch_all" | "risky" | "unknown";

export interface EmailVerification {
  status: EmailVerdict;
  deliverabilityScore: number; // 0–100
  catchAll: boolean;
  risky: boolean;
}

export interface EmailVerifier {
  readonly name: string;
  verify(email: string): Promise<EmailVerification>;
}

// --- Phone ------------------------------------------------------------------

export interface PhoneData {
  mobile?: string;
  direct?: string;
  hq?: string;
  /** ContactOut free-tier sample payload — not verified live data. */
  sampleData?: boolean;
  sampleMessage?: string;
}

export interface PhoneProvider {
  readonly name: string;
  fetchPhone(
    fullName: string,
    domain: string,
    linkedinUrl?: string,
    email?: string
  ): Promise<PhoneData | null>;
}

// --- Person profile and company domain (Workbooks V2 columns) ----------------

export interface PersonLookup {
  fullName?: string;
  companyName?: string;
  companyDomain?: string;
  linkedinUrl?: string;
}

export interface PersonProfile {
  title?: string;
  seniority?: string;
  location?: string;
  currentCompany?: string;
  startDate?: string;
}

/** No adapter implements this yet. */
export interface PersonProfileProvider {
  readonly name: string;
  fetchProfile(person: PersonLookup): Promise<PersonProfile | null>;
}

/** No adapter implements this yet. */
export interface CompanyDomainProvider {
  readonly name: string;
  findDomain(companyName: string): Promise<string | null>;
}

export interface ProviderRegistry {
  firmographics: FirmographicsProvider[];
  emailFinders: EmailFinder[];
  emailVerifiers: EmailVerifier[];
  phone: PhoneProvider[];
}

/** Phone enrichment only runs when lead score exceeds this. */
export const PHONE_SCORE_GATE = 80;
