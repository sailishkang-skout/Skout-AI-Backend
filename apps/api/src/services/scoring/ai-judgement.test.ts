import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../llm-gateway.js", () => ({
  llmChat: vi.fn(),
  resolveModel: vi.fn(() => "test-model"),
}));

import { llmChat } from "../llm-gateway.js";
import {
  getJudgement,
  judgementCacheKey,
  __resetJudgementCacheForTests,
  __primeJudgementCacheForTests,
  __judgementMemoryCacheKeysForTests,
  JUDGEMENT_MEMORY_MAX_ENTRIES,
} from "./ai-judgement.js";
import { seniorityFromTitle, toSeniorityId } from "./normalize.js";
import { scoreProspect, type ScoreInput, type IcpConfig } from "../enrichment/ai-client.js";

const mockChat = vi.mocked(llmChat);
const llmReply = (p: Record<string, unknown>) =>
  mockChat.mockResolvedValue({ choices: [{ message: { content: JSON.stringify(p) } }] } as never);

const icp: IcpConfig = { titles: ["Head of Growth"], industries: ["Software"] };
const input: ScoreInput = { prospectId: "p1", title: "Growth Lead", industry: "SaaS", signals: ["recent_funding"] };
const base = { workspaceId: "ws-a", icp, icpVersion: 1, input, openrouterApiKey: "k", allowLiveCall: true, timeoutMs: 1000 };

beforeEach(() => {
  vi.clearAllMocks();
  mockChat.mockReset();
  __resetJudgementCacheForTests();
});

describe("getJudgement", () => {
  it("cache hit makes no live call", async () => {
    const key = judgementCacheKey("ws-a", 1, input.title, input.industry, input.signals!, toSeniorityId(input.seniority) ?? seniorityFromTitle(input.title) ?? "");
    __primeJudgementCacheForTests(key, { similarity: { title: 80 }, painPoints: [], painPointsRationale: null, reasoning: null });
    const r = await getJudgement(base);
    expect(r.liveCall).toBe(false);
    expect(r.judgement?.similarity.title).toBe(80);
    expect(mockChat).not.toHaveBeenCalled();
  });

  it("miss with allowLiveCall calls once and caches", async () => {
    llmReply({ title_similarity: 70, industry_similarity: 150, pain_points: ["hiring", "bogus"], pain_rationale: "r", reasoning: "x" });
    const a = await getJudgement(base);
    const b = await getJudgement(base);
    expect(mockChat).toHaveBeenCalledTimes(1);
    expect(a.liveCall).toBe(true);
    expect(b.liveCall).toBe(false);
    expect(a.judgement?.similarity).toEqual({ title: 70, industry: 100 });
    expect(a.judgement?.painPoints).toEqual(["hiring"]);
  });

  it("does not serve one workspace's cached judgement to another", async () => {
    llmReply({ title_similarity: 70, reasoning: "x" });
    await getJudgement(base);
    const other = await getJudgement({ ...base, workspaceId: "ws-b" });
    expect(other.liveCall).toBe(true);
    expect(mockChat).toHaveBeenCalledTimes(2);
  });

  it("skips the cache without a workspace", async () => {
    llmReply({ title_similarity: 70, reasoning: "x" });
    await getJudgement({ ...base, workspaceId: undefined });
    const again = await getJudgement({ ...base, workspaceId: undefined });
    expect(again.liveCall).toBe(true);
    expect(mockChat).toHaveBeenCalledTimes(2);
  });

  it("empty reply is not cached and not charged", async () => {
    llmReply({});
    const a = await getJudgement(base);
    const b = await getJudgement(base);
    expect(a).toEqual({ judgement: null, liveCall: false });
    expect(b.liveCall).toBe(false);
    expect(mockChat).toHaveBeenCalledTimes(2);
  });

  it("caps reasoning and pain_rationale at 500 chars", async () => {
    llmReply({ reasoning: "r".repeat(900), pain_rationale: "p".repeat(900) });
    const r = await getJudgement(base);
    expect(r.judgement?.reasoning).toHaveLength(500);
    expect(r.judgement?.painPointsRationale).toHaveLength(500);
  });

  it("allowLiveCall false never calls the LLM", async () => {
    const r = await getJudgement({ ...base, allowLiveCall: false });
    expect(r).toEqual({ judgement: null, liveCall: false });
    expect(mockChat).not.toHaveBeenCalled();
  });

  it("no api key and no cache hit returns null", async () => {
    const r = await getJudgement({ ...base, openrouterApiKey: undefined });
    expect(r).toEqual({ judgement: null, liveCall: false });
  });

  it("uses and writes redis with a 30 day expiry", async () => {
    llmReply({ title_similarity: 60 });
    const redis = { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK") };
    await getJudgement({ ...base, redis: redis as never });
    expect(redis.set).toHaveBeenCalledWith(expect.stringMatching(/^score-judge:v3:ws-a:1:/), expect.any(String), "EX", 2592000);
  });

  it("expired in-memory entries are not served", async () => {
    llmReply({ title_similarity: 60 });
    vi.useFakeTimers();
    try {
      await getJudgement(base);
      vi.setSystemTime(Date.now() + 31 * 24 * 3600 * 1000);
      await getJudgement(base);
      expect(mockChat).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("judgementCacheKey", () => {
  it("changes with icp version", () => {
    expect(judgementCacheKey("ws-a", 1, "CTO", "SaaS", [])).not.toBe(judgementCacheKey("ws-a", 2, "CTO", "SaaS", []));
  });
  it("changes with seniority", () => {
    expect(judgementCacheKey("ws-a", 1, "CTO", "SaaS", [], "vp")).not.toBe(judgementCacheKey("ws-a", 1, "CTO", "SaaS", [], "director"));
  });
  it("differs between workspaces on the same version and title", () => {
    expect(judgementCacheKey("ws-a", 3, "CTO", "SaaS", [], "c_level")).not.toBe(
      judgementCacheKey("ws-b", 3, "CTO", "SaaS", [], "c_level")
    );
  });
  it("shares one entry across trivially different spellings (R13)", () => {
    const k = (title: string, industry: string, signals: string[] = []) => judgementCacheKey("ws-a", 1, title, industry, signals, "vp");
    expect(k("VP  Sales", "Software")).toBe(k("vp sales", "Software"));
    expect(k("Sales, VP", "Software")).toBe(k("VP Sales", "Software"));
    expect(k("Vice President Sales", "Software")).toBe(k("VP of Sales", "Software"));
    expect(k("VP Sales", "Software & IT")).toBe(k("VP Sales", "software and it"));
    expect(k("VP Sales", "SaaS", [" Recent_Funding ", "hiring"])).toBe(k("VP Sales", "saas", ["hiring", "recent_funding", "hiring"]));
    expect(k("VP Sales", "Software")).not.toBe(k("VP Marketing", "Software"));
  });
  it("uses the v3 key prefix", () => {
    expect(judgementCacheKey("ws-a", 1, "CTO", "SaaS", [])).toMatch(/^score-judge:v3:ws-a:1:/);
  });
  it("ignores signal order", () => {
    expect(judgementCacheKey("ws-a", 1, "CTO", "SaaS", ["a", "b"])).toBe(judgementCacheKey("ws-a", 1, "CTO", "SaaS", ["b", "a"]));
  });
});

describe("scoreProspect with judgement", () => {
  it("empty llm reply scores rules-only", async () => {
    llmReply({});
    const r = await scoreProspect(undefined, input, icp, 1000, "k");
    expect(r.source).toBe("rules");
    expect(r.liveAiCall).toBe(false);
  });

  it("llm failure keeps rule scores and charges nothing", async () => {
    mockChat.mockRejectedValue(new Error("boom"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await scoreProspect(undefined, input, icp, 1000, "k");
    expect(r.source).toBe("rules");
    expect(r.liveAiCall).toBe(false);
  });

  it("judgement raises title factor", async () => {
    llmReply({ title_similarity: 75, reasoning: "close titles" });
    const rules = await scoreProspect(undefined, { ...input, title: "Zzz Qqq" }, icp, 1000);
    const r = await scoreProspect(undefined, { ...input, title: "Zzz Qqq" }, icp, 1000, "k");
    expect(rules.dimensions.title!.score).toBe(0);
    expect(r.dimensions.title!.score).toBe(75);
    expect(r.source).toBe("rules+llm");
    expect(r.liveAiCall).toBe(true);
    expect(r.reasoning).toBe("close titles");
  });

  it("allowLiveCall false scores rules-only", async () => {
    const r = await scoreProspect(undefined, input, icp, 1000, "k", { allowLiveCall: false });
    expect(r.source).toBe("rules");
    expect(r.liveAiCall).toBe(false);
    expect(mockChat).not.toHaveBeenCalled();
  });
});

describe("scoreProspect intent classification (R11: no unbilled AI call)", () => {
  const classifyReply = () =>
    vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        intent: "in_market", intent_score: 90, confidence: 0.8,
        rationale: "x", signals_used: [], outreach_readiness: "ready",
      }),
    });
  const classifyCalls = (f: ReturnType<typeof vi.fn>) =>
    f.mock.calls.filter((c) => String(c[0]).endsWith("/v1/classify")).length;

  it("never calls /v1/classify when live AI is not allowed", async () => {
    const fetchMock = classifyReply();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const r = await scoreProspect("http://ai:8000", input, icp, 1000, "k", { workspaceId: "ws-a", allowLiveCall: false });
      expect(classifyCalls(fetchMock)).toBe(0);
      expect(r.intentClassification).toBeUndefined();
      expect(r.liveAiCall).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never calls /v1/classify on a cached judgement hit", async () => {
    const seniority = toSeniorityId(input.seniority) ?? seniorityFromTitle(input.title) ?? "";
    __primeJudgementCacheForTests(
      judgementCacheKey("ws-a", 1, input.title, input.industry, input.signals!, seniority),
      { similarity: { title: 60 }, painPoints: [], painPointsRationale: null, reasoning: "cached" },
    );
    const fetchMock = classifyReply();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const r = await scoreProspect("http://ai:8000", input, icp, 1000, "k", { workspaceId: "ws-a", icpVersion: 1 });
      expect(r.source).toBe("rules+llm");
      expect(r.liveAiCall).toBe(false);
      expect(classifyCalls(fetchMock)).toBe(0);
      expect(mockChat).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("calls /v1/classify when this score makes a live (paid) judgement call", async () => {
    llmReply({ title_similarity: 75 });
    const fetchMock = classifyReply();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const r = await scoreProspect("http://ai:8000", input, icp, 1000, "k", { workspaceId: "ws-a", icpVersion: 1 });
      expect(r.liveAiCall).toBe(true);
      expect(classifyCalls(fetchMock)).toBe(1);
      expect(r.intentClassification?.intent).toBe("in_market");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("judgement memory cache cap (Redis down)", () => {
  const j = { similarity: { title: 50 }, painPoints: [], painPointsRationale: null, reasoning: null };

  it("never holds more than the cap and drops the oldest entries first", () => {
    for (let n = 0; n < JUDGEMENT_MEMORY_MAX_ENTRIES + 10; n++) __primeJudgementCacheForTests(`k${n}`, j);
    const keys = __judgementMemoryCacheKeysForTests();
    expect(keys.length).toBe(JUDGEMENT_MEMORY_MAX_ENTRIES);
    expect(keys).not.toContain("k0");
    expect(keys).not.toContain("k9");
    expect(keys).toContain("k10");
    expect(keys).toContain(`k${JUDGEMENT_MEMORY_MAX_ENTRIES + 9}`);
  });

  it("prunes expired entries before dropping live ones", () => {
    vi.useFakeTimers();
    try {
      __primeJudgementCacheForTests("old-expired", j);
      vi.advanceTimersByTime(31 * 24 * 60 * 60 * 1000);
      for (let n = 0; n < JUDGEMENT_MEMORY_MAX_ENTRIES; n++) __primeJudgementCacheForTests(`live${n}`, j);
      const keys = __judgementMemoryCacheKeysForTests();
      expect(keys).not.toContain("old-expired");
      expect(keys).toContain("live0");
      expect(keys.length).toBe(JUDGEMENT_MEMORY_MAX_ENTRIES);
    } finally {
      vi.useRealTimers();
    }
  });

  it("live writes (getJudgement) are capped too", async () => {
    for (let n = 0; n < JUDGEMENT_MEMORY_MAX_ENTRIES; n++) __primeJudgementCacheForTests(`fill${n}`, j);
    llmReply({ title_similarity: 70 });
    await getJudgement({ ...base, input: { ...input, title: "Brand New Title" } });
    const keys = __judgementMemoryCacheKeysForTests();
    expect(keys.length).toBe(JUDGEMENT_MEMORY_MAX_ENTRIES);
    expect(keys).not.toContain("fill0");
  });
});
