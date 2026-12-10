import { beforeEach, describe, expect, it, vi } from "vitest";

const os = vi.hoisted(() => ({ unsizedCompanyDomains: vi.fn(), setCompanyFirmographics: vi.fn() }));
vi.mock("@skout/opensearch", async (orig) => ({
  ...(await orig<typeof import("@skout/opensearch")>()),
  unsizedCompanyDomains: os.unsizedCompanyDomains,
  setCompanyFirmographics: os.setCompanyFirmographics,
}));

import type { FirmographicsProvider } from "@skout/pal";
import { backfillCompanySizes, sizeNewCompanies } from "./company-size-backfill.service.js";

const cfg = { url: "https://os.test" } as never;
const provider = (name: string, answers: Record<string, unknown>): FirmographicsProvider & { fetchCompany: ReturnType<typeof vi.fn> } => ({
  name,
  fetchCompany: vi.fn(async (domain: string) => {
    const a = answers[domain];
    if (a instanceof Error) throw a;
    return (a as never) ?? null;
  }),
});

beforeEach(() => {
  vi.clearAllMocks();
  os.unsizedCompanyDomains.mockResolvedValue([
    { domain: "acme.com", records: 7 },
    { domain: "linkedin-capture.local", records: 300 },
    { domain: "initech.example", records: 2 },
    { domain: "beta.io", records: 3 },
    { domain: "gamma.co", records: 1 },
  ]);
  os.setCompanyFirmographics.mockImplementation(async (_c: unknown, domain: string) => ({ updated: domain === "acme.com" ? 7 : 3, failed: 0 }));
});

describe("backfillCompanySizes", () => {
  it("falls back to the next provider when the first knows the company but has no size, and stops at the first size", async () => {
    os.unsizedCompanyDomains.mockResolvedValue([{ domain: "acme.com", records: 7 }]);
    const a = provider("revenuebase", { "acme.com": { companyName: "Acme" } });
    const b = provider("datagma", { "acme.com": { employeeCount: 120 } });
    const c = provider("wiza", { "acme.com": { employeeRange: "51-200" } });
    const out = await backfillCompanySizes(cfg, [a, b, c], { limit: 10 });
    expect(c.fetchCompany).not.toHaveBeenCalled();
    expect(out).toMatchObject({ enriched: 1, byProvider: { datagma: 1 } });
  });

  it("dry run lists the real domains it would look up and calls no provider", async () => {
    const p = provider("explorium", {});
    const out = await backfillCompanySizes(cfg, [p], { limit: 10, dryRun: true });
    expect(out).toMatchObject({ dryRun: true, domains: 3, records: 11 });
    expect(p.fetchCompany).not.toHaveBeenCalled();
    expect(os.setCompanyFirmographics).not.toHaveBeenCalled();
  });

  it("tries providers in order, stops at the first with a size, and writes it to the index", async () => {
    const first = provider("revenuebase", { "acme.com": { employeeCount: 120, industry: "Retail" }, "beta.io": new Error("rate limited") });
    const second = provider("explorium", { "beta.io": { employeeCount: 40 }, "gamma.co": { industry: "Software" } });
    const out = await backfillCompanySizes(cfg, [first, second], { limit: 10 });

    expect(second.fetchCompany).not.toHaveBeenCalledWith("acme.com", undefined);
    expect(os.setCompanyFirmographics).toHaveBeenCalledWith(cfg, "acme.com", { employeeCount: 120, employeeBucket: undefined, industry: "Retail" });
    expect(os.setCompanyFirmographics).toHaveBeenCalledWith(cfg, "beta.io", { employeeCount: 40, employeeBucket: undefined, industry: undefined });
    expect(out).toMatchObject({
      dryRun: false,
      domains: 3,
      enriched: 2,
      notFound: ["gamma.co"],
      recordsUpdated: 10,
      byProvider: { revenuebase: 1, explorium: 1 },
      providerCalls: 5,
      providerErrors: 1,
    });
  });

  it("stores a provider's size range as a band, not as a count", async () => {
    const p = provider("revenuebase", { "acme.com": { employeeRange: "51-200", employeeCount: 126, industry: "Retail" } });
    await backfillCompanySizes(cfg, [p], { limit: 1 });
    expect(os.setCompanyFirmographics).toHaveBeenCalledWith(cfg, "acme.com", { employeeCount: undefined, employeeBucket: "51-200", industry: "Retail" });
  });

  it("stops calling a provider that fails on every one of its first calls", async () => {
    os.unsizedCompanyDomains.mockResolvedValue(Array.from({ length: 20 }, (_, i) => ({ domain: `d${i}.com`, records: 1 })));
    const broken = provider("explorium", Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`d${i}.com`, new Error("HTTP 401 Unauthorized")])));
    const working = provider("revenuebase", {});
    const out = await backfillCompanySizes(cfg, [broken, working], { limit: 20 });
    expect(broken.fetchCompany).toHaveBeenCalledTimes(5);
    expect(working.fetchCompany).toHaveBeenCalledTimes(20);
    expect(out.providersStopped).toEqual({ explorium: "HTTP 401 Unauthorized" });
  });

  it("ends the run early when every provider has been stopped", async () => {
    os.unsizedCompanyDomains.mockResolvedValue(Array.from({ length: 20 }, (_, i) => ({ domain: `d${i}.com`, records: 1 })));
    const broken = provider("revenuebase", Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`d${i}.com`, new Error("HTTP 404 Not Found")])));
    const out = await backfillCompanySizes(cfg, [broken], { limit: 20 });
    expect(broken.fetchCompany).toHaveBeenCalledTimes(5);
    expect(out.notFound).toHaveLength(5);
  });

  it("never spends more than the limit", async () => {
    const p = provider("explorium", {});
    await backfillCompanySizes(cfg, [p], { limit: 2 });
    expect(p.fetchCompany).toHaveBeenCalledTimes(2);
  });

  it("refuses to run with only stub providers, which invent answers", async () => {
    await expect(backfillCompanySizes(cfg, [provider("stub-firmographics", {})], { limit: 5 })).rejects.toThrow(/no company-data provider/i);
  });
});

describe("sizeNewCompanies (vendor results, right after they are indexed)", () => {
  const doc = (companyDomain: string, size: { employeeCount?: number; employeeBucket?: string } = {}) =>
    ({ prospectId: companyDomain, companyDomain, ...size }) as never;
  const claimAll = vi.fn(async () => true);

  beforeEach(() => claimAll.mockClear());

  it("looks up each unsized real company once and writes its size onto the index", async () => {
    const p = provider("revenuebase", { "acme.com": { employeeRange: "51-200", industry: "Software" } });
    const out = await sizeNewCompanies(cfg, [p], [doc("Acme.com"), doc("acme.com"), doc("linkedin-capture.local"), doc("initech.example")], claimAll);
    expect(p.fetchCompany).toHaveBeenCalledTimes(1);
    expect(p.fetchCompany).toHaveBeenCalledWith("acme.com");
    expect(os.setCompanyFirmographics).toHaveBeenCalledWith(cfg, "acme.com", { employeeCount: undefined, employeeBucket: "51-200", industry: "Software" });
    expect(out).toEqual({ looked: 1, sized: 1 });
  });

  it("skips companies that already arrived with a size", async () => {
    const p = provider("revenuebase", {});
    await sizeNewCompanies(cfg, [p], [doc("acme.com", { employeeCount: 40 }), doc("beta.io", { employeeBucket: "11-50" })], claimAll);
    expect(p.fetchCompany).not.toHaveBeenCalled();
    expect(claimAll).not.toHaveBeenCalled();
  });

  it("skips a domain someone already tried (claim lost), so a miss is not paid for on every search", async () => {
    const p = provider("revenuebase", { "acme.com": { employeeRange: "51-200" } });
    const claim = vi.fn(async (d: string) => d !== "acme.com");
    await sizeNewCompanies(cfg, [p], [doc("acme.com"), doc("beta.io")], claim);
    expect(p.fetchCompany).toHaveBeenCalledTimes(1);
    expect(p.fetchCompany).toHaveBeenCalledWith("beta.io");
  });

  it("falls through providers, never trusts a stub, and survives provider errors", async () => {
    const stub = provider("stub-firmographics", { "acme.com": { employeeCount: 999 } });
    const a = provider("revenuebase", { "acme.com": new Error("HTTP 500") });
    const b = provider("explorium", { "acme.com": { employeeCount: 120 } });
    const out = await sizeNewCompanies(cfg, [stub, a, b], [doc("acme.com")], claimAll);
    expect(stub.fetchCompany).not.toHaveBeenCalled();
    expect(os.setCompanyFirmographics).toHaveBeenCalledWith(cfg, "acme.com", { employeeCount: 120, employeeBucket: undefined, industry: undefined });
    expect(out).toEqual({ looked: 1, sized: 1 });
  });

  it("falls back to the next provider when the first knows the company but has no size", async () => {
    const a = provider("revenuebase", { "acme.com": { companyName: "Acme" } });
    const b = provider("datagma", { "acme.com": { employeeRange: "11-50" } });
    const c = provider("wiza", { "acme.com": { employeeRange: "51-200" } });
    const out = await sizeNewCompanies(cfg, [a, b, c], [doc("acme.com")], claimAll);
    expect(c.fetchCompany).not.toHaveBeenCalled();
    expect(os.setCompanyFirmographics).toHaveBeenCalledWith(cfg, "acme.com", { employeeCount: undefined, employeeBucket: "11-50", industry: undefined });
    expect(out).toEqual({ looked: 1, sized: 1 });
  });

  it("caps how many companies one search can look up", async () => {
    const p = provider("revenuebase", {});
    const docs = Array.from({ length: 40 }, (_, i) => doc(`co${i}.com`));
    await sizeNewCompanies(cfg, [p], docs, claimAll, { max: 5 });
    expect(p.fetchCompany).toHaveBeenCalledTimes(5);
  });

  it("does nothing without a live provider", async () => {
    const out = await sizeNewCompanies(cfg, [provider("stub-x", {})], [doc("acme.com")], claimAll);
    expect(out).toEqual({ looked: 0, sized: 0 });
    expect(claimAll).not.toHaveBeenCalled();
  });
});
