import { beforeEach, describe, expect, it, vi } from "vitest";

const icpMock = vi.hoisted(() => ({
  getWorkspaceIcp: vi.fn(),
}));
vi.mock("./icp.service.js", () => icpMock);

const osMock = vi.hoisted(() => ({ aggregateProspects: vi.fn(), countProspects: vi.fn() }));
vi.mock("@skout/opensearch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@skout/opensearch")>()),
  aggregateProspects: osMock.aggregateProspects,
  countProspects: osMock.countProspects,
}));

const smartListMock = vi.hoisted(() => ({ getProspectFacets: vi.fn(), createSmartList: vi.fn() }));
vi.mock("./smart-list.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./smart-list.service.js")>()),
  getProspectFacets: smartListMock.getProspectFacets,
  createSmartList: smartListMock.createSmartList,
}));

const { buildDataCoverageDisclosure, computeCountryConfidence, createTam, mergeGeoSegments } = await import("./tam.service.js");

const ENV = { DEMO_CORPUS_SIZE: 0, OPENSEARCH_URL: undefined } as never;
const OS_ENV = { DEMO_CORPUS_SIZE: 0, OPENSEARCH_URL: "http://os.test" } as never;

/** Values as stored on staging: seeded codes and captured names side by side. */
const STAGING_FACETS = {
  total: 1000,
  industry: [
    { value: "Software & SaaS", count: 540 },
    { value: "Computer Software", count: 127 },
    { value: "Retail", count: 50 },
  ],
  country: [
    { value: "US", count: 539 },
    { value: "GB", count: 40 },
    { value: "United Kingdom", count: 12 },
    { value: "DE", count: 30 },
  ],
  seniority: [{ value: "vp", count: 100 }],
};

/** Minimal chainable mock covering the select/insert calls createTam+computeCoverage make. */
function makeDb(activations: { id: string; prospectId: string; companyId: string; snapshot: unknown }[]) {
  const selectQueue: unknown[][] = [
    activations, // prospectActivations for coverage
    [], // enrichmentJobs
    [], // sequenceEnrollments
    [], // inboxThreads
    [], // deals join
  ];
  let i = 0;
  return {
    select: vi.fn(() => ({
      from: vi.fn(() => {
        const chain = {
          innerJoin: vi.fn(() => chain),
          where: vi.fn(() => Promise.resolve(selectQueue[i++] ?? [])),
        };
        return chain;
      }),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((values: unknown) => ({
        returning: vi.fn().mockResolvedValue([
          {
            id: "tam-1",
            workspaceId: "ws-1",
            createdBy: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...(values as object),
          },
        ]),
      })),
    })),
  } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  icpMock.getWorkspaceIcp.mockResolvedValue({ industries: ["SaaS"], countries: ["US"], minEmployees: 10 });
  smartListMock.getProspectFacets.mockResolvedValue(STAGING_FACETS);
  osMock.aggregateProspects.mockResolvedValue({ total: 0, segments: [] });
  osMock.countProspects.mockResolvedValue(0);
});

describe("createTam against the live index", () => {
  it("sends the values the index stores, not the ICP's own words (UK, Software, Founder)", async () => {
    icpMock.getWorkspaceIcp.mockResolvedValue({
      industries: ["Software", "SaaS"],
      countries: ["US", "UK", "DE"],
      seniorities: ["Founder", "vp"],
      minEmployees: 11,
      maxEmployees: 200,
    });
    await createTam(makeDb([]), OS_ENV, "ws-1", { name: "EU + NA" });

    const sent = osMock.aggregateProspects.mock.calls[0]![1];
    expect(sent.countries).toEqual(["US", "GB", "United Kingdom", "DE"]);
    expect(sent.industries).toEqual(["Software & SaaS", "Computer Software"]);
    expect(sent.seniorities).toEqual(["founder", "vp"]);
    expect(sent.minEmployees).toBe(11);
    expect(sent.maxEmployees).toBe(200);
  });

  it("resolves a custom filter the same way", async () => {
    await createTam(makeDb([]), OS_ENV, "ws-1", { name: "UK", filterConfig: { countries: ["UK"] } });
    expect(osMock.aggregateProspects.mock.calls[0]![1].countries).toEqual(["GB", "United Kingdom"]);
  });

  it("shows one geography row per country, adding up its stored spellings", async () => {
    osMock.aggregateProspects.mockResolvedValue({
      total: 52,
      segments: [
        { dimension: "geo", value: "GB", count: 40 },
        { dimension: "geo", value: "United Kingdom", count: 12 },
        { dimension: "industry", value: "Software & SaaS", count: 52 },
      ],
    });
    const tam = await createTam(makeDb([]), OS_ENV, "ws-1", { name: "UK", filterConfig: { countries: ["UK"] } });
    expect(tam.segmentBreakdown.filter((s) => s.dimension === "geo")).toEqual([
      { dimension: "geo", value: "United Kingdom", count: 52 },
    ]);
    expect(tam.countryConfidence).toEqual([
      { country: "United Kingdom", count: 52, confidence: 0.52, confidenceLabel: "medium" },
    ]);
  });

  it("counts captured prospects in the coverage funnel whatever spelling they were saved with", async () => {
    icpMock.getWorkspaceIcp.mockResolvedValue({ industries: ["Software"], countries: ["UK"] });
    const db = makeDb([
      { id: "a1", prospectId: "p1", companyId: "c1", snapshot: { industry: "Computer Software", country: "United Kingdom" } },
      { id: "a2", prospectId: "p2", companyId: "c2", snapshot: { industry: "software & saas", country: "GB" } },
      { id: "a3", prospectId: "p3", companyId: "c3", snapshot: { industry: "Computer Software", country: "Germany" } },
      { id: "a4", prospectId: "p4", companyId: "c4", snapshot: { industry: "Retail", country: "GB" } },
    ]);
    const tam = await createTam(db, OS_ENV, "ws-1", { name: "UK software" });
    expect(tam.coverage.activated).toBe(2);
  });
});

describe("createTam size filter", () => {
  it("shows records with no stored size as a separate 'Size unknown' segment, outside the total", async () => {
    icpMock.getWorkspaceIcp.mockResolvedValue({ industries: ["Retail"], countries: ["US"], minEmployees: 11, maxEmployees: 200 });
    osMock.aggregateProspects.mockResolvedValue({ total: 3, segments: [{ dimension: "size", value: "51-200", count: 3 }] });
    osMock.countProspects.mockResolvedValue(140);

    const tam = await createTam(makeDb([]), OS_ENV, "ws-1", { name: "Retail US" });

    const unknownQuery = osMock.countProspects.mock.calls[0]![1];
    expect(unknownQuery).toMatchObject({ sizeUnknown: true, countries: ["US"] });
    expect(unknownQuery.minEmployees).toBeUndefined();
    expect(unknownQuery.maxEmployees).toBeUndefined();
    expect(tam.totalCount).toBe(3);
    expect(tam.segmentBreakdown.filter((s) => s.dimension === "size")).toEqual([
      { dimension: "size", value: "51-200", count: 3 },
      { dimension: "size", value: "Size unknown", count: 140 },
    ]);
  });

  it("does not look for unsized records when the TAM has no size filter", async () => {
    icpMock.getWorkspaceIcp.mockResolvedValue({ industries: ["Retail"] });
    await createTam(makeDb([]), OS_ENV, "ws-1", { name: "Retail" });
    expect(osMock.countProspects).not.toHaveBeenCalled();
  });
});

describe("createTam seniority", () => {
  it("counts founders and CEOs as C-Level", async () => {
    icpMock.getWorkspaceIcp.mockResolvedValue({ seniorities: ["c_level", "vp"] });
    await createTam(makeDb([]), OS_ENV, "ws-1", { name: "Execs" });
    expect(osMock.aggregateProspects.mock.calls[0]![1].seniorities).toEqual(["c_level", "ceo", "founder", "co_founder", "vp"]);
  });
});

describe("mergeGeoSegments", () => {
  it("leaves values it can't place as they are and keeps other dimensions", () => {
    expect(
      mergeGeoSegments([
        { dimension: "geo", value: "IN", count: 5 },
        { dimension: "geo", value: "India", count: 3 },
        { dimension: "geo", value: "unknown", count: 2 },
        { dimension: "size", value: "11-50", count: 10 },
      ])
    ).toEqual([
      { dimension: "size", value: "11-50", count: 10 },
      { dimension: "geo", value: "India", count: 8 },
      { dimension: "geo", value: "unknown", count: 2 },
    ]);
  });
});

describe("createTam", () => {
  it("computes total/segments from the demo corpus and coverage from matching activations", async () => {
    const db = makeDb([
      { id: "a1", prospectId: "p1", companyId: "c1", snapshot: { industry: "SaaS", country: "US", employeeCount: 50 } },
      { id: "a2", prospectId: "p2", companyId: "c2", snapshot: { industry: "Retail", country: "US", employeeCount: 50 } },
    ]);

    const tam = await createTam(db, ENV, "ws-1", { name: "My TAM" }, "user-1");

    expect(tam.name).toBe("My TAM");
    // Only the SaaS/US/50-employee activation matches the ICP-derived filter (industries=[SaaS]).
    expect(tam.coverage.activated).toBe(1);
    expect(tam.coverage.enriched).toBe(0);
  });

  it("rejects an empty name", async () => {
    const db = makeDb([]);
    await expect(createTam(db, ENV, "ws-1", { name: "  " })).rejects.toThrow();
  });

  it("stamps dataSource=demo_corpus and attaches a matching data-coverage disclosure when no OpenSearch index is configured", async () => {
    const db = makeDb([]);
    const tam = await createTam(db, ENV, "ws-1", { name: "My TAM" });
    expect(tam.dataCoverageDisclosure.source).toBe("demo_corpus");
    expect(tam.dataCoverageDisclosure.note).toContain("synthetic demo corpus");
  });
});

describe("computeCountryConfidence", () => {
  it("labels a large country bucket high-confidence", () => {
    const [result] = computeCountryConfidence([{ dimension: "geo", value: "United States", count: 150 }]);
    expect(result).toMatchObject({ country: "United States", count: 150, confidence: 1, confidenceLabel: "high" });
  });

  it("labels a mid-size country bucket medium-confidence", () => {
    const [result] = computeCountryConfidence([{ dimension: "geo", value: "Germany", count: 40 }]);
    expect(result?.confidenceLabel).toBe("medium");
    expect(result?.confidence).toBe(0.4);
  });

  it("labels a small country bucket low-confidence", () => {
    const [result] = computeCountryConfidence([{ dimension: "geo", value: "Iceland", count: 3 }]);
    expect(result?.confidenceLabel).toBe("low");
    expect(result?.confidence).toBe(0.03);
  });

  it("ignores non-geo dimensions", () => {
    const result = computeCountryConfidence([
      { dimension: "industry", value: "SaaS", count: 500 },
      { dimension: "size", value: "51-200", count: 500 },
    ]);
    expect(result).toEqual([]);
  });
});

describe("buildDataCoverageDisclosure", () => {
  it("discloses a live OpenSearch source with the licensing-coverage caveat", () => {
    const result = buildDataCoverageDisclosure("opensearch");
    expect(result.source).toBe("opensearch");
    expect(result.note).toContain("licensing");
  });

  it("discloses the demo-corpus fallback plainly", () => {
    const result = buildDataCoverageDisclosure("demo_corpus");
    expect(result.note).toContain("not real market data");
  });

  it("discloses unknown source for a TAM computed before source tracking existed", () => {
    const result = buildDataCoverageDisclosure(null);
    expect(result.source).toBeNull();
    expect(result.note).toContain("unknown");
  });
});
