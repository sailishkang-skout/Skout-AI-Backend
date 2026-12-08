import { describe, expect, it, vi } from "vitest";
import { EnrichmentService } from "./service.js";
import type { EnrichmentStore } from "./types.js";
import { MemoryStore } from "./memory-store.js";

vi.mock("./ai-client.js", async () => {
  const actual = await vi.importActual<typeof import("./ai-client.js")>("./ai-client.js");
  return {
    ...actual,
    scoreProspect: vi.fn().mockResolvedValue({
      prospectId: "prospect-1",
      icpScore: 92,
      icpBand: "strong",
      intentScore: 80,
      painPoints: [],
      painPointsRationale: null,
      outreachReadiness: "ready",
      reasoning: "test",
      source: "heuristic",
      dimensions: {},
    }),
  };
});

function makeStore(): EnrichmentStore {
  return {
    getCreditBalance: vi.fn().mockResolvedValue(100),
    addCredits: vi.fn(),
    deductCredits: vi.fn().mockResolvedValue(98),
    upsertActivation: vi.fn(),
    listActivations: vi.fn(),
    getActivation: vi.fn(),
    createList: vi.fn(),
    addListMembers: vi.fn(),
    listLists: vi.fn(),
    getListMemberIds: vi.fn(),
    renameList: vi.fn(),
    deleteList: vi.fn(),
    removeMembersFromList: vi.fn(),
    createJob: vi.fn(),
    updateJob: vi.fn(),
    getJob: vi.fn(),
    listJobs: vi.fn(),
    createBatch: vi.fn(),
    updateBatch: vi.fn(),
    getBatch: vi.fn(),
    setScore: vi.fn().mockResolvedValue({}),
    getScore: vi.fn(),
    getScoresForProspects: vi.fn(),
    getList: vi.fn(),
  } as unknown as EnrichmentStore;
}

describe("EnrichmentService.score afterScore hook", () => {
  it("passes both the score result and the workspaceId to afterScore", async () => {
    const afterScore = vi.fn().mockResolvedValue(undefined);
    const svc = new EnrichmentService(makeStore(), vi.fn(), undefined, undefined, undefined, undefined, afterScore);

    await svc.score("ws-1", { prospectId: "prospect-1", companyDomain: "acme.com" }, { industries: ["Software"] });

    expect(afterScore).toHaveBeenCalledTimes(1);
    const [resultArg, workspaceIdArg] = afterScore.mock.calls[0];
    expect(resultArg.prospectId).toBe("prospect-1");
    expect(workspaceIdArg).toBe("ws-1");
  });
});

describe("EnrichmentService.score inputs, credits and storage", () => {
  const ws = "ws-credits";
  const icp = { minEmployees: 50, maxEmployees: 500, industries: ["Software"] };

  async function mockedScoreProspect() {
    const mod = await import("./ai-client.js");
    return vi.mocked(mod.scoreProspect);
  }

  async function realScoring() {
    const actual = await vi.importActual<typeof import("./ai-client.js")>("./ai-client.js");
    const mocked = await mockedScoreProspect();
    mocked.mockImplementationOnce(actual.scoreProspect);
    return mocked;
  }

  it("score uses stored company size", async () => {
    await realScoring();
    const store = new MemoryStore();
    await store.upsertActivation(ws, "p-size", "c-1", {
      prospectId: "p-size",
      companyDomain: "acme.com",
      company: { companyDomain: "acme.com", employeeCount: 120, industry: "Software" },
    });
    const svc = new EnrichmentService(store, vi.fn());

    const result = await svc.score(ws, { prospectId: "p-size", companyDomain: "acme.com", title: "VP Sales" }, icp);

    expect(result.dimensions.company_size?.counted).toBe(true);
    expect(result.dimensions.company_size?.score).toBe(100);
    expect(result.dimensions.industry?.counted).toBe(true);
  });

  it("rules-only score is free", async () => {
    await realScoring();
    const store = makeStore();
    const svc = new EnrichmentService(store, vi.fn());

    const result = await svc.score(ws, { prospectId: "p-free", companyDomain: "acme.com", employeeCount: 100 }, icp);

    expect(result.creditsUsed).toBe(0);
    expect(store.deductCredits).not.toHaveBeenCalled();
  });

  it("zero balance still scores without allowing a live AI call", async () => {
    const mocked = await mockedScoreProspect();
    mocked.mockClear();
    const store = makeStore();
    vi.mocked(store.getCreditBalance).mockResolvedValue(0);
    const svc = new EnrichmentService(store, vi.fn());

    const result = await svc.score(ws, { prospectId: "p-zero", companyDomain: "acme.com" }, icp);

    expect(result.creditsUsed).toBe(0);
    expect(store.deductCredits).not.toHaveBeenCalled();
    expect(mocked.mock.calls[0]?.[5]).toMatchObject({ allowLiveCall: false });
  });

  it("live AI call is charged once", async () => {
    const mocked = await mockedScoreProspect();
    mocked.mockResolvedValueOnce({
      prospectId: "p-live",
      icpScore: 80,
      icpBand: "strong",
      coverage: 1,
      lowConfidence: false,
      intentScore: 0,
      painPoints: [],
      painPointsRationale: null,
      outreachReadiness: "warm",
      reasoning: "ai",
      source: "rules+llm",
      dimensions: {},
      liveAiCall: true,
    });
    const store = makeStore();
    const svc = new EnrichmentService(store, vi.fn());

    const result = await svc.score(ws, { prospectId: "p-live", companyDomain: "acme.com" }, icp, 3);

    expect(result.creditsUsed).toBe(3);
    expect(store.deductCredits).toHaveBeenCalledTimes(1);
    expect(store.deductCredits).toHaveBeenCalledWith(ws, 3, "ai_score", "p-live");
  });

  it("stores icpVersion, source, coverage", async () => {
    await realScoring();
    const store = new MemoryStore();
    const svc = new EnrichmentService(
      store,
      vi.fn(),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { loadIcpVersion: async () => 7 }
    );

    const result = await svc.score(ws, { prospectId: "p-store", companyDomain: "acme.com", employeeCount: 100 }, icp);

    expect(result.icpVersion).toBe(7);
    const stored = await store.getScore(ws, "p-store");
    expect(stored).toMatchObject({ icpVersion: 7, source: "rules", coverage: 0.5 });
    expect(stored?.dimensions?.company_size).toMatchObject({ counted: true, score: 100 });
  });

  it("phone gate re-score uses cached company and never charges", async () => {
    const mocked = await mockedScoreProspect();
    mocked.mockClear();
    const actual = await vi.importActual<typeof import("./ai-client.js")>("./ai-client.js");
    mocked.mockImplementation(actual.scoreProspect);
    try {
      const store = new MemoryStore();
      // Prior activation already holds the company (e.g. from an earlier company enrich).
      await store.upsertActivation(ws, "p-phone", "c-1", {
        prospectId: "p-phone",
        companyDomain: "acme.com",
        company: { companyDomain: "acme.com", employeeCount: 120, industry: "Software" },
      });
      const before = await store.getCreditBalance(ws);
      let gateScore: number | undefined;
      const engine = {
        enrich: vi.fn(async (req: { resolveLeadScoreForPhone?: (c?: unknown) => Promise<number> }) => {
          // Phone-only enrich: no company result, so the engine passes no company.
          gateScore = await req.resolveLeadScoreForPhone?.(undefined);
          return { results: [], creditsUsed: 0, attempts: [] };
        }),
      };
      const svc = new EnrichmentService(store, async () => engine as never);

      await svc.enrichProspect(ws, { prospectId: "p-phone", companyDomain: "acme.com", title: "VP Sales" }, {
        fields: ["phone"],
        icp,
      });

      expect(gateScore).toBe(100);
      const phoneGateCall = mocked.mock.calls.at(-1);
      expect(phoneGateCall?.[1]).toMatchObject({ employeeCount: 120, industry: "Software" });
      expect(phoneGateCall?.[5]).toMatchObject({ allowLiveCall: false });
      expect(await store.getCreditBalance(ws)).toBe(before);
    } finally {
      mocked.mockReset();
    }
  });
});
