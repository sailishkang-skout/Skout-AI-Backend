import { describe, expect, it, vi } from "vitest";
import { compareWaterfalls, eligibleFor, meetsGoal, summarize, type BenchProviders, type BenchRow } from "./find-rate.js";
import type { EmailVerdict, ProviderRegistry } from "./types.js";

const verdict = (status: EmailVerdict) => ({ status, deliverabilityScore: 90, catchAll: false, risky: false });
/** A finder answering from a table of full name → address. */
const finder = (name: string, table: Record<string, string | "throw">) => ({
  name,
  findEmail: vi.fn(async (fullName: string) => {
    const hit = table[fullName];
    if (hit === "throw") throw new Error("503");
    return hit ? { email: hit, confidence: 0.9 } : null;
  }),
});
const verifier = (name: string, table: Record<string, EmailVerdict>) => ({ name, verify: vi.fn(async (email: string) => verdict(table[email] ?? "invalid")) });
const phone = (name: string, table: Record<string, { mobile?: string; sampleData?: boolean } | "throw">) => ({
  name,
  fetchPhone: vi.fn(async (fullName: string) => {
    const hit = table[fullName];
    if (hit === "throw") throw new Error("503");
    return hit ?? null;
  }),
});
const company = (name: string, table: Record<string, Record<string, unknown>>) => ({ name, fetchCompany: vi.fn(async (domain: string) => (table[domain] ?? null) as never) });

const row = (id: string, fullName = id): BenchRow => ({ id, fullName, companyDomain: `${id}.example.com` });

function providers(parts: { finders?: ReturnType<typeof finder>[]; verifiers?: ReturnType<typeof verifier>[]; phones?: ReturnType<typeof phone>[]; companies?: ReturnType<typeof company>[] }): BenchProviders {
  const finders = parts.finders ?? [];
  const verifiers = parts.verifiers ?? [];
  const phones = parts.phones ?? [];
  const companies = parts.companies ?? [];
  const old: ProviderRegistry = { emailFinders: finders, emailVerifiers: verifiers, phone: phones, firmographics: companies };
  return { old, new: { findEmail: finders, verifyEmail: verifiers, findPhone: phones, companyData: companies } };
}

describe("find-rate comparison", () => {
  it("counts found, miss, invalid and error separately for each field and engine", async () => {
    const rows = [row("a"), row("b"), row("c"), row("d")];
    const p = providers({
      finders: [finder("f", { a: "a@a.example.com", b: "b@b.example.com", c: "throw" })],
      verifiers: [verifier("v", { "a@a.example.com": "valid", "b@b.example.com": "invalid" })],
      phones: [phone("p", { a: { mobile: "+1555" }, b: { sampleData: true }, c: "throw" })],
      companies: [company("co", { "a.example.com": { industry: "Software" } })],
    });
    const summary = Object.fromEntries(summarize(await compareWaterfalls(rows, p)).map((c) => [c.field, c]));
    expect(summary.email!.new).toMatchObject({ eligible: 4, found: 1, invalid: 1, errors: 1, misses: 1 });
    expect(summary.email!.old).toMatchObject({ eligible: 4, found: 1, invalid: 1, errors: 1, misses: 1 });
    expect(summary.phone!.new).toMatchObject({ found: 1, invalid: 1, errors: 1, misses: 1 });
    expect(summary.phone!.old).toMatchObject({ found: 1, invalid: 1, errors: 1, misses: 1 });
    expect(summary.company!.new).toMatchObject({ found: 1, misses: 3 });
    expect(summary.company!.new.findRatePct).toBe(25);
  });

  it("opens the old engine's phone gate, so phone compares providers", async () => {
    const p = providers({ phones: [phone("p", { a: { mobile: "+1555" } })] });
    const [phoneResult] = summarize(await compareWaterfalls([row("a")], p)).filter((c) => c.field === "phone");
    expect(phoneResult!.old.found).toBe(1);
  });

  it("never gives the old engine a cached company or email", async () => {
    const f = finder("f", { a: "a@a.example.com" });
    await compareWaterfalls([row("a")], providers({ finders: [f], verifiers: [verifier("v", { "a@a.example.com": "valid" })] }));
    // Called by both engines, from the provider, each time.
    expect(f.findEmail).toHaveBeenCalledTimes(2);
  });

  it("shows where the new waterfall finds more: a second finder after an address that does not verify", async () => {
    const p = providers({
      finders: [finder("one", { a: "bad@a.example.com" }), finder("two", { a: "good@a.example.com" })],
      verifiers: [verifier("v", { "good@a.example.com": "valid" })],
    });
    const email = summarize(await compareWaterfalls([row("a")], p)).find((c) => c.field === "email")!;
    expect(email.old.found).toBe(0);
    expect(email.new.found).toBe(1);
    expect(email.diffPoints).toBe(100);
    expect(email.onlyNew).toEqual(["a"]);
    expect(meetsGoal([email])).toBe(true);
  });

  it("shows a regression per field and lists the rows, instead of averaging it away", async () => {
    // The old engine's pattern guess of first.last@domain verifies; the new waterfall has no such step.
    const p = providers({ finders: [finder("f", {})], verifiers: [verifier("v", { "ada.lovelace@a.example.com": "valid" })], phones: [phone("p", { "Ada Lovelace": { mobile: "+1" } })] });
    const rows = [{ ...row("a"), fullName: "Ada Lovelace" }];
    const summary = summarize(await compareWaterfalls(rows, p));
    const email = summary.find((c) => c.field === "email")!;
    const phoneField = summary.find((c) => c.field === "phone")!;
    expect(email.old.found).toBe(1);
    expect(email.new.found).toBe(0);
    expect(email.diffPoints).toBe(-100);
    expect(email.onlyOld).toEqual(["a"]);
    expect(phoneField.diffPoints).toBe(0);
    expect(meetsGoal(summary)).toBe(false);
  });

  it("uses the same eligible rows for both engines", () => {
    expect(eligibleFor("email", { id: "x", fullName: "", companyDomain: "a.com" })).toBe(false);
    expect(eligibleFor("company", { id: "x", fullName: "", companyDomain: "", companyName: "Acme" })).toBe(true);
    expect(eligibleFor("phone", { id: "x", fullName: "A B", companyDomain: "" })).toBe(false);
  });
});
