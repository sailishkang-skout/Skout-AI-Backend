import { COMPANY_FIELDS, EnrichmentEngine, runColumnWaterfall, type CompanyField, type ColumnResult } from "./engine.js";
import type { AttemptLog, CompanyData, EmailFinder, EmailVerifier, EnrichmentOutcome, FirmographicsProvider, PhoneProvider, ProviderRegistry } from "./types.js";

/**
 * Find-rate comparison of the old fixed waterfall (`EnrichmentEngine.enrich`) and the new per-column waterfall
 * (`runColumnWaterfall`) over the same rows (WB2-113; Workbooks PRD Goal 5).
 *
 * Pure: the caller supplies the providers. Nothing here changes either engine's order, stop rules or validation; it
 * only feeds both the same inputs, applies one validity rule to what each returns, and counts.
 *
 * Fairness rules built in:
 *  - the same eligible rows for both engines, per field;
 *  - no cached company or email is given to the old engine (the new one has no cache);
 *  - the old engine's lead-score phone gate is opened for every row (the new waterfall has none), so phone compares
 *    providers, not the gate. The gate itself is a documented difference, not measured here: it depends on each row's
 *    lead score, which a benchmark sample does not carry;
 *  - phone is asked in its own call by both engines, with the same inputs (the old engine would otherwise also pass the
 *    email it had just found to phone providers, which the new column is not given);
 *  - a value counts only if valid: an email verified `valid`; a phone that is not sample data; a company with at
 *    least one usable field.
 */
export const COMPARED_FIELDS = ["company", "email", "phone"] as const;
export type ComparedField = (typeof COMPARED_FIELDS)[number];

export interface BenchRow {
  id: string;
  fullName: string;
  companyDomain: string;
  companyName?: string;
  linkedinUrl?: string;
}

/** What one engine did with one row for one field. */
export type Outcome = "found" | "miss" | "invalid" | "error";

export interface Tally {
  eligible: number;
  found: number;
  misses: number;
  invalid: number;
  errors: number;
  /** found ÷ eligible × 100, to two decimals. */
  findRatePct: number;
}

export interface FieldComparison {
  field: ComparedField;
  old: Tally;
  new: Tally;
  /** new − old, in percentage points. */
  diffPoints: number;
  /** Rows the old engine found and the new one did not, and the reverse (ids), for diagnosing a regression. */
  onlyOld: string[];
  onlyNew: string[];
}

export interface RowResult {
  id: string;
  old: Partial<Record<ComparedField, Outcome>>;
  new: Partial<Record<ComparedField, Outcome>>;
}

/** The providers each engine is given. The new engine's lists follow the managed order for each operation. */
export interface BenchProviders {
  old: ProviderRegistry;
  new: { findEmail: EmailFinder[]; verifyEmail: EmailVerifier[]; findPhone: PhoneProvider[]; companyData: FirmographicsProvider[] };
}

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** Rows each field can be asked of: the same rule for both engines. */
export function eligibleFor(field: ComparedField, row: BenchRow): boolean {
  const hasDomain = Boolean(text(row.companyDomain));
  return field === "company" ? hasDomain || Boolean(text(row.companyName)) : Boolean(text(row.fullName)) && hasDomain;
}

const companyHasValue = (c: CompanyData | undefined): boolean =>
  Boolean(c && (text(c.industry) || (typeof c.employeeCount === "number" && c.employeeCount > 0) || [c.hqCity, c.hqCountry].some(text) || text(c.revenueBand) || text(c.linkedinUrl) || text(c.description)));

/** "error" only when every call for the operation failed; otherwise a miss. */
function missOrError(attempts: AttemptLog[], operation: string): Outcome {
  const calls = attempts.filter((a) => a.operation === operation);
  return calls.length > 0 && calls.every((a) => a.status === "error") ? "error" : "miss";
}

export function classifyOld(field: ComparedField, outcome: EnrichmentOutcome): Outcome {
  const find = (name: string) => outcome.results.find((r) => r.field === name);
  switch (field) {
    case "company": {
      const company = find("company");
      if (!company?.valueJson) return missOrError(outcome.attempts, "fetchCompany");
      return companyHasValue(company.valueJson as CompanyData) ? "found" : "invalid";
    }
    case "email": {
      const email = find("email");
      // The old engine promotes an email only when a verifier says valid.
      if (email?.isPrimary && find("email_status")?.validationStatus === "valid") return "found";
      // Its own pattern guess (made when no finder had an address) that did not verify is not a provider's answer:
      // the row is a miss, or an error if every finder failed.
      if (!email || email.provider === "pattern-gen") return missOrError(outcome.attempts, "findEmail");
      return "invalid";
    }
    case "phone": {
      const phone = outcome.results.find((r) => r.field === "phone");
      if (phone?.isPrimary) return phone.validationStatus === "sample" ? "invalid" : "found";
      if (phone?.validationStatus === "error") return "error";
      return "miss";
    }
  }
}

export function classifyNew(result: ColumnResult): Outcome {
  if (result.status === "found") return "found";
  if (result.status === "error") return "error";
  if (result.status === "not_found" && result.reason === "quality_rule") return "invalid";
  return "miss";
}

export interface RunOptions {
  /** Rows in flight at once. Default 4. */
  concurrency?: number;
  /** Credits per found value, as the engines take them. Both are given the same price. */
  creditsFor?: () => number;
  onRow?: (done: number, total: number) => void;
}

/** Runs both engines over every row. Which goes first alternates by row, so neither benefits from warmed provider caches. */
export async function compareWaterfalls(rows: BenchRow[], providers: BenchProviders, options: RunOptions = {}): Promise<RowResult[]> {
  const creditsFor = options.creditsFor ?? (() => 1);
  const open = new EnrichmentEngine(providers.old, { phoneScoreGate: 80 });
  const results: RowResult[] = new Array(rows.length);
  let next = 0;
  let done = 0;

  const runOld = async (row: BenchRow): Promise<Partial<Record<ComparedField, Outcome>>> => {
    const out: Partial<Record<ComparedField, Outcome>> = {};
    const ask = (fields: Array<"company" | "email" | "validation" | "phone">) =>
      open.enrich({
        prospectId: row.id,
        companyDomain: row.companyDomain,
        companyName: row.companyName,
        fullName: row.fullName,
        linkedinUrl: row.linkedinUrl,
        // Above the gate, so phone is looked up for every row; the old engine's other rules are untouched.
        leadScore: 100,
        fields,
      });
    const company = eligibleFor("company", row);
    const email = eligibleFor("email", row);
    if (company || email) {
      const outcome = await ask([...(company ? (["company"] as const) : []), ...(email ? (["email", "validation"] as const) : [])]);
      if (company) out.company = classifyOld("company", outcome);
      if (email) out.email = classifyOld("email", outcome);
    }
    if (eligibleFor("phone", row)) out.phone = classifyOld("phone", await ask(["phone"]));
    return out;
  };

  const runNew = async (row: BenchRow): Promise<Partial<Record<ComparedField, Outcome>>> => {
    const out: Partial<Record<ComparedField, Outcome>> = {};
    const inputs = { fullName: row.fullName, companyDomain: row.companyDomain, companyName: row.companyName, linkedinUrl: row.linkedinUrl };
    if (eligibleFor("company", row)) {
      out.company = classifyNew(await runColumnWaterfall({ operation: "company_data", inputs, creditsFor, providers: providers.new.companyData, rule: { fields: [...COMPANY_FIELDS] as CompanyField[] } }));
    }
    if (eligibleFor("email", row)) {
      out.email = classifyNew(await runColumnWaterfall({ operation: "find_email", inputs, creditsFor, providers: providers.new.findEmail, verifiers: providers.new.verifyEmail, rule: { mustBeValid: true } }));
    }
    if (eligibleFor("phone", row)) {
      out.phone = classifyNew(await runColumnWaterfall({ operation: "find_phone", inputs, creditsFor, providers: providers.new.findPhone }));
    }
    return out;
  };

  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= rows.length) return;
      const row = rows[index]!;
      let oldOut: Partial<Record<ComparedField, Outcome>>;
      let newOut: Partial<Record<ComparedField, Outcome>>;
      if (index % 2 === 0) {
        oldOut = await runOld(row);
        newOut = await runNew(row);
      } else {
        newOut = await runNew(row);
        oldOut = await runOld(row);
      }
      results[index] = { id: row.id, old: oldOut, new: newOut };
      options.onRow?.(++done, rows.length);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, worker));
  return results;
}

const pct = (n: number, d: number) => (d === 0 ? 0 : Math.round((n / d) * 10_000) / 100);

function tally(outcomes: Outcome[]): Tally {
  const count = (o: Outcome) => outcomes.filter((x) => x === o).length;
  return { eligible: outcomes.length, found: count("found"), misses: count("miss"), invalid: count("invalid"), errors: count("error"), findRatePct: pct(count("found"), outcomes.length) };
}

/** Per-field comparison. Fields are never averaged together. */
export function summarize(results: RowResult[]): FieldComparison[] {
  return COMPARED_FIELDS.map((field) => {
    const rows = results.filter((r) => r.old[field] !== undefined && r.new[field] !== undefined);
    const old = tally(rows.map((r) => r.old[field]!));
    const next = tally(rows.map((r) => r.new[field]!));
    return {
      field,
      old,
      new: next,
      diffPoints: Math.round((next.findRatePct - old.findRatePct) * 100) / 100,
      onlyOld: rows.filter((r) => r.old[field] === "found" && r.new[field] !== "found").map((r) => r.id),
      onlyNew: rows.filter((r) => r.new[field] === "found" && r.old[field] !== "found").map((r) => r.id),
    };
  });
}

/** True when the new waterfall matches or beats the old one in every field. */
export const meetsGoal = (comparison: FieldComparison[]): boolean => comparison.every((c) => c.diffPoints >= 0);
