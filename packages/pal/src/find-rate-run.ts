import { createHash } from "node:crypto";
import { eligibleFor, type BenchProviders, type BenchRow, type ComparedField } from "./find-rate.js";
import { isSyntheticCaptureDomain } from "./capture-domains.js";
import type { ProviderRegistry } from "./types.js";

/**
 * What a paid find-rate run needs around the comparison (WB2-113): a sample that is what it says, providers that are
 * real, a count of every lookup, and an upper bound on them before any is made.
 */

/** Reserved for documentation and tests (RFC 2606, RFC 6761): no real company is at such a domain. */
const RESERVED = /(^|\.)(example|test|invalid|localhost)$|(^|\.)example\.(com|net|org)$/i;

export interface SampleCheck {
  rows: number;
  /** Rows each field can be asked of. */
  eligible: Record<ComparedField, number>;
  withLinkedin: number;
  withCompanyName: number;
  distinctDomains: number;
  /** Problems that stop a live run. Counts and row ids only: nothing about the people. */
  problems: string[];
}

export function checkSample(rows: BenchRow[]): SampleCheck {
  const problems: string[] = [];
  /** An id is quoted only if it can't say who someone is; otherwise the line of the file is. */
  const pseudonym = (id: string) => /^[A-Za-z]{0,6}[-_]?\d{1,9}$/.test(id);
  const line = new Map(rows.map((r, i) => [r.id, `line ${i + 2}`]));
  const list = (ids: string[]) => `${ids.slice(0, 5).map((id) => (pseudonym(id) ? id : (line.get(id) ?? id))).join(", ")}${ids.length > 5 ? ", …" : ""}`;
  const add = (what: string, ids: string[]) => ids.length && problems.push(`${ids.length} ${what} (${list(ids)})`);
  const domain = (r: BenchRow) => r.companyDomain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  add("rows with a reserved or placeholder domain, which no real person has", rows.filter((r) => domain(r) && (RESERVED.test(domain(r)) || isSyntheticCaptureDomain(domain(r)))).map((r) => r.id));
  // An id is written into results, so it must say nothing about the person.
  add("row ids that look like personal information (use pseudonymous ids such as row-0001)", rows.filter((r) => !pseudonym(r.id)).map((r) => r.id));
  const seen = new Map<string, string>();
  const repeats: string[] = [];
  for (const r of rows) {
    const key = `${r.fullName.trim().toLowerCase()}|${domain(r)}`;
    if (seen.has(key)) repeats.push(r.id);
    else seen.set(key, r.id);
  }
  add("rows that repeat a person already in the sample", repeats);
  const eligible = (field: ComparedField) => rows.filter((r) => eligibleFor(field, r)).length;
  return {
    rows: rows.length,
    eligible: { company: eligible("company"), email: eligible("email"), phone: eligible("phone") },
    withLinkedin: rows.filter((r) => r.linkedinUrl?.trim()).length,
    withCompanyName: rows.filter((r) => r.companyName?.trim()).length,
    distinctDomains: new Set(rows.map(domain).filter(Boolean)).size,
    problems,
  };
}

/** PAL names two adapters differently from the provider id. */
const providerId = (name: string) => (name === "peopledatalabs" ? "pdl" : name === "hunter-verify" ? "hunter" : name);
const real = <T extends { name: string }>(list: T[]) => list.filter((p) => !p.name.startsWith("stub-"));

/**
 * The providers both engines may be compared on. Without a key PAL's registry puts a stub in, which invents answers;
 * those are taken out. A field is comparable only if both engines have a real provider for each step of it.
 */
export function liveProviders(providers: BenchProviders): { providers: BenchProviders; missing: Partial<Record<ComparedField, string[]>>; differences: string[] } {
  const old: ProviderRegistry = { emailFinders: real(providers.old.emailFinders), emailVerifiers: real(providers.old.emailVerifiers), phone: real(providers.old.phone), firmographics: real(providers.old.firmographics) };
  const next = { findEmail: real(providers.new.findEmail), verifyEmail: real(providers.new.verifyEmail), findPhone: real(providers.new.findPhone), companyData: real(providers.new.companyData) };
  const steps: Array<{ field: ComparedField; step: string; old: Array<{ name: string }>; new: Array<{ name: string }> }> = [
    { field: "company", step: "company data provider", old: old.firmographics, new: next.companyData },
    { field: "email", step: "email finder", old: old.emailFinders, new: next.findEmail },
    { field: "email", step: "email verifier", old: old.emailVerifiers, new: next.verifyEmail },
    { field: "phone", step: "phone provider", old: old.phone, new: next.findPhone },
  ];
  const missing: Partial<Record<ComparedField, string[]>> = {};
  const differences: string[] = [];
  for (const s of steps) {
    if (!s.old.length || !s.new.length) (missing[s.field] ??= []).push(`no real ${s.step} for ${!s.old.length && !s.new.length ? "either engine" : `the ${s.old.length ? "new" : "old"} engine`}`);
    const ids = (list: Array<{ name: string }>) => list.map((p) => providerId(p.name)).join(" → ");
    if (ids(s.old) !== ids(s.new)) differences.push(`${s.step}: old ${ids(s.old) || "none"}; new ${ids(s.new) || "none"}`);
  }
  return { providers: { old, new: next }, missing, differences };
}

export interface Lookup {
  engine: "old" | "new";
  operation: "company" | "findEmail" | "verify" | "phone";
  provider: string;
  outcome: "answered" | "empty" | "error";
}

/** The same providers, reporting each call as it ends. What a provider answers is never reported, only that it did. */
export function counted(providers: BenchProviders, onLookup: (lookup: Lookup) => void): BenchProviders {
  const wrap = <P extends { name: string }>(engine: Lookup["engine"], operation: Lookup["operation"], method: string) => (provider: P): P => {
    const copy = Object.create(provider) as Record<string, unknown>;
    Object.defineProperty(copy, method, {
      value: async (...args: unknown[]) => {
        const note = (outcome: Lookup["outcome"]) => onLookup({ engine, operation, provider: providerId(provider.name), outcome });
        try {
          const answer = await (provider as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!(...args);
          note(answer == null ? "empty" : "answered");
          return answer;
        } catch (error) {
          note("error");
          throw error;
        }
      },
    });
    return copy as unknown as P;
  };
  return {
    old: {
      firmographics: providers.old.firmographics.map(wrap("old", "company", "fetchCompany")),
      emailFinders: providers.old.emailFinders.map(wrap("old", "findEmail", "findEmail")),
      emailVerifiers: providers.old.emailVerifiers.map(wrap("old", "verify", "verify")),
      phone: providers.old.phone.map(wrap("old", "phone", "fetchPhone")),
    },
    new: {
      companyData: providers.new.companyData.map(wrap("new", "company", "fetchCompany")),
      findEmail: providers.new.findEmail.map(wrap("new", "findEmail", "findEmail")),
      verifyEmail: providers.new.verifyEmail.map(wrap("new", "verify", "verify")),
      findPhone: providers.new.findPhone.map(wrap("new", "phone", "fetchPhone")),
    },
  };
}

export interface CallBound {
  /** Calls for one run over the sample if every provider answers first time, per field, both engines together. */
  fewest: Record<ComparedField, number>;
  /** Calls for one run if every provider has to be tried, per field, both engines together. */
  most: Record<ComparedField, number>;
  /** The most calls any single row can cost, both engines. */
  mostPerRow: number;
  /** The most calls to each provider in one run: `provider operation` → calls. */
  mostByProvider: Record<string, number>;
}

/** An upper bound on the lookups of one run, from the providers configured and the rows eligible. Makes no call. */
export function boundCalls(providers: BenchProviders, eligible: Record<ComparedField, number>): CallBound {
  const { old, new: next } = providers;
  /** At least one call for each step that has a provider. */
  const once = (...steps: unknown[][]) => steps.filter((s) => s.length).length;
  const per: Record<ComparedField, { fewest: number; most: number }> = {
    company: { fewest: once(old.firmographics, next.companyData), most: old.firmographics.length + next.companyData.length },
    // Old: every finder may be asked, then one address is checked by up to every verifier. New: each finder's address may be.
    email: { fewest: once(old.emailFinders, old.emailVerifiers, next.findEmail, next.verifyEmail), most: old.emailFinders.length + old.emailVerifiers.length + next.findEmail.length * (1 + next.verifyEmail.length) },
    phone: { fewest: once(old.phone, next.findPhone), most: old.phone.length + next.findPhone.length },
  };
  const mostByProvider: Record<string, number> = {};
  const add = (list: Array<{ name: string }>, operation: string, calls: number) => {
    for (const p of list) mostByProvider[`${providerId(p.name)} ${operation}`] = (mostByProvider[`${providerId(p.name)} ${operation}`] ?? 0) + calls;
  };
  add(old.firmographics, "company", eligible.company);
  add(next.companyData, "company", eligible.company);
  add(old.emailFinders, "findEmail", eligible.email);
  add(next.findEmail, "findEmail", eligible.email);
  add(old.emailVerifiers, "verify", eligible.email);
  add(next.verifyEmail, "verify", eligible.email * next.findEmail.length);
  add(old.phone, "phone", eligible.phone);
  add(next.findPhone, "phone", eligible.phone);
  const fields = Object.keys(per) as ComparedField[];
  const total = (key: "fewest" | "most") => Object.fromEntries(fields.map((f) => [f, per[f][key] * eligible[f]])) as Record<ComparedField, number>;
  return { fewest: total("fewest"), most: total("most"), mostPerRow: fields.reduce((sum, f) => sum + (eligible[f] ? per[f].most : 0), 0), mostByProvider };
}

/** Names the exact sample and providers a saved run belongs to, so it is not carried on with others. */
export const runFingerprint = (sample: string, providers: BenchProviders): string =>
  createHash("sha256")
    .update(sample)
    .update(JSON.stringify([providers.old.firmographics, providers.old.emailFinders, providers.old.emailVerifiers, providers.old.phone, providers.new.companyData, providers.new.findEmail, providers.new.verifyEmail, providers.new.findPhone].map((l) => l.map((p) => p.name))))
    .digest("hex");
