import { describe, expect, it, vi } from "vitest";

const bulkUpsert = vi.fn(async (_cfg: unknown, docs: unknown[]) => ({ ingested: docs.length, failed: 0 }));
vi.mock("@skout/opensearch", async (orig) => ({
  ...(await orig<typeof import("@skout/opensearch")>()),
  ensureCaptureFieldMappings: async () => undefined,
  bulkUpsertProspects: (cfg: unknown, docs: unknown[]) => bulkUpsert(cfg, docs),
}));

import { buildSearchQuery } from "@skout/opensearch";
import {
  capturedPersonDocument,
  indexCapturedPeople,
  indexCapturesForSearch,
  isExampleData,
  isLinkedinCapture,
} from "./capture-search-index.js";

describe("capturedPersonDocument", () => {
  it("maps a captured profile into a shared search document", () => {
    const doc = capturedPersonDocument(
      "p-1",
      "c-1",
      {
        fullName: "Sahil Sawal",
        headline: "Software Engineer at Uber",
        companyName: "Uber",
        companyDomain: "uber.com",
        currentCompanies: [{ name: "Uber", title: "Software Engineer" }],
        previousCompanies: [{ name: "Lyft" }, { name: "Google" }],
        educations: [{ school: "IIT Delhi" }],
        skills: [{ name: "TypeScript", endorsements: 4 }],
        locationName: "Bengaluru, Karnataka, India",
        linkedinUrl: "https://www.linkedin.com/in/sahil/",
        email: "s@example.com",
      },
      new Date("2026-11-12T00:00:00Z")
    );
    expect(doc).toMatchObject({
      dataSource: "linkedin_capture",
      title: "Software Engineer",
      companyName: "Uber",
      previousCompany: "Lyft, Google",
      schools: ["IIT Delhi"],
      skills: ["TypeScript"],
      city: "Bengaluru",
      country: "India",
      email: "s@example.com",
    });
    expect(doc).not.toHaveProperty("workspaceId");
  });

  it("recognises captured snapshots only", () => {
    expect(isLinkedinCapture({ captureSource: "linkedin-public-profile" })).toBe(true);
    expect(isLinkedinCapture({ linkedinPublicId: "sahil" })).toBe(true);
    expect(isLinkedinCapture({ fullName: "Imported" })).toBe(false);
  });
});

describe("search", () => {
  it("finds captures from every workspace and searches skills and schools", () => {
    const q = JSON.stringify(buildSearchQuery({ query: "typescript", dataSource: ["vendor", "linkedin_capture"] }));
    expect(q).not.toContain("workspaceId");
    expect(q).toContain('"terms":{"dataSource":["vendor","linkedin_capture"]}');
    expect(q).toContain('"skills"');
    expect(q).toContain('"schools"');
  });
});

describe("company size and industry on captured people", () => {
  it("uses the person's own industry, and the company's size and industry when given", () => {
    const own = capturedPersonDocument("p-1", "c-1", { fullName: "A", industry: "Computer Software" });
    expect(own.industry).toBe("Computer Software");
    expect(own).not.toHaveProperty("employeeCount");

    const withCompany = capturedPersonDocument("p-2", "c-2", { fullName: "B" }, new Date(), { industry: "Retail", employeeCount: 120 });
    expect(withCompany).toMatchObject({ industry: "Retail", employeeCount: 120 });

    const personWins = capturedPersonDocument("p-3", "c-3", { fullName: "C", industry: "FinTech" }, new Date(), { industry: "Banking", employeeCount: null });
    expect(personWins.industry).toBe("FinTech");
    expect(personWins).not.toHaveProperty("employeeCount");
  });

  it("looks up each person's company in their workspace by domain and indexes its size", async () => {
    bulkUpsert.mockClear();
    const people = [
      { prospectId: "p1", companyId: "c1", workspaceId: "w1", snapshot: { fullName: "Ann", captureSource: "linkedin-public-profile", companyDomain: "acme.io" }, updatedAt: new Date() },
      { prospectId: "p2", companyId: "c2", workspaceId: "w2", snapshot: { fullName: "Ben", captureSource: "linkedin-public-profile", companyDomain: "acme.io" }, updatedAt: new Date() },
    ];
    const companyRows = [
      { workspaceId: "w1", domain: "acme.io", employeeCount: 45, industry: "Software & SaaS" },
      { workspaceId: "w2", domain: "acme.io", employeeCount: null, industry: null },
    ];
    let peopleServed = false;
    const peopleChain: Record<string, unknown> = {
      from: () => peopleChain,
      where: () => peopleChain,
      orderBy: () => peopleChain,
      limit: () => peopleChain,
      offset: async () => (peopleServed ? [] : ((peopleServed = true), people)),
    };
    const companyChain = { from: () => companyChain, where: async () => companyRows };
    const db = { select: (cols: Record<string, unknown>) => ("employeeCount" in cols ? companyChain : peopleChain) } as never;

    await indexCapturedPeople(db, { url: "https://os.test" } as never, null);
    const docs = bulkUpsert.mock.calls[0]![1] as Record<string, unknown>[];
    expect(docs.find((d) => d.prospectId === "p1")).toMatchObject({ employeeCount: 45, industry: "Software & SaaS" });
    expect(docs.find((d) => d.prospectId === "p2")).not.toHaveProperty("employeeCount");
  });
});

describe("indexCapturedPeople (global backfill)", () => {
  const row = (n: number, workspace: string) => ({
    prospectId: `p${n}`,
    companyId: null,
    snapshot: { fullName: `Person ${n}`, captureSource: "linkedin-public-profile", workspaceMarker: workspace },
    updatedAt: new Date("2026-11-12T00:00:00Z"),
  });

  it("with no workspace pages through every workspace's captures and indexes them all", async () => {
    const pages = [Array.from({ length: 500 }, (_, i) => row(i, i % 2 ? "w1" : "w2")), [row(900, "w3")]];
    const offsets: number[] = [];
    const chain = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      offset: async (n: number) => {
        offsets.push(n);
        return pages.shift() ?? [];
      },
    };
    const db = { select: () => chain } as never;
    const res = await indexCapturedPeople(db, { url: "https://os.test" } as never, null);
    expect(res).toEqual({ indexed: 501, failed: 0 });
    expect(offsets).toEqual([0, 500]);
  });
});

describe("indexCapturesForSearch (after a capture is saved)", () => {
  const capture = (n: number) => ({
    prospectId: `p${n}`,
    companyId: "c-slice",
    snapshot: { fullName: `Slice Person ${n}`, linkedinPublicId: `slice-person-${n}`, captureSource: "company-people-page", companyName: "Slice" },
    updatedAt: new Date("2026-12-02T00:00:00Z"),
  });
  const dbReturning = (rows: unknown[]) => {
    const chain = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      offset: async () => rows,
    };
    return { select: () => chain } as never;
  };

  it("indexes the people a company or Sales Navigator capture saved", async () => {
    bulkUpsert.mockClear();
    await indexCapturesForSearch(dbReturning([capture(1), capture(2)]), { OPENSEARCH_URL: "https://os.test" } as never, "w1", ["p1", "p2"], () => {
      throw new Error("should not fail");
    });
    expect(bulkUpsert).toHaveBeenCalledTimes(1);
    const docs = bulkUpsert.mock.calls[0]![1] as Array<Record<string, unknown>>;
    expect(docs.map((doc) => doc.prospectId)).toEqual(["p1", "p2"]);
    expect(docs[0]).toMatchObject({ dataSource: "linkedin_capture", companyName: "Slice" });
  });

  it("does nothing without a search index or without people", async () => {
    bulkUpsert.mockClear();
    const db = { select: vi.fn() } as never;
    await indexCapturesForSearch(db, {} as never, "w1", ["p1"], () => undefined);
    await indexCapturesForSearch(db, { OPENSEARCH_URL: "https://os.test" } as never, "w1", [], () => undefined);
    expect(bulkUpsert).not.toHaveBeenCalled();
  });

  it("reports an indexing failure instead of failing the capture", async () => {
    bulkUpsert.mockRejectedValueOnce(new Error("opensearch down"));
    const errors: unknown[] = [];
    await indexCapturesForSearch(dbReturning([capture(1)]), { OPENSEARCH_URL: "https://os.test" } as never, "w1", ["p1"], (error) => errors.push(error));
    expect(errors).toHaveLength(1);
  });
});

describe("test data never reaches the shared index", () => {
  it("the test environment has no real search index configured", () => {
    expect(process.env.OPENSEARCH_URL).toBeUndefined();
    expect(process.env.OPENSEARCH_PASSWORD).toBeUndefined();
  });

  it("recognises reserved example domains in the company website or email", () => {
    expect(isExampleData({ companyDomain: "initech-1626d2.example" })).toBe(true);
    expect(isExampleData({ companyDomain: "https://www.initech-309599.example/about" })).toBe(true);
    expect(isExampleData({ companyDomain: "example.com" })).toBe(true);
    expect(isExampleData({ companyDomain: "", email: "priya@sandbox.example" })).toBe(true);
    expect(isExampleData({ companyDomain: "acme.test" })).toBe(true);
    expect(isExampleData({ companyDomain: "uber.com", email: "s@uber.com" })).toBe(false);
    expect(isExampleData({ companyDomain: "myexample.com" })).toBe(false);
    expect(isExampleData({ companyDomain: "" })).toBe(false);
  });

  it("skips example-domain captures when indexing", async () => {
    bulkUpsert.mockClear();
    const rows = [
      { prospectId: "real", companyId: null, snapshot: { fullName: "Real Person", captureSource: "linkedin-public-profile", companyDomain: "uber.com" }, updatedAt: new Date() },
      { prospectId: "fake", companyId: null, snapshot: { fullName: "Tess 1626d2", captureSource: "linkedin-public-profile", companyDomain: "initech-1626d2.example" }, updatedAt: new Date() },
    ];
    const chain = { from: () => chain, where: () => chain, orderBy: () => chain, limit: () => chain, offset: async () => rows };
    const res = await indexCapturedPeople({ select: () => chain } as never, { url: "https://os.test" } as never, "w1");
    expect(res).toEqual({ indexed: 1, failed: 0 });
    const sent = bulkUpsert.mock.calls[0]![1] as { prospectId: string }[];
    expect(sent.map((d) => d.prospectId)).toEqual(["real"]);
  });
});

describe("captured location", () => {
  it("keeps the state of a 'city, state, country' location", () => {
    const doc = capturedPersonDocument("p-s", "c-s", { fullName: "S", locationName: "Bengaluru, Karnataka, India" });
    expect(doc).toMatchObject({ city: "Bengaluru", state: "Karnataka", country: "India" });
    expect(capturedPersonDocument("p-t", "c-t", { fullName: "T", locationName: "Pune, India" }).state).toBeUndefined();
  });
});
