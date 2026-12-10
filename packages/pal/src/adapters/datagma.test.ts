import { afterEach, describe, expect, it, vi } from "vitest";
import { DatagmaEmailFinder, DatagmaFirmographics } from "./datagma.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
afterEach(() => vi.restoreAllMocks());

describe("Datagma company lookup", () => {
  it("asks v2/full for the bare domain with premium company data and reads a size band", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({
        company: {
          basic: { name: "Algolia", industry: "Software", country: "United States", size: 700 },
          premium: { companySize: "501-1000 employees", industries: "Software Development, SaaS" },
        },
      })
    );
    const out = await new DatagmaFirmographics("key", "https://dg.test/api/ingress").fetchCompany("https://www.Algolia.com/");
    const url = new URL(fetchMock.mock.calls[0]![0] as string);
    expect(url.pathname).toBe("/api/ingress/v2/full");
    expect(Object.fromEntries(url.searchParams)).toEqual({ apiId: "key", data: "algolia.com", companyPremium: "true" });
    expect(out).toEqual({ companyName: "Algolia", industry: "Software", employeeRange: "501-1000", employeeCount: 751, hqCountry: "United States" });
  });

  it("uses a plain headcount when no band is given", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ company: { basic: { name: "Tiny", size: 12 } } }));
    expect(await new DatagmaFirmographics("k").fetchCompany("tiny.io")).toEqual({ companyName: "Tiny", employeeCount: 12 });
  });

  it("returns null when Datagma knows nothing, and makes no call for capture placeholders", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ company: {} }));
    expect(await new DatagmaFirmographics("k").fetchCompany("nobody.io")).toBeNull();
    expect(await new DatagmaFirmographics("k").fetchCompany("linkedin-capture.local")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws on a billing/auth error body so the next provider is tried", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ code: 7, message: "Not enough credits" }));
    await expect(new DatagmaFirmographics("k").fetchCompany("acme.com")).rejects.toThrow("Not enough credits");
  });
});

describe("Datagma email finder", () => {
  it("calls v8/findEmail with full name and domain, and trusts an SMTP-verified address", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ email: "Ada.Lovelace@Acme.com", status: "Valid", smtpCheck: true, cachAll: false, mxfound: true })
    );
    expect(await new DatagmaEmailFinder("key", "https://dg.test/api/ingress").findEmail("Ada Lovelace", "acme.com")).toEqual({
      email: "ada.lovelace@acme.com",
      confidence: 0.9,
    });
    const url = new URL(fetchMock.mock.calls[0]![0] as string);
    expect(url.pathname).toBe("/api/ingress/v8/findEmail");
    expect(Object.fromEntries(url.searchParams)).toEqual({ apiId: "key", fullName: "Ada Lovelace", company: "acme.com" });
  });

  it("returns a catch-all 'most probable' guess with low confidence", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ email: "ada@acme.com", status: "Most Probable", smtpCheck: false, cachAll: true }));
    expect(await new DatagmaEmailFinder("k").findEmail("Ada Lovelace", "acme.com")).toEqual({ email: "ada@acme.com", confidence: 0.5 });
  });

  it("uses the company name for LinkedIn-only prospects and returns null when nothing is found", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ email: "", status: "" }));
    expect(await new DatagmaEmailFinder("k").findEmail("Ada Lovelace", "linkedin-capture.local", { companyName: "Acme Inc" })).toBeNull();
    expect(new URL(fetchMock.mock.calls[0]![0] as string).searchParams.get("company")).toBe("Acme Inc");
    expect(await new DatagmaEmailFinder("k").findEmail("Ada Lovelace", "linkedin-capture.local")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
