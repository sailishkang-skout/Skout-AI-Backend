// cSpell:ignore wiza opensearch contactout
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const osSearch = vi.fn();
const bulkCreate = vi.fn();
vi.mock("@skout/opensearch", async (orig) => ({
  ...(await orig<typeof import("@skout/opensearch")>()),
  searchProspects: (...a: unknown[]) => osSearch(...a),
  bulkCreateProspects: (...a: unknown[]) => bulkCreate(...a),
}));

const sizeNewCompanies = vi.hoisted(() => vi.fn(async () => ({ looked: 0, sized: 0 })));
vi.mock("./enrichment/company-size-backfill.service.js", () => ({ sizeNewCompanies }));
// The real enrichment module graph is large; only its provider config is needed here.
vi.mock("./enrichment/index.js", () => ({ palConfigFromEnv: () => ({}) }));

import { SearchService, resetVendorPageMemoForTests, vendorPageKey } from "./search.service.js";
import { vendorProspectId } from "./vendor-search.service.js";

const env = {
  OPENSEARCH_URL: "https://os.test",
  WIZA_API_KEY: "w",
  WIZA_BASE_URL: "https://wiza.test",
  DEMO_CORPUS_SIZE: 10,
} as never;

const doc = (n: number) => ({ prospectId: `p${n}`, companyId: "c", fullName: `Person ${n}`, companyDomain: "acme.com", updatedAt: "2026-01-01T00:00:00Z" });
const wizaResponse = () =>
  new Response(JSON.stringify({ data: { total: 90, profiles: [{ full_name: "Ada L", linkedin_url: "https://linkedin.com/in/ada" }] } }), { status: 200 });

beforeEach(() => {
  resetVendorPageMemoForTests();
  osSearch.mockReset();
  bulkCreate.mockReset();
  sizeNewCompanies.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe("SearchService vendor-backed search", () => {
  it("serves a full page from our own index without calling any vendor", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    osSearch.mockResolvedValue({ hits: [doc(1), doc(2)], total: 60 });
    const res = await new SearchService(env, {} as never).searchProspects({ page: 2, pageSize: 2, filters: { jobTitle: "CTO" } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(osSearch.mock.calls[0]![1]).toMatchObject({ dataSource: ["vendor", "linkedin_capture"], stableOrder: true });
    expect(res).toMatchObject({ total: 60, source: "opensearch" });
  });

  it("tags people that came from a LinkedIn capture as extension-sourced", async () => {
    vi.stubGlobal("fetch", vi.fn());
    osSearch.mockResolvedValue({
      hits: [{ ...doc(1), dataSource: "linkedin_capture" }, { ...doc(2), dataSource: "vendor" }],
      total: 2,
    });
    const res = await new SearchService(env, {} as never).searchProspects({ page: 1, pageSize: 2, filters: { jobTitle: "CTO" } });
    expect(res.results.map((r) => (r as { origin?: string }).origin)).toEqual(["extension", undefined]);
  });

  it("tops up from vendors when the index is thin, saves create-only, and re-reads the index", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => wizaResponse()));
    osSearch.mockResolvedValueOnce({ hits: [], total: 0 }).mockResolvedValueOnce({ hits: [doc(9)], total: 1 });
    bulkCreate.mockResolvedValue({ created: 1, existing: 0, failed: 0 });
    const res = await new SearchService(env, {} as never).searchProspects({ page: 1, pageSize: 25, filters: { jobTitle: "CTO" } });
    expect(bulkCreate).toHaveBeenCalledTimes(1);
    expect(bulkCreate.mock.calls[0]![1][0]).toMatchObject({ fullName: "Ada L", dataSource: "vendor" });
    expect(res.results[0]!.prospectId).toBe("p9");
    expect(res).toMatchObject({ source: "vendor", total: 30 }); // vendor-reported total (Wiza 90, capped to the 30 it can serve), not just what is stored
  });

  it("sizes the new people's companies in the background once they are saved", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => wizaResponse()));
    osSearch.mockResolvedValueOnce({ hits: [], total: 0 }).mockResolvedValueOnce({ hits: [doc(9)], total: 1 });
    bulkCreate.mockResolvedValue({ created: 1, existing: 0, failed: 0 });
    await new SearchService(env, {} as never).searchProspects({ page: 1, pageSize: 25, filters: { jobTitle: "Sizing CTO" } });
    // Other tests' background lookups may land here too: find this search's call by its people.
    const thisCall = () =>
      (sizeNewCompanies.mock.calls as unknown as [unknown, unknown[], { fullName: string }[], unknown][]).find(
        (c) => c[2][0]?.fullName === "Ada L"
      );
    await vi.waitFor(() => expect(thisCall()).toBeDefined(), { timeout: 15_000 });
    const [cfg, providers, docs, claim] = thisCall()!;
    expect(cfg).toMatchObject({ url: "https://os.test" });
    expect(Array.isArray(providers)).toBe(true);
    expect(docs[0]).toMatchObject({ fullName: "Ada L" });
    expect(typeof claim).toBe("function");
  });

  it("does not size anything when saving to the index failed", async () => {
    const unsaved = new Response(
      JSON.stringify({ data: { total: 1, profiles: [{ full_name: "Unsaved Person", linkedin_url: "https://linkedin.com/in/unsaved" }] } }),
      { status: 200 }
    );
    vi.stubGlobal("fetch", vi.fn(async () => unsaved));
    osSearch.mockResolvedValue({ hits: [], total: 0 });
    bulkCreate.mockRejectedValue(new Error("index down"));
    await new SearchService(env, {} as never).searchProspects({ page: 1, pageSize: 25, filters: { jobTitle: "Sizing fail" } });
    await new Promise((r) => setTimeout(r, 500));
    const calls = sizeNewCompanies.mock.calls as unknown as [unknown, unknown, { fullName: string }[]][];
    expect(calls.some((c) => c[2].some((d) => d.fullName === "Unsaved Person"))).toBe(false);
  });

  it("returns 502 when every vendor fails and nothing is stored", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("forbidden", { status: 403 })));
    osSearch.mockResolvedValue({ hits: [], total: 0 });
    await expect(
      new SearchService(env, {} as never).searchProspects({ page: 1, pageSize: 25, filters: { jobTitle: "CTO" } })
    ).rejects.toMatchObject({ statusCode: 502 });
  });

  it("pulls a deeper list once, on the first page past what is stored, then serves later pages from the index", async () => {
    const deepEnv = { ...(env as object), WIZA_DEEP_SEARCH_MAX: 100 } as never;
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(url);
      if (url.endsWith("/create_prospect_list")) return new Response(JSON.stringify({ data: { id: 9 } }), { status: 200 });
      if (url.endsWith("/api/lists/9")) return new Response(JSON.stringify({ data: { status: "finished" } }), { status: 200 });
      return new Response(JSON.stringify({ data: [{ full_name: "Deep Person", linkedin_profile_url: "https://linkedin.com/in/deep" }] }), { status: 200 });
    }));
    osSearch.mockResolvedValueOnce({ hits: [], total: 30 }).mockResolvedValueOnce({ hits: [doc(31)], total: 31 });
    bulkCreate.mockResolvedValue({ created: 1, existing: 0, failed: 0 });
    const svc = new SearchService(deepEnv, {} as never);
    const filters = { jobTitle: "Deep-once-only" };
    const res = await svc.searchProspects({ page: 2, pageSize: 25, filters });
    expect(urls.some((u) => u.endsWith("/create_prospect_list"))).toBe(true);
    expect(res.results[0]!.prospectId).toBe("p31");

    // Same search, next page: the claim is already taken, so no second paid list is created.
    urls.length = 0;
    osSearch.mockResolvedValue({ hits: [], total: 31 });
    await svc.searchProspects({ page: 3, pageSize: 25, filters });
    expect(urls.some((u) => u.endsWith("/create_prospect_list"))).toBe(false);
  });

  it("never exposes provider names in the error when all vendors fail", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("forbidden", { status: 403 })));
    osSearch.mockResolvedValue({ hits: [], total: 0 });
    await expect(
      new SearchService(env, {} as never).searchProspects({ page: 1, pageSize: 25, filters: { jobTitle: "CTO" } })
    ).rejects.toMatchObject({ statusCode: 502, message: expect.not.stringMatching(/wiza|contactout/i) });
  });

  describe("vendor-page memo", () => {
    const body = (page = 1) => ({ page, pageSize: 10, filters: { jobTitle: "Memo CTO" } });

    it("second identical thin search does not call vendors", async () => {
      const fetchMock = vi.fn(async () => wizaResponse());
      vi.stubGlobal("fetch", fetchMock);
      osSearch.mockResolvedValue({ hits: [doc(1)], total: 1 });
      bulkCreate.mockResolvedValue({ created: 1, existing: 0, failed: 0 });
      const svc = new SearchService(env, {} as never);
      await svc.searchProspects(body());
      const calls = fetchMock.mock.calls.length;
      expect(calls).toBeGreaterThan(0);
      const res = await svc.searchProspects(body());
      expect(fetchMock.mock.calls.length).toBe(calls);
      expect(res).toMatchObject({ source: "opensearch", sourceCounts: { index: 1, vendor: 0 } });
    });

    it("the memo key differs per page and per page size, and ignores filter key order", () => {
      expect(vendorPageKey({ a: 1, b: 2 }, 1, 10)).toBe(vendorPageKey({ b: 2, a: 1 }, 1, 10));
      expect(vendorPageKey({ a: 1 }, 1, 10)).not.toBe(vendorPageKey({ a: 1 }, 2, 10));
      expect(vendorPageKey({ a: 1 }, 1, 10)).not.toBe(vendorPageKey({ a: 1 }, 1, 20));
    });

    it("different page (here page size, since Wiza only serves page 1) calls vendors", async () => {
      const fetchMock = vi.fn(async () => wizaResponse());
      vi.stubGlobal("fetch", fetchMock);
      osSearch.mockResolvedValue({ hits: [], total: 0 });
      bulkCreate.mockResolvedValue({ created: 1, existing: 0, failed: 0 });
      const svc = new SearchService(env, {} as never);
      await svc.searchProspects(body(1));
      const calls = fetchMock.mock.calls.length;
      await svc.searchProspects({ ...body(1), pageSize: 20 });
      expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
    });

    it("a failed save is not memoized", async () => {
      const fetchMock = vi.fn(async () => wizaResponse());
      vi.stubGlobal("fetch", fetchMock);
      osSearch.mockResolvedValue({ hits: [], total: 0 });
      bulkCreate.mockRejectedValue(new Error("save down"));
      const svc = new SearchService(env, {} as never);
      await svc.searchProspects(body());
      const calls = fetchMock.mock.calls.length;
      await svc.searchProspects(body());
      expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
    });

    it("does not use the memo without an index", async () => {
      const fetchMock = vi.fn(async () => wizaResponse());
      vi.stubGlobal("fetch", fetchMock);
      const noIndex = { ...(env as object), OPENSEARCH_URL: undefined } as never;
      const svc = new SearchService(noIndex, {} as never);
      await svc.searchProspects(body());
      const calls = fetchMock.mock.calls.length;
      expect(calls).toBeGreaterThan(0);
      await svc.searchProspects(body());
      expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
    });

    it("an index error on a memo hit still calls vendors", async () => {
      const fetchMock = vi.fn(async () => wizaResponse());
      vi.stubGlobal("fetch", fetchMock);
      osSearch.mockResolvedValue({ hits: [doc(1)], total: 1 });
      bulkCreate.mockResolvedValue({ created: 1, existing: 0, failed: 0 });
      const svc = new SearchService(env, {} as never);
      await svc.searchProspects(body());
      const calls = fetchMock.mock.calls.length;
      osSearch.mockRejectedValue(new Error("index down"));
      await svc.searchProspects(body());
      expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
    });

    it("a failed deep fetch on page 2 is not memoized", async () => {
      const deepEnv = { ...(env as object), WIZA_DEEP_SEARCH_MAX: 100 } as never;
      const urls: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        urls.push(url);
        if (url.endsWith("/create_prospect_list")) return new Response("boom", { status: 500 });
        return wizaResponse();
      }));
      osSearch.mockResolvedValue({ hits: [], total: 30 });
      const svc = new SearchService(deepEnv, {} as never);
      const b = { page: 2, pageSize: 25, filters: { jobTitle: "Deep-fail-memo" } };
      await svc.searchProspects(b);
      urls.length = 0;
      await svc.searchProspects(b);
      expect(urls.some((u) => u.endsWith("/create_prospect_list"))).toBe(true);
    });

    it("failed vendor call is not memoized", async () => {
      const fetchMock = vi.fn(async () => new Response("forbidden", { status: 403 }));
      vi.stubGlobal("fetch", fetchMock);
      osSearch.mockResolvedValue({ hits: [doc(1)], total: 1 });
      const svc = new SearchService(env, {} as never);
      await svc.searchProspects(body());
      const calls = fetchMock.mock.calls.length;
      await svc.searchProspects(body());
      expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
    });
  });

  describe("tags each result with where it came from (PAPI-050)", () => {
    const adaId = vendorProspectId({ vendor: "wiza", fullName: "Ada L", linkedinUrl: "https://linkedin.com/in/ada" });

    it("index-only page: every result is index, no vendor call", async () => {
      vi.stubGlobal("fetch", vi.fn());
      osSearch.mockResolvedValue({ hits: [doc(1), doc(2)], total: 40 });
      const res = await new SearchService(env, {} as never).searchProspects({ page: 1, pageSize: 2, filters: { jobTitle: "CTO" } });
      expect(res.results.map((r) => r.resultSource)).toEqual(["index", "index"]);
      expect(res.sourceCounts).toEqual({ index: 2, vendor: 0 });
      expect(res.source).toBe("opensearch");
    });

    it("fully vendor page: everything on the page was bought in this request", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => wizaResponse()));
      osSearch.mockResolvedValueOnce({ hits: [], total: 0 }).mockResolvedValueOnce({ hits: [{ ...doc(0), prospectId: adaId, fullName: "Ada L" }], total: 1 });
      bulkCreate.mockResolvedValue({ created: 1, existing: 0, failed: 0 });
      const res = await new SearchService(env, {} as never).searchProspects({ page: 1, pageSize: 25, filters: { jobTitle: "CTO" } });
      expect(res.results.map((r) => [r.prospectId, r.resultSource])).toEqual([[adaId, "vendor"]]);
      expect(res.sourceCounts).toEqual({ index: 0, vendor: 1 });
    });

    it("mixed page: stored people are index, people the vendor returned now are vendor", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => wizaResponse()));
      osSearch
        .mockResolvedValueOnce({ hits: [doc(1)], total: 1 })
        .mockResolvedValueOnce({ hits: [doc(1), { ...doc(0), prospectId: adaId, fullName: "Ada L" }], total: 2 });
      bulkCreate.mockResolvedValue({ created: 1, existing: 0, failed: 0 });
      const res = await new SearchService(env, {} as never).searchProspects({ page: 1, pageSize: 25, filters: { jobTitle: "CTO" } });
      expect(res.results.map((r) => [r.prospectId, r.resultSource])).toEqual([
        ["p1", "index"],
        [adaId, "vendor"],
      ]);
      expect(res.sourceCounts).toEqual({ index: 1, vendor: 1 });
      // The app's page-level answer is what it always was.
      expect(res.source).toBe("vendor");
    });

    it("serves vendor results directly, still tagged, when they can't be saved to the index", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => wizaResponse()));
      osSearch.mockResolvedValue({ hits: [], total: 0 });
      bulkCreate.mockRejectedValue(new Error("index down"));
      const res = await new SearchService(env, {} as never).searchProspects({ page: 1, pageSize: 25, filters: { jobTitle: "CTO" } });
      expect(res.results.map((r) => r.resultSource)).toEqual(["vendor"]);
    });
  });
});
