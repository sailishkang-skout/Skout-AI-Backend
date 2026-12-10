import { afterEach, describe, expect, it, vi } from "vitest";
import { aggregateProspects, buildSearchQuery, employeeSizeClause, getProspectById, setCompanyFirmographics, unsizedCompanyDomains } from "./index.js";

describe("buildSearchQuery", () => {
  it("returns match_all when no filters", () => {
    const q = buildSearchQuery({}, 1, 10);
    expect(q.size).toBe(10);
    expect(q.from).toBe(0);
    expect(q.query.bool.must).toEqual([{ match_all: {} }]);
  });

  it("adds term filters and multi_match for query text", () => {
    const q = buildSearchQuery(
      { query: "acme", industry: "Software", country: "US", minEmployees: 50 },
      2,
      25
    );
    expect(q.from).toBe(25);
    expect(q.query.bool.must).toHaveLength(1);
    expect(q.query.bool.filter).toEqual(
      expect.arrayContaining([
        { term: { industry: "Software" } },
        { term: { country: "US" } },
        employeeSizeClause(50, undefined),
      ])
    );
  });
});

describe("OpenSearch 429 handling", () => {
  afterEach(() => vi.restoreAllMocks());

  const cfg = { url: "https://os.example", index: "prospects" };
  const tooMany = () =>
    new Response(JSON.stringify({ code: 429, message: "Concurrent request limit" }), { status: 429 });

  it("retries a 429 and returns the document once the cluster accepts the request", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => tooMany())
      .mockImplementationOnce(async () => tooMany())
      .mockImplementation(async () => new Response(JSON.stringify({ _source: { prospectId: "p1" } }), { status: 200 }));
    const doc = await getProspectById(cfg, "p1");
    expect(doc).toEqual({ prospectId: "p1" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("gives up after repeated 429s", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => tooMany());
    expect(await getProspectById(cfg, "p1")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});

describe("aggregateProspects size breakdown", () => {
  afterEach(() => vi.restoreAllMocks());

  it("bands records by their employee count, and by their stored band only when there is no count", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          hits: { total: { value: 9 } },
          aggregations: {
            industry: { buckets: [{ key: "Retail", doc_count: 9 }] },
            geo: { buckets: [{ key: "US", doc_count: 9 }] },
            size_count: {
              buckets: [
                { key: "1-10", doc_count: 0 },
                { key: "11-50", doc_count: 3 },
                { key: "51-200", doc_count: 2 },
              ],
            },
            size_band: { doc_count: 4, bands: { buckets: [{ key: "51-200", doc_count: 3 }, { key: "unknown", doc_count: 1 }] } },
          },
        }),
        { status: 200 }
      )
    );
    const result = await aggregateProspects({ url: "https://os.example", index: "prospects" }, { minEmployees: 11 });

    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
    expect(body.aggs.size_count.range.field).toBe("employeeCount");
    expect(body.aggs.size_band.filter).toEqual({ bool: { must_not: [{ exists: { field: "employeeCount" } }] } });
    expect(result.segments.filter((s) => s.dimension === "size")).toEqual([
      { dimension: "size", value: "11-50", count: 3 },
      { dimension: "size", value: "51-200", count: 5 },
      { dimension: "size", value: "unknown", count: 1 },
    ]);
  });
});

describe("company size backfill helpers", () => {
  afterEach(() => vi.restoreAllMocks());
  const cfg = { url: "https://os.example", index: "prospects" };
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it("lists company domains whose records have no size, most records first", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      ok({ aggregations: { domains: { buckets: [{ key: "acme.com", doc_count: 7 }, { key: "beta.io", doc_count: 2 }] } } })
    );
    expect(await unsizedCompanyDomains(cfg, 50)).toEqual([
      { domain: "acme.com", records: 7 },
      { domain: "beta.io", records: 2 },
    ]);
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
    expect(body.size).toBe(0);
    expect(body.query.bool.must_not).toEqual([{ exists: { field: "employeeCount" } }, { exists: { field: "employeeBucket" } }]);
    expect(body.aggs.domains.terms).toMatchObject({ field: "companyDomain", size: 50 });
  });

  it("sets the size on every unsized record at a domain, and the industry only where it is missing", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(ok({ hits: { hits: [{ _id: "p1", _source: {} }, { _id: "p2", _source: { industry: "FinTech" } }] } }))
      .mockResolvedValueOnce(ok({ items: [{ update: {} }, { update: {} }] }));

    expect(await setCompanyFirmographics(cfg, "acme.com", { employeeCount: 120, industry: "Retail" })).toEqual({ updated: 2, failed: 0 });

    const search = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
    expect(search.query.bool.filter).toEqual([{ term: { companyDomain: "acme.com" } }]);
    expect(search.query.bool.must_not).toEqual([{ exists: { field: "employeeCount" } }, { exists: { field: "employeeBucket" } }]);
    const lines = String(fetchMock.mock.calls[1]![1]!.body).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ update: { _index: "prospects", _id: "p1" } });
    expect(lines[1].doc).toMatchObject({ employeeCount: 120, employeeBucket: "51-200", industry: "Retail" });
    expect(lines[3].doc).toMatchObject({ employeeCount: 120 });
    expect(lines[3].doc).not.toHaveProperty("industry");
  });

  it("stores a provider's size band as a band, without inventing a count", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(ok({ hits: { hits: [{ _id: "p1", _source: {} }] } }))
      .mockResolvedValueOnce(ok({ items: [{ update: {} }] }));
    await setCompanyFirmographics(cfg, "acme.com", { employeeBucket: "51-200" });
    const doc = JSON.parse(String(fetchMock.mock.calls[1]![1]!.body).trim().split("\n")[1]!).doc;
    expect(doc.employeeBucket).toBe("51-200");
    expect(doc).not.toHaveProperty("employeeCount");
  });

  it("writes nothing when it has neither a count nor a band", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    expect(await setCompanyFirmographics(cfg, "acme.com", { industry: "Retail" })).toEqual({ updated: 0, failed: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing when no record at the domain is unsized", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(ok({ hits: { hits: [] } }));
    expect(await setCompanyFirmographics(cfg, "acme.com", { employeeCount: 5 })).toEqual({ updated: 0, failed: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
