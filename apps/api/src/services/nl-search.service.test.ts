import { describe, expect, it, vi } from "vitest";
import { FEW_SHOT, cleanTitle, mergeTranslatedFilters, normalizeFilters, translateNaturalLanguageQuery } from "./nl-search.service.js";

describe("translateNaturalLanguageQuery (heuristic path, no API key)", () => {
  it("returns empty filters for an empty query", async () => {
    const result = await translateNaturalLanguageQuery("   ");
    expect(result).toEqual({ filters: {}, method: "heuristic", unverified: false, queryConsumed: false });
  });

  it("extracts seniority, department, employee count, country, and industry", async () => {
    const result = await translateNaturalLanguageQuery(
      "VP of Engineering at SaaS companies in Germany with 50+ employees"
    );
    expect(result.method).toBe("heuristic");
    expect(result.filters.seniority).toBe("vp");
    expect(result.filters.department).toBe("Engineering");
    expect(result.filters.minEmployees).toBe(50);
    expect(result.filters.country).toBe("Germany");
    expect(result.filters.industry).toBe("SaaS");
  });

  it("extracts currentlyHiring from hiring-related phrasing", async () => {
    const result = await translateNaturalLanguageQuery("Companies that are hiring right now");
    expect(result.filters.currentlyHiring).toBe(true);
  });

  it("extracts company signals from recent-funding phrasing", async () => {
    const result = await translateNaturalLanguageQuery("Startups that just raised funding recently");
    expect(result.filters.companySignals).toContain("recent_funding");
  });

  it("extracts contact signals from recently-promoted phrasing", async () => {
    const result = await translateNaturalLanguageQuery("People who were recently promoted");
    expect(result.filters.contactSignals).toContain("recently_promoted");
  });

  it("extracts an employee range when both bounds are given", async () => {
    const result = await translateNaturalLanguageQuery("Companies with 50 to 200 employees");
    expect(result.filters.minEmployees).toBe(50);
    expect(result.filters.maxEmployees).toBe(200);
  });

  it("leaves fields unset when nothing in the query matches", async () => {
    const result = await translateNaturalLanguageQuery("asdkjfh qwerty zzz");
    expect(result.filters).toEqual({});
  });
});

describe("translateNaturalLanguageQuery (LLM path)", () => {
  it("falls back to the heuristic when the LLM call throws", async () => {
    vi.doMock("openai", () => ({
      default: class {
        chat = { completions: { create: vi.fn().mockRejectedValue(new Error("network down")) } };
      },
    }));
    vi.resetModules();
    const { translateNaturalLanguageQuery: translateWithMock } = await import("./nl-search.service.js");

    const result = await translateWithMock("VP of Sales in Germany", { openrouterApiKey: "test-key" });
    expect(result.method).toBe("heuristic");
    expect(result.filters.seniority).toBe("vp");

    vi.doUnmock("openai");
    vi.resetModules();
  });

  it("uses the LLM's sanitized response when the call succeeds", async () => {
    vi.doMock("openai", () => ({
      default: class {
        chat = {
          completions: {
            create: vi.fn().mockResolvedValue({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      seniority: "director",
                      department: "Sales",
                      country: "France",
                      minEmployees: 100,
                      currentlyHiring: true,
                      companyStage: "not_a_real_stage",
                    }),
                  },
                },
              ],
            }),
          },
        };
      },
    }));
    vi.resetModules();
    const { translateNaturalLanguageQuery: translateWithMock } = await import("./nl-search.service.js");

    const result = await translateWithMock("Directors of sales in France", { openrouterApiKey: "test-key" });
    expect(result.method).toBe("llm");
    expect(result.unverified).toBe(true);
    expect(result.filters.seniority).toBe("director");
    expect(result.filters.department).toBe("Sales");
    expect(result.filters.country).toBe("France");
    expect(result.filters.minEmployees).toBe(100);
    expect(result.filters.currentlyHiring).toBe(true);
    // Not a real enum value — must be dropped, never passed through unsanitized.
    expect(result.filters.companyStage).toBeUndefined();

    vi.doUnmock("openai");
    vi.resetModules();
  });
});

describe("mergeTranslatedFilters", () => {
  it("fills in fields the caller didn't already set", () => {
    const merged = mergeTranslatedFilters({ industry: "Fintech" }, { seniority: "vp", country: "Germany" });
    expect(merged).toEqual({ industry: "Fintech", seniority: "vp", country: "Germany" });
  });

  it("never overrides a filter the caller already set explicitly", () => {
    const merged = mergeTranslatedFilters({ country: "United States" }, { country: "Germany" });
    expect(merged.country).toBe("United States");
  });
});

describe("company, title and seniority understanding (heuristic path)", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["VP's at Slice", { seniority: "vp", companyName: "Slice" }],
    ["VPs at Slice in India", { seniority: "vp", companyName: "Slice", country: "India" }],
    ["CTO at Stripe", { jobTitle: "CTO", seniority: "c_level", companyName: "Stripe" }],
    ["CTOs @Razorpay", { jobTitle: "CTO", companyName: "Razorpay" }],
    ["directors working at Zepto, hiring", { seniority: "director", companyName: "Zepto", currentlyHiring: true }],
    ["people at notion.so", { companyDomain: "notion.so" }],
    ["ex-Google product managers", { previousCompany: "Google", seniority: "manager", department: "Product" }],
    ["sales leaders who used to work at Salesforce", { previousCompany: "Salesforce", department: "Sales" }],
  ];
  for (const [query, expected] of cases) {
    it(`"${query}"`, async () => {
      const { filters } = await translateNaturalLanguageQuery(query);
      expect(filters).toMatchObject(expected);
      expect(filters.jobTitle ?? "").not.toMatch(/'s|’s/);
    });
  }

  it("never treats an industry or a country after \"at\" as a company", async () => {
    const a = await translateNaturalLanguageQuery("VP of Engineering at SaaS companies in Germany");
    expect(a.filters.companyName).toBeUndefined();
    const b = await translateNaturalLanguageQuery("marketers at fintech startups");
    expect(b.filters.companyName).toBeUndefined();
    const c = await translateNaturalLanguageQuery("founders at India");
    expect(c.filters.companyName).toBeUndefined();
  });

  it("keeps the raw text in the search on the heuristic path", async () => {
    expect((await translateNaturalLanguageQuery("VP at Slice")).queryConsumed).toBe(false);
  });
});

describe("normalizeFilters (applied to the model's answer too)", () => {
  it("turns a bare level given as a job title into seniority", () => {
    expect(normalizeFilters({ jobTitle: "VP's" })).toEqual({ seniority: "vp" });
    expect(normalizeFilters({ jobTitle: "Directors" })).toEqual({ seniority: "director" });
    expect(normalizeFilters({ jobTitle: "VP", seniority: "director" })).toEqual({ seniority: "director" });
  });

  it("cleans plurals and possessives but keeps real titles", () => {
    expect(cleanTitle("CTOs")).toBe("CTO");
    expect(cleanTitle("Heads of Sales")).toBe("Head of Sales");
    expect(normalizeFilters({ jobTitle: "VP Sales" })).toEqual({ jobTitle: "VP Sales" });
  });

  it("drops generic company phrases and moves websites to the domain", () => {
    expect(normalizeFilters({ companyName: "SaaS companies" })).toEqual({});
    expect(normalizeFilters({ companyName: "https://www.Stripe.com/about" })).toEqual({ companyDomain: "stripe.com" });
    expect(normalizeFilters({ companyName: "Slice's" })).toEqual({ companyName: "Slice" });
  });

  it("never sets the same company as current and previous", () => {
    expect(normalizeFilters({ companyName: "Meta", previousCompany: "meta" })).toEqual({ companyName: "Meta" });
  });
});

describe("LLM path: company and consumption", () => {
  it("passes company, person and previous company through, normalised, and marks the query consumed", async () => {
    const create = vi.fn().mockResolvedValue({
      choices: [{ message: { content: JSON.stringify({ jobTitle: "VP's", companyName: "Slice", previousCompany: "Paytm", keyword: "credit cards" }) } }],
    });
    vi.doMock("openai", () => ({ default: class { chat = { completions: { create } }; } }));
    vi.resetModules();
    const { translateNaturalLanguageQuery: translateWithMock } = await import("./nl-search.service.js");

    const result = await translateWithMock("VP's at Slice who used to be at Paytm, credit cards", { openrouterApiKey: "k" });
    expect(result).toMatchObject({
      method: "llm",
      queryConsumed: true,
      filters: { seniority: "vp", companyName: "Slice", previousCompany: "Paytm", keyword: "credit cards" },
    });
    expect(result.filters.jobTitle).toBeUndefined();

    // Deterministic, and the worked examples are sent ahead of the user's query.
    const args = create.mock.calls[0]![0] as { temperature: number; messages: { role: string; content: string }[] };
    expect(args.temperature).toBe(0);
    expect(args.messages).toHaveLength(2 + FEW_SHOT.length * 2);
    expect(args.messages.at(-1)).toEqual({ role: "user", content: "VP's at Slice who used to be at Paytm, credit cards" });

    vi.doUnmock("openai");
    vi.resetModules();
  });

  it("does not mark the query consumed when the model found nothing", async () => {
    vi.doMock("openai", () => ({
      default: class {
        chat = { completions: { create: vi.fn().mockResolvedValue({ choices: [{ message: { content: "{}" } }] }) } };
      },
    }));
    vi.resetModules();
    const { translateNaturalLanguageQuery: translateWithMock } = await import("./nl-search.service.js");
    expect((await translateWithMock("asdf qwerty", { openrouterApiKey: "k" })).queryConsumed).toBe(false);
    vi.doUnmock("openai");
    vi.resetModules();
  });
});
