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
    canSpend: vi.fn().mockResolvedValue(true),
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
    vi.mocked(store.canSpend).mockResolvedValue(false);
    const svc = new EnrichmentService(store, vi.fn());

    const result = await svc.score(ws, { prospectId: "p-zero", companyDomain: "acme.com" }, icp);

    expect(result.creditsUsed).toBe(0);
    expect(store.deductCredits).not.toHaveBeenCalled();
    expect(mocked.mock.calls[0]?.[5]).toMatchObject({ allowLiveCall: false });
  });

  it("credits that can't be spent (held or suspended) mean no live AI call and no charge", async () => {
    const mocked = await mockedScoreProspect();
    mocked.mockClear();
    const store = makeStore();
    // Positive wallet balance, but canSpend says the charge would be refused.
    vi.mocked(store.canSpend).mockResolvedValue(false);
    const svc = new EnrichmentService(store, vi.fn());

    const result = await svc.score(ws, { prospectId: "p-held", companyDomain: "acme.com" }, icp, 2);

    expect(store.canSpend).toHaveBeenCalledWith(ws, 2);
    expect(mocked.mock.calls[0]?.[5]).toMatchObject({ allowLiveCall: false, workspaceId: ws });
    expect(result.creditsUsed).toBe(0);
    expect(store.deductCredits).not.toHaveBeenCalled();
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

  describe("a prospect is charged for AI at most once per ICP version", () => {
    const paidRow = (icpVersion: number, source = "rules+llm") => ({
      workspaceId: ws,
      prospectId: "p-once",
      score: 64,
      priority: "warm",
      reasoning: "ai reasoning",
      painPoints: ["hiring"],
      painPointsRationale: "paid rationale",
      scoredAt: new Date().toISOString(),
      icpVersion,
      source,
      dimensions: { title: { score: 90, matched: true, explanation: "ai", counted: true }, signals: { score: 30, matched: true, explanation: "1 signal(s): hiring" } },
      coverage: 0.8,
      lowConfidence: false,
    });
    const rulesResult = {
      prospectId: "p-once",
      icpScore: 50,
      icpBand: "medium",
      coverage: 0.8,
      lowConfidence: false,
      intentScore: 30,
      painPoints: [],
      painPointsRationale: null,
      outreachReadiness: "nurture",
      reasoning: "rules",
      source: "rules" as const,
      dimensions: {},
      liveAiCall: false,
    };
    function svcWith(store: MemoryStore, version: number) {
      return new EnrichmentService(
        store,
        vi.fn(),
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { loadIcpVersion: async () => version }
      );
    }

    it("re-scoring an AI-scored prospect at the same ICP version makes no AI call and charges nothing", async () => {
      const mocked = await mockedScoreProspect();
      mocked.mockResolvedValueOnce(rulesResult);
      const store = new MemoryStore();
      await store.setScore(paidRow(7));
      const deduct = vi.spyOn(store, "deductCredits");

      const result = await svcWith(store, 7).score(ws, { prospectId: "p-once", companyDomain: "acme.com" }, icp);

      expect(mocked.mock.calls.at(-1)?.[5]).toMatchObject({ allowLiveCall: false });
      expect(deduct).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        creditsUsed: 0,
        icpScore: 64,
        icpBand: "medium",
        source: "rules+llm",
        painPoints: ["hiring"],
        painPointsRationale: "paid rationale",
        outreachReadiness: "warm",
        icpVersion: 7,
      });
      expect(await store.getScore(ws, "p-once")).toMatchObject({ score: 64, source: "rules+llm", icpVersion: 7 });
    });

    it("after the ICP changes the prospect can be AI-scored (and charged) again", async () => {
      const mocked = await mockedScoreProspect();
      mocked.mockResolvedValueOnce(rulesResult);
      const store = new MemoryStore();
      await store.setScore(paidRow(6));

      await svcWith(store, 7).score(ws, { prospectId: "p-once", companyDomain: "acme.com" }, icp);

      expect(mocked.mock.calls.at(-1)?.[5]).toMatchObject({ allowLiveCall: true });
    });

    it("a rules-only stored score can still be upgraded with AI", async () => {
      const mocked = await mockedScoreProspect();
      mocked.mockResolvedValueOnce(rulesResult);
      const store = new MemoryStore();
      await store.setScore(paidRow(7, "rules"));

      await svcWith(store, 7).score(ws, { prospectId: "p-once", companyDomain: "acme.com" }, icp);

      expect(mocked.mock.calls.at(-1)?.[5]).toMatchObject({ allowLiveCall: true });
    });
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

  it("phone gate re-score does not replace a stored paid (rules+llm) score", async () => {
    const mocked = await mockedScoreProspect();
    const actual = await vi.importActual<typeof import("./ai-client.js")>("./ai-client.js");
    mocked.mockImplementation(actual.scoreProspect);
    try {
      const store = new MemoryStore();
      await store.upsertActivation(ws, "p-paid", "c-1", {
        prospectId: "p-paid",
        companyDomain: "acme.com",
        company: { companyDomain: "acme.com", employeeCount: 120, industry: "Software" },
      });
      const paid = {
        workspaceId: ws,
        prospectId: "p-paid",
        score: 40,
        priority: "nurture",
        reasoning: "ai reasoning",
        painPoints: ["hiring"],
        painPointsRationale: "paid rationale",
        scoredAt: new Date().toISOString(),
        icpVersion: 0,
        source: "rules+llm",
        dimensions: {},
        coverage: 1,
        lowConfidence: false,
      };
      await store.setScore(paid);
      let gateScore: number | undefined;
      const engine = {
        enrich: vi.fn(async (req: { resolveLeadScoreForPhone?: (c?: unknown) => Promise<number> }) => {
          gateScore = await req.resolveLeadScoreForPhone?.(undefined);
          return { results: [], creditsUsed: 0, attempts: [] };
        }),
      };
      const svc = new EnrichmentService(store, async () => engine as never);

      await svc.enrichProspect(ws, { prospectId: "p-paid", companyDomain: "acme.com", title: "VP Sales" }, {
        fields: ["phone"],
        icp,
      });

      // The gate decides on the fresh rules score, but the stored paid row is kept.
      expect(gateScore).toBe(100);
      expect(await store.getScore(ws, "p-paid")).toEqual(paid);
    } finally {
      mocked.mockReset();
    }
  });

  it("initial lead score uses live AI only for a gated phone reveal", async () => {
    const mocked = await mockedScoreProspect();
    const actual = await vi.importActual<typeof import("./ai-client.js")>("./ai-client.js");
    mocked.mockReset();
    mocked.mockImplementation(actual.scoreProspect);
    try {
      const store = new MemoryStore();
      const engine = { enrich: vi.fn(async () => ({ results: [], creditsUsed: 0, attempts: [] })) };
      const svc = new EnrichmentService(store, async () => engine as never);
      const run = async (id: string, opts: { fields: ("email" | "phone" | "company" | "validation")[]; bypassPhoneGate?: boolean }) => {
        mocked.mockClear();
        await svc.enrichProspect(ws, { prospectId: id, companyDomain: "acme.com", title: "VP Sales" }, { ...opts, icp });
        return mocked.mock.calls[0]?.[5];
      };

      // Email-only reveal: no gate reads the score, so it is rules-only and free.
      expect(await run("p-email", { fields: ["email"] })).toMatchObject({ allowLiveCall: false });
      // Phone reveal that bypasses the gate: the score does not decide anything, so no AI.
      expect(await run("p-bypass", { fields: ["phone"], bypassPhoneGate: true })).toMatchObject({ allowLiveCall: false });
      // Gated phone reveal: the score decides the paid lookup, so live AI is allowed.
      expect(await run("p-phone-gated", { fields: ["phone"] })).toMatchObject({ allowLiveCall: true });
    } finally {
      mocked.mockReset();
    }
  });

  it("workspace phoneScoreGate is used and bypass only comes from options", async () => {
    await realScoring();
    const store = new MemoryStore();
    const engine = { enrich: vi.fn(async () => ({ results: [], creditsUsed: 0, attempts: [] })) };
    const svc = new EnrichmentService(store, async () => engine as never);

    await svc.enrichProspect(ws, { prospectId: "p-gate", companyDomain: "acme.com" }, {
      fields: ["phone"],
      icp: { ...icp, phoneScoreGate: 10 },
    });
    expect(engine.enrich).toHaveBeenLastCalledWith(
      expect.objectContaining({ phoneScoreGate: 10, bypassPhoneGate: undefined })
    );

    await svc.enrichProspect(ws, { prospectId: "p-gate", companyDomain: "acme.com" }, {
      fields: ["phone"],
      icp,
      bypassPhoneGate: true,
    });
    expect(engine.enrich).toHaveBeenLastCalledWith(
      expect.objectContaining({ phoneScoreGate: undefined, bypassPhoneGate: true })
    );
  });
});

describe("EnrichmentService list enrichment in two steps (queued bulk enrich)", () => {
  async function setup() {
    const store = new MemoryStore();
    const ws = "ws-list";
    for (const id of ["p1", "p2", "p3"]) {
      await store.upsertActivation(ws, id, "c1", { fullName: `Person ${id}`, companyDomain: "acme.com" });
    }
    const list = await store.createList(ws, "L", ["p1", "p2", "p3", "gone"]);
    const svc = new EnrichmentService(store, vi.fn());
    const enrich = vi
      .spyOn(svc, "enrichProspect")
      .mockImplementation(async (_ws, p) => ({ status: p.prospectId === "p3" ? "failed" : "completed" }) as never);
    return { store, ws, list, svc, enrich };
  }

  it("start creates a running batch a client can poll, without enriching anyone", async () => {
    const { store, ws, list, svc, enrich } = await setup();
    const batch = await svc.startListEnrichment(ws, list.id);
    expect(batch).toMatchObject({ status: "running", total: 4, done: 0, failed: 0, listId: list.id });
    expect(enrich).not.toHaveBeenCalled();
    expect(await store.getBatch(ws, batch.id)).toMatchObject({ status: "running" });
  });

  it("run enriches every member into that same batch and finishes it", async () => {
    const { store, ws, list, svc, enrich } = await setup();
    const batch = await svc.startListEnrichment(ws, list.id);
    const done = await svc.runListEnrichment(ws, list.id, batch.id, { fields: ["email"] });
    expect(enrich).toHaveBeenCalledTimes(3);
    expect(enrich.mock.calls[0][2]).toMatchObject({ batchId: batch.id, trigger: "bulk", fields: ["email"] });
    expect(done).toMatchObject({ id: batch.id, status: "completed", done: 2, failed: 2 });
    expect(await store.getBatch(ws, batch.id)).toMatchObject({ status: "completed", done: 2, failed: 2 });
  });

  it("failListEnrichment marks a batch that never ran as failed", async () => {
    const { store, ws, list, svc } = await setup();
    const batch = await svc.startListEnrichment(ws, list.id);
    await svc.failListEnrichment(batch.id);
    expect(await store.getBatch(ws, batch.id)).toMatchObject({ status: "failed" });
  });
});
