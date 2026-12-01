import { describe, expect, it, vi } from "vitest";
import { COLUMN_OPERATIONS, EnrichmentEngine, runColumnWaterfall, type ColumnRequest } from "./engine.js";
import type { CredentialSource, EmailVerdict, ProviderRegistry } from "./types.js";

const own = <T extends object>(provider: T) => Object.assign(provider, { credentialSource: "workspace" as CredentialSource });
const finder = (name: string, email: string | null) => ({ name, findEmail: vi.fn(async () => (email === null ? null : { email, confidence: 0.9 })) });
const verifier = (name: string, verdicts: Record<string, EmailVerdict> | EmailVerdict) => ({
  name,
  verify: vi.fn(async (email: string) => ({ status: typeof verdicts === "string" ? verdicts : (verdicts[email] ?? "invalid"), deliverabilityScore: 90, catchAll: false, risky: false })),
});
const phone = (name: string, data: Record<string, unknown> | null) => ({ name, fetchPhone: vi.fn(async () => data) });
const company = (name: string, data: Record<string, unknown> | null) => ({ name, fetchCompany: vi.fn(async () => data) });
const profile = (name: string, data: Record<string, unknown> | null) => ({ name, fetchProfile: vi.fn(async () => data) });
const domains = (name: string, domain: string | null) => ({ name, findDomain: vi.fn(async () => domain) });
const broken = <K extends string>(name: string, method: K) => ({ name, [method]: vi.fn(async () => Promise.reject(new Error("503 from provider"))) }) as { name: string } & Record<K, ReturnType<typeof vi.fn>>;

const price = (platform: number) => (source: CredentialSource) => (source === "workspace" ? Math.ceil((platform * 3) / 4) : platform);
const person = { fullName: "Ada Lovelace", companyDomain: "acme.com" };

/** For each operation: a request whose first provider misses, second passes, third must never be called. */
const cases: Array<{ operation: ColumnRequest["operation"]; value: unknown; build: () => { request: ColumnRequest; third: ReturnType<typeof vi.fn> } }> = [
  {
    operation: "find_email",
    value: "ada@acme.com",
    build: () => {
      const third = finder("c", "other@acme.com");
      return { third: third.findEmail, request: { operation: "find_email", inputs: person, creditsFor: price(1), providers: [finder("a", null), finder("b", "ada@acme.com"), third], verifiers: [verifier("v", "valid")] } };
    },
  },
  {
    operation: "verify_email",
    value: "invalid",
    build: () => {
      const third = verifier("c", "valid");
      return { third: third.verify, request: { operation: "verify_email", inputs: { email: "ada@acme.com" }, creditsFor: price(0), providers: [verifier("a", "unknown"), verifier("b", "invalid"), third] } };
    },
  },
  {
    operation: "find_phone",
    value: { mobile: "+15550100" },
    build: () => {
      const third = phone("c", { mobile: "+15550199" });
      return { third: third.fetchPhone, request: { operation: "find_phone", inputs: person, creditsFor: price(10), providers: [phone("a", null), phone("b", { mobile: "+15550100", hq: "+15550000" }), third] } };
    },
  },
  {
    operation: "company_data",
    value: { industry: "Software", headcount: 40, location: "Pune, IN" },
    build: () => {
      const third = company("c", { industry: "Other" });
      return { third: third.fetchCompany, request: { operation: "company_data", inputs: { companyDomain: "acme.com" }, creditsFor: price(1), providers: [company("a", null), company("b", { industry: "Software", employeeCount: 40, hqCity: "Pune", hqCountry: "IN", annualRevenue: 5 }), third] } };
    },
  },
  {
    operation: "linkedin_profile",
    value: { title: "CTO", currentCompany: "Acme" },
    build: () => {
      const third = profile("c", { title: "Other" });
      return { third: third.fetchProfile, request: { operation: "linkedin_profile", inputs: { linkedinUrl: "https://linkedin.com/in/ada" }, creditsFor: price(1), providers: [profile("a", null), profile("b", { title: "CTO", currentCompany: "Acme", seniority: " " }), third] } };
    },
  },
  {
    operation: "company_domain",
    value: "acme.com",
    build: () => {
      const third = domains("c", "other.com");
      return { third: third.findDomain, request: { operation: "company_domain", inputs: { companyName: "Acme" }, creditsFor: price(1), providers: [domains("a", null), domains("b", "https://www.Acme.com/about"), third] } };
    },
  },
];

describe("column waterfall (WB2-040)", () => {
  it("covers every column operation", () => {
    expect(cases.map((c) => c.operation).sort()).toEqual([...COLUMN_OPERATIONS].sort());
  });

  describe.each(cases)("$operation", ({ operation, value, build }) => {
    it("stops at the first provider whose value passes, in the order given", async () => {
      const { request, third } = build();
      const result = await runColumnWaterfall(request);
      expect(result).toMatchObject({ operation, status: "found", value, provider: "b", credentialSource: "platform", credits: request.creditsFor("platform") });
      expect(third).not.toHaveBeenCalled();
      expect(result.attempts.filter((a) => a.credentialSource).map((a) => a.provider)).toEqual(expect.arrayContaining(["a", "b"]));
      expect(result.attempts.map((a) => a.order)).toEqual(result.attempts.map((_, i) => i + 1));
    });

    it("charges nothing, and calls nobody over the maximum", async () => {
      const { request, third } = build();
      const dear = { ...request, creditsFor: () => 5, maxCredits: 4 } as ColumnRequest;
      const result = await runColumnWaterfall(dear);
      expect(result).toMatchObject({ status: "skipped", reason: "max_credits", credits: 0 });
      expect(result.attempts.map((a) => [a.provider, a.operation, a.status])).toEqual(["a", "b", "c"].map((p) => [p, "max-credits", "skipped"]));
      expect(third).not.toHaveBeenCalled();
    });

    it("says what is missing without calling anyone", async () => {
      const { request } = build();
      const result = await runColumnWaterfall({ ...request, inputs: {} } as ColumnRequest);
      expect(result).toMatchObject({ status: "needs_input", reason: "missing_inputs", credits: 0, attempts: [] });
      expect(result.missingInputs!.length).toBeGreaterThan(0);
    });

    it("is an error with no providers", async () => {
      const { request } = build();
      expect(await runColumnWaterfall({ ...request, providers: [] } as ColumnRequest)).toMatchObject({ status: "error", reason: "no_providers", credits: 0 });
    });
  });

  describe("maximum credits", () => {
    it("passes over a dearer source and uses the customer's own cheaper key", async () => {
      const managed = phone("managed", { mobile: "+1" });
      const mine = own(phone("mine", { mobile: "+2" }));
      const result = await runColumnWaterfall({ operation: "find_phone", inputs: person, creditsFor: price(10), maxCredits: 8, providers: [managed, mine] });
      expect(result).toMatchObject({ status: "found", provider: "mine", credentialSource: "workspace", credits: 8 });
      expect(managed.fetchPhone).not.toHaveBeenCalled();
    });

    it("allows a value that costs exactly the maximum, and a free one with a maximum of 0", async () => {
      expect(await runColumnWaterfall({ operation: "find_phone", inputs: person, creditsFor: () => 10, maxCredits: 10, providers: [phone("a", { direct: "+1" })] })).toMatchObject({ status: "found", credits: 10 });
      expect(await runColumnWaterfall({ operation: "verify_email", inputs: { email: "a@b.co" }, creditsFor: () => 0, maxCredits: 0, providers: [verifier("v", "valid")] })).toMatchObject({ status: "found", credits: 0 });
    });

    it("is a miss, not a limit, when an affordable provider was tried", async () => {
      const result = await runColumnWaterfall({ operation: "find_phone", inputs: person, creditsFor: price(10), maxCredits: 8, providers: [phone("managed", { mobile: "+1" }), own(phone("mine", null))] });
      expect(result).toMatchObject({ status: "not_found", reason: "no_match", credits: 0 });
    });

    it("refuses a price that is not a whole number of credits", async () => {
      await expect(runColumnWaterfall({ operation: "find_phone", inputs: person, creditsFor: () => 7.5, providers: [phone("a", null)] })).rejects.toThrow("whole number");
    });
  });

  describe("quality rules", () => {
    const run = (rule: { mustBeValid?: boolean; acceptCatchAll?: boolean } | undefined, verdict: EmailVerdict) =>
      runColumnWaterfall({ operation: "find_email", inputs: person, creditsFor: price(1), rule, providers: [finder("a", "ada@acme.com")], verifiers: [verifier("v", verdict)] });

    it("takes only a valid email by default, and catch-all when the column accepts it", async () => {
      expect(await run(undefined, "valid")).toMatchObject({ status: "found", verification: { status: "valid" } });
      for (const verdict of ["invalid", "risky", "catch_all"] as const) {
        expect(await run(undefined, verdict), verdict).toMatchObject({ status: "not_found", reason: "quality_rule", credits: 0 });
      }
      expect(await run({ acceptCatchAll: true }, "catch_all")).toMatchObject({ status: "found", credits: 1 });
      expect(await run({ acceptCatchAll: true }, "risky")).toMatchObject({ status: "not_found" });
    });

    it("moves to the next finder when an email fails, verifying each address once", async () => {
      const v = verifier("v", { "good@acme.com": "valid" });
      const result = await runColumnWaterfall({
        operation: "find_email", inputs: person, creditsFor: price(1),
        providers: [finder("a", "bad@acme.com"), finder("b", "BAD@acme.com"), finder("c", "good@acme.com")], verifiers: [v],
      });
      expect(result).toMatchObject({ status: "found", provider: "c", value: "good@acme.com" });
      expect(v.verify).toHaveBeenCalledTimes(2);
      expect(result.attempts.filter((a) => a.operation === "quality-gate").map((a) => a.provider)).toEqual(["a", "b"]);
    });

    it("asks the next verifier when one fails or cannot say", async () => {
      const result = await runColumnWaterfall({
        operation: "find_email", inputs: person, creditsFor: price(1), providers: [finder("a", "ada@acme.com")],
        verifiers: [broken("v1", "verify") as never, verifier("v2", "unknown"), verifier("v3", "valid")],
      });
      expect(result).toMatchObject({ status: "found", verification: { status: "valid" } });
    });

    it("is an error, not a find, when no verifier can check the address", async () => {
      const base = { operation: "find_email" as const, inputs: person, creditsFor: price(1), providers: [finder("a", "ada@acme.com")] };
      expect(await runColumnWaterfall({ ...base, verifiers: [broken("v", "verify") as never] })).toMatchObject({ status: "error", reason: "verification_unavailable", credits: 0 });
      const none = await runColumnWaterfall({ ...base, verifiers: [] });
      expect(none).toMatchObject({ status: "error", reason: "verification_unavailable", attempts: [] });
      expect(await runColumnWaterfall({ ...base, verifiers: [], rule: { mustBeValid: false } })).toMatchObject({ status: "found", value: "ada@acme.com" });
    });

    it("rejects text that is not an email, even without verification", async () => {
      expect(await runColumnWaterfall({ operation: "find_email", inputs: person, creditsFor: price(1), rule: { mustBeValid: false }, providers: [finder("a", "not an email")], verifiers: [] })).toMatchObject({ status: "not_found", reason: "quality_rule" });
    });

    it("keeps an unknown verdict when every verifier says unknown", async () => {
      expect(await runColumnWaterfall({ operation: "verify_email", inputs: { email: "a@b.co" }, creditsFor: price(1), providers: [verifier("v", "unknown")] })).toMatchObject({ status: "not_found", value: "unknown", credits: 0 });
    });

    it("takes only the chosen phone types, and never sample data", async () => {
      const result = await runColumnWaterfall({
        operation: "find_phone", inputs: person, creditsFor: price(10), rule: { phoneTypes: ["mobile"] },
        providers: [phone("desk", { direct: "+1" }), phone("sample", { mobile: "+2", sampleData: true }), phone("hq", { hq: "+3" }), phone("real", { mobile: "+4", direct: "+5" })],
      });
      expect(result).toMatchObject({ status: "found", provider: "real", value: { mobile: "+4" } });
    });

    it("needs at least one chosen field for company data and profiles", async () => {
      expect(await runColumnWaterfall({ operation: "company_data", inputs: { companyName: "Acme" }, creditsFor: price(1), rule: { fields: ["description"] }, providers: [company("a", { industry: "x" })] })).toMatchObject({ status: "not_found", reason: "quality_rule" });
      expect(await runColumnWaterfall({ operation: "linkedin_profile", inputs: { linkedinUrl: "u" }, creditsFor: price(1), rule: { fields: ["startDate"] }, providers: [profile("a", { title: "x" })] })).toMatchObject({ status: "not_found" });
    });

    it("rejects a company domain that is not one", async () => {
      for (const bad of ["acme", "linkedin-capture.local", "two words.com", ""]) {
        expect(await runColumnWaterfall({ operation: "company_domain", inputs: { companyName: "Acme" }, creditsFor: price(1), providers: [domains("a", bad)] }), bad).toMatchObject({ status: "not_found", credits: 0 });
      }
    });
  });

  describe("provider errors", () => {
    it("records the error and carries on to the next provider", async () => {
      const result = await runColumnWaterfall({ operation: "find_phone", inputs: person, creditsFor: price(10), providers: [broken("a", "fetchPhone") as never, phone("b", { mobile: "+1" })] });
      expect(result).toMatchObject({ status: "found", provider: "b" });
      expect(result.attempts[0]).toMatchObject({ provider: "a", status: "error", detail: "503 from provider", credentialSource: "platform" });
    });

    it("is an error when every provider failed, and a miss when any answered", async () => {
      const base = { operation: "find_phone" as const, inputs: person, creditsFor: price(10) };
      expect(await runColumnWaterfall({ ...base, providers: [broken("a", "fetchPhone") as never] })).toMatchObject({ status: "error", reason: "provider_error", credits: 0 });
      expect(await runColumnWaterfall({ ...base, providers: [broken("a", "fetchPhone") as never, phone("b", null)] })).toMatchObject({ status: "not_found", reason: "no_match", credits: 0 });
    });
  });

  it("gives adapters a no-website placeholder when only a LinkedIn URL or company name is known", async () => {
    const finds = finder("a", null);
    await runColumnWaterfall({ operation: "find_email", inputs: { linkedinUrl: "https://linkedin.com/in/ada" }, creditsFor: price(1), providers: [finds], verifiers: [verifier("v", "valid")] });
    expect(finds.findEmail).toHaveBeenCalledWith("", "linkedin-capture.local", { companyName: undefined, linkedinUrl: "https://linkedin.com/in/ada" });
  });

  it("runs a phone column whatever the lead score, while the old sequence keeps its gate", async () => {
    const phones = phone("a", { mobile: "+1" });
    expect(await runColumnWaterfall({ operation: "find_phone", inputs: person, creditsFor: price(10), providers: [phones] })).toMatchObject({ status: "found" });
    const registry: ProviderRegistry = { firmographics: [], emailFinders: [], emailVerifiers: [], phone: [phones] };
    phones.fetchPhone.mockClear();
    const old = await new EnrichmentEngine(registry).enrich({ prospectId: "p", ...person, fields: ["phone"], leadScore: 10 });
    expect(phones.fetchPhone).not.toHaveBeenCalled();
    expect(old.results[0]).toMatchObject({ field: "phone", validationStatus: "skipped" });
  });

  it("leaves the old fixed sequence as it was: company, email, verify, then phone", async () => {
    const registry: ProviderRegistry = {
      firmographics: [company("co", { industry: "Software" })],
      emailFinders: [finder("find", "ada@acme.com")],
      emailVerifiers: [verifier("check", "valid")],
      phone: [own(phone("ring", { mobile: "+1" }))],
    };
    const out = await new EnrichmentEngine(registry).enrich({ prospectId: "p", ...person, leadScore: 95, fields: ["company", "email", "validation", "phone"] });
    expect(out.attempts.map((a) => a.operation)).toEqual(["fetchCompany", "findEmail", "verify", "fetchPhone"]);
    expect(out.results.map((r) => r.field)).toEqual(["company", "email", "email_status", "phone"]);
    expect(out.creditsUsed).toBe(4); // three platform steps and one own-key step: ceil((4+4+4+3)/4)
  });
});
