// cSpell:ignore revenuebase
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeEmployeeRange, RevenueBaseFirmographics } from "./revenuebase.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("RevenueBase company lookup", () => {
  afterEach(() => vi.restoreAllMocks());

  it("looks the company up by domain on the documented enrich endpoint", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({
        matches: {
          "stripe.com": {
            DOMAIN_ORG: "stripe.com",
            COMPANY_NAME_ORG: "Stripe",
            EMPLOYEE_COUNT_RANGE_ORG: "5001 to 10000",
            INDUSTRY_LINKEDIN_ORG: "Financial Services",
            HEADQUARTERS_COUNTRY_NAME_ORG: "United States",
          },
        },
        matched: 1,
        total: 1,
      })
    );

    const company = await new RevenueBaseFirmographics("k", "https://rb.test").fetchCompany("https://www.Stripe.com/");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://rb.test/v2/contact/company/enrich");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["X-Key"]).toBe("k");
    expect(JSON.parse(String(init.body))).toEqual({ domains: ["stripe.com"], columns: ["*"] });
    expect(company).toEqual({
      companyName: "Stripe",
      industry: "Financial Services",
      employeeRange: "5001-10000",
      employeeCount: 7501,
      hqCountry: "United States",
    });
  });

  it("returns null when the domain has no match", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ matches: {}, matched: 0, total: 1 }));
    expect(await new RevenueBaseFirmographics("k", "https://rb.test").fetchCompany("nobody.example")).toBeNull();
  });

  it("finds the size and industry columns whatever their exact suffix", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ matches: { "acme.io": { COMPANY_NAME: "Acme", EMPLOYEE_COUNT_RANGE: "11 to 50", INDUSTRY_LINKEDIN: "Software Development" } } })
    );
    expect(await new RevenueBaseFirmographics("k", "https://rb.test").fetchCompany("acme.io")).toMatchObject({
      companyName: "Acme",
      employeeRange: "11-50",
      employeeCount: 31,
      industry: "Software Development",
    });
  });

  it("strips a legacy /v1 base URL suffix", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ matches: {} }));
    await new RevenueBaseFirmographics("k", "https://rb.test/v1").fetchCompany("acme.io");
    expect(fetchMock.mock.calls[0]![0]).toBe("https://rb.test/v2/contact/company/enrich");
  });

  it("reports a provider error instead of hiding it", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ error: "nope" }, 402));
    await expect(new RevenueBaseFirmographics("k", "https://rb.test").fetchCompany("acme.io")).rejects.toThrow(/402/);
  });
});

describe("normalizeEmployeeRange", () => {
  it("turns provider size ranges into one band format", () => {
    expect(normalizeEmployeeRange("51 to 200")).toBe("51-200");
    expect(normalizeEmployeeRange("51-200 employees")).toBe("51-200");
    expect(normalizeEmployeeRange("10001+")).toBe("10001+");
    expect(normalizeEmployeeRange("10,001+")).toBe("10001+");
    expect(normalizeEmployeeRange("10001 or more")).toBe("10001+");
    expect(normalizeEmployeeRange("lots")).toBeUndefined();
    expect(normalizeEmployeeRange(undefined)).toBeUndefined();
  });
});
