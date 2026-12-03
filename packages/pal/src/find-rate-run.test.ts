import { describe, expect, it, vi } from "vitest";
import { createRegistryFromConfig } from "./config.js";
import { compareWaterfalls, diagnoseEmail, summarize, type BenchProviders, type BenchRow, type RowResult } from "./find-rate.js";
import { boundCalls, checkSample, counted, liveProviders, runFingerprint, type Lookup } from "./find-rate-run.js";
import type { EmailVerdict, ProviderRegistry } from "./types.js";

const verdict = (status: EmailVerdict) => ({ status, deliverabilityScore: 90, catchAll: false, risky: false });
const finder = (name: string, answer: (fullName: string) => string | null) => ({ name, findEmail: vi.fn(async (fullName: string) => (answer(fullName) ? { email: answer(fullName)!, confidence: 0.9 } : null)) });
const verifier = (name: string, valid: (email: string) => boolean | "throw") => ({
  name,
  verify: vi.fn(async (email: string) => {
    const v = valid(email);
    if (v === "throw") throw new Error("503");
    return verdict(v ? "valid" : "invalid");
  }),
});
const phone = (name: string, answer: "throw" | null) => ({
  name,
  fetchPhone: vi.fn(async () => {
    if (answer === "throw") throw new Error("503");
    return answer;
  }),
});
const row = (id: string, fullName = id): BenchRow => ({ id, fullName, companyDomain: `${id}.acme-widgets.io` });
const both = (old: Partial<ProviderRegistry>): BenchProviders => {
  const full: ProviderRegistry = { emailFinders: [], emailVerifiers: [], phone: [], firmographics: [], ...old };
  return { old: full, new: { findEmail: full.emailFinders, verifyEmail: full.emailVerifiers, findPhone: full.phone, companyData: full.firmographics } };
};

describe("find-rate comparison: the same words mean the same for both engines", () => {
  it("counts an address nobody could check as an error for both", async () => {
    const email = summarize(await compareWaterfalls([row("a")], both({ emailFinders: [finder("f", () => "a@a.acme-widgets.io")], emailVerifiers: [verifier("v", () => "throw")] }))).find((c) => c.field === "email")!;
    expect([email.old.errors, email.new.errors, email.old.invalid, email.new.invalid]).toEqual([1, 1, 0, 0]);
  });

  it("counts a phone as a miss for both when one provider fails and another has nothing", async () => {
    const result = summarize(await compareWaterfalls([row("a")], both({ phone: [phone("p1", "throw"), phone("p2", null)] }))).find((c) => c.field === "phone")!;
    expect([result.old.misses, result.new.misses, result.old.errors, result.new.errors]).toEqual([1, 1, 0, 0]);
  });
});

describe("find-rate comparison: why email differs", () => {
  it("separates the old engine's pattern guess from the new engine's retry", async () => {
    // "guessed": no finder has an address, and the old engine's first.last guess is good.
    // "retried": the first finder's address is bad, the second's is good.
    const first = finder("one", (n) => (n === "Re Tried" ? "bad@retried.acme-widgets.io" : null));
    const second = finder("two", (n) => (n === "Re Tried" ? "re.good@retried.acme-widgets.io" : null));
    const check = verifier("v", (e) => e === "gus.essed@guessed.acme-widgets.io" || e === "re.good@retried.acme-widgets.io");
    const results = await compareWaterfalls([row("guessed", "Gus Essed"), row("retried", "Re Tried")], both({ emailFinders: [first, second], emailVerifiers: [check] }));
    expect(diagnoseEmail(results)).toEqual({
      onlyOld: { total: 1, patternGuess: 1, byProvider: {}, newOutcome: { miss: 1 } },
      onlyNew: { total: 1, afterTurnedDown: 1, other: 0 },
    });
  });
});

describe("find-rate run safeguards", () => {
  it("takes the stand-ins out and says which fields can't be compared", () => {
    // No keys at all: PAL's registry is nothing but stubs, which invent answers.
    const none = liveProviders({ old: createRegistryFromConfig({}), new: { findEmail: [], verifyEmail: [], findPhone: [], companyData: [] } });
    expect(none.providers.old).toEqual({ emailFinders: [], emailVerifiers: [], phone: [], firmographics: [] });
    expect(Object.keys(none.missing).sort()).toEqual(["company", "email", "phone"]);
    // Email keys only: email can be compared, the others cannot.
    const hunter = createRegistryFromConfig({ hunterApiKey: "k" });
    const some = liveProviders({ old: hunter, new: { findEmail: hunter.emailFinders, verifyEmail: hunter.emailVerifiers, findPhone: [], companyData: [] } });
    expect(some.missing.email).toBeUndefined();
    expect(Object.keys(some.missing).sort()).toEqual(["company", "phone"]);
    expect(some.providers.old.phone).toEqual([]);
  });

  it("refuses a sample that is not what it says, without quoting anyone", () => {
    const check = checkSample([
      { id: "row-1", fullName: "Real Person", companyDomain: "acme-widgets.io" },
      { id: "row-2", fullName: "Real Person", companyDomain: "https://www.acme-widgets.io/about" },
      { id: "row-3", fullName: "Made Up", companyDomain: "company-1.example" },
      { id: "jane.doe@secret.io", fullName: "Jane Doe", companyDomain: "secret.io" },
    ]);
    expect(check.problems).toHaveLength(3);
    expect(check.problems.join()).not.toMatch(/jane|secret\.io|acme/i);
    expect(check.problems.join()).toContain("line 5");
    expect(checkSample([{ id: "row-0001", fullName: "A B", companyDomain: "acme-widgets.io" }]).problems).toEqual([]);
  });

  it("counts every call as it is made, and bounds them beforehand", async () => {
    const providers = both({ emailFinders: [finder("one", () => "x@a.acme-widgets.io"), finder("two", () => "y@a.acme-widgets.io")], emailVerifiers: [verifier("v1", () => false), verifier("v2", () => false)] });
    const calls: Lookup[] = [];
    const rows = [row("a"), row("b")];
    await compareWaterfalls(rows, counted(providers, (l) => calls.push(l)), { fields: ["email"] });
    const bound = boundCalls(providers, { company: 0, email: rows.length, phone: 0 });
    expect(calls.length).toBeGreaterThanOrEqual(bound.fewest.email);
    expect(calls.length).toBeLessThanOrEqual(bound.most.email);
    // Old: one finder, one verdict. New: both finders, each address checked once (the first verifier answers).
    expect(calls.filter((c) => c.engine === "old")).toHaveLength(rows.length * 2);
    expect(calls.filter((c) => c.engine === "new")).toHaveLength(rows.length * 4);
    expect(bound.mostPerRow).toBe(2 + 2 + 2 * 3);
  });

  it("starts no new row once told to stop, and carries on later without asking again", async () => {
    const f = finder("f", () => "a@a.acme-widgets.io");
    const providers = both({ emailFinders: [f], emailVerifiers: [verifier("v", () => true)] });
    const rows = [row("a"), row("b"), row("c"), row("d")];
    const saved: RowResult[] = [];
    const first = await compareWaterfalls(rows, providers, { concurrency: 1, fields: ["email"], onResult: (r) => saved.push(r), stop: () => saved.length >= 2 });
    expect(first.map((r) => r.id)).toEqual(["a", "b"]);
    f.findEmail.mockClear();
    const all = await compareWaterfalls(rows, providers, { concurrency: 1, fields: ["email"], completed: new Map(saved.map((r) => [r.id, r])) });
    expect(all.map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
    // Two rows, both engines.
    expect(f.findEmail).toHaveBeenCalledTimes(4);
    expect(runFingerprint("x", providers)).not.toBe(runFingerprint("y", providers));
  });
});
