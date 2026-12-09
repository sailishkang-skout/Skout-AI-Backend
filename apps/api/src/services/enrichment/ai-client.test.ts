import { describe, it, expect, vi, afterEach } from "vitest";
import { mockCreate } from "../../test/mocks/openai.js";
import { __resetJudgementCacheForTests } from "../scoring/ai-judgement.js";
import {
  scoreLocally,
  scoreProspect,
  classifyIntent,
  type ScoreInput,
  type IcpConfig,
} from "./ai-client.js";

afterEach(() => {
  __resetJudgementCacheForTests();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const baseInput: ScoreInput = {
  prospectId: "test-001",
  fullName: "Alice Chen",
  title: "CTO",
  seniority: "c_level",
  industry: "Software",
  country: "US",
  employeeCount: 200,
  companyDomain: "acme.com",
  signals: [],
};

const baseIcp: IcpConfig = {
  industries: ["Software"],
  countries: ["US"],
  seniorities: ["c_level", "vp"],
  minEmployees: 50,
  maxEmployees: 500,
};

function mockLlm(payload: Record<string, unknown>) {
  mockCreate.mockResolvedValueOnce({
    choices: [{ message: { content: JSON.stringify(payload) } }],
  });
}

function mockPythonService(payload: Record<string, unknown>, ok = true) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok,
      status: ok ? 200 : 503,
      json: vi.fn().mockResolvedValue(payload),
    })
  );
}

// ---------------------------------------------------------------------------
// scoreLocally — heuristic scoring
// ---------------------------------------------------------------------------
describe("scoreLocally", () => {
  it("returns a valid ScoreResult shape", () => {
    const result = scoreLocally(baseInput, baseIcp);
    expect(result.prospectId).toBe("test-001");
    expect(result.icpScore).toBeGreaterThanOrEqual(0);
    expect(result.icpScore).toBeLessThanOrEqual(100);
    expect(["strong", "medium", "weak"]).toContain(result.icpBand);
    expect(result.source).toBe("rules");
    expect(result.dimensions).toBeDefined();
  });

  it("score with full ICP match is higher than bare score", () => {
    const matched = scoreLocally(baseInput, baseIcp);
    const bare = scoreLocally({ prospectId: "bare" });
    expect(matched.icpScore).toBeGreaterThan(bare.icpScore);
  });

  it("penalises industry mismatch", () => {
    const matched = scoreLocally(baseInput, baseIcp);
    const mismatched = scoreLocally({ ...baseInput, industry: "Retail" }, baseIcp);
    expect(mismatched.icpScore).toBeLessThan(matched.icpScore);
    expect(mismatched.dimensions.industry.matched).toBe(false);
  });

  it("penalises geography mismatch", () => {
    const matched = scoreLocally(baseInput, baseIcp);
    const mismatched = scoreLocally({ ...baseInput, country: "IN" }, baseIcp);
    expect(mismatched.icpScore).toBeLessThan(matched.icpScore);
    expect(mismatched.dimensions.geography.matched).toBe(false);
  });

  it("marks company_size unmatched when outside range", () => {
    const result = scoreLocally({ ...baseInput, employeeCount: 50000 }, baseIcp);
    expect(result.dimensions.company_size.matched).toBe(false);
    expect(result.dimensions.company_size.score).toBe(0);
    expect(result.dimensions.company_size.counted).toBe(true);
  });

  it("scores intent from signals with a boost for strong buying signals (R5.2)", () => {
    const weak = scoreLocally({ ...baseInput, signals: ["news"] }, baseIcp);
    const strong = scoreLocally({ ...baseInput, signals: ["recent_hiring"] }, baseIcp);
    const four = scoreLocally(
      { ...baseInput, signals: ["recent_hiring", "job_posting", "funding", "news"] },
      baseIcp
    );
    expect(weak.intentScore).toBe(25);
    expect(strong.intentScore).toBe(65); // max(25, 50+15)
    expect(four.intentScore).toBe(100);
  });

  it("returns intentScore 0 with no signals", () => {
    const result = scoreLocally({ ...baseInput, signals: [] }, baseIcp);
    expect(result.intentScore).toBe(0);
    expect(result.dimensions.signals.matched).toBe(false);
  });

  it("scores 50 with low confidence when the ICP constrains nothing", () => {
    const result = scoreLocally({ prospectId: "bare-001" });
    expect(result.source).toBe("rules");
    expect(result.icpScore).toBe(50);
    expect(result.lowConfidence).toBe(true);
    expect(result.coverage).toBe(0);
  });

  it("includes all six expected dimension keys", () => {
    const result = scoreLocally(baseInput, baseIcp);
    for (const key of ["industry", "seniority", "geography", "company_size", "title", "signals"]) {
      expect(result.dimensions, `missing key: ${key}`).toHaveProperty(key);
    }
  });

  it("each dimension has score 0-100, matched bool, non-empty explanation", () => {
    const result = scoreLocally(baseInput, baseIcp);
    for (const [key, dim] of Object.entries(result.dimensions)) {
      expect(dim.score, `${key}.score`).toBeGreaterThanOrEqual(0);
      expect(dim.score, `${key}.score`).toBeLessThanOrEqual(100);
      expect(typeof dim.matched, `${key}.matched`).toBe("boolean");
      expect(dim.explanation, `${key}.explanation`).toBeTruthy();
    }
  });

  it("outreachReadiness is not_qualified for fully mismatched prospect", () => {
    const result = scoreLocally(
      { prospectId: "bad-fit", title: "Intern", industry: "Retail", country: "AU", seniority: "intern", employeeCount: 2 },
      { industries: ["Software"], countries: ["US"], seniorities: ["c_level"], minEmployees: 100, maxEmployees: 1000 }
    );
    expect(result.icpScore).toBeLessThan(40);
    expect(result.outreachReadiness).toBe("not_qualified");
  });

  it("outreachReadiness is ready when icpScore >= 75 and intentScore >= 60", () => {
    const result = scoreLocally(
      { ...baseInput, signals: ["s1", "s2", "s3"] },
      baseIcp
    );
    if (result.icpScore >= 75 && result.intentScore >= 60) {
      expect(result.outreachReadiness).toBe("ready");
    }
  });
});

// ---------------------------------------------------------------------------
// scoreProspect — fallback routing
// ---------------------------------------------------------------------------
describe("scoreProspect — fallback routing", () => {
  it("returns heuristic when no aiServiceUrl and no key", async () => {
    const result = await scoreProspect(undefined, baseInput, baseIcp);
    expect(result.source).toBe("rules");
  });

  it("returns heuristic when aiServiceUrl is unreachable (ECONNREFUSED)", async () => {
    const result = await scoreProspect("http://localhost:19999", baseInput, baseIcp, 300);
    expect(result.source).toBe("rules");
    expect(result.prospectId).toBe("test-001");
  });

  it("returns heuristic when Python service returns non-200", async () => {
    mockPythonService({}, false);
    const result = await scoreProspect("http://localhost:8000", baseInput, baseIcp, 5000);
    expect(result.source).toBe("rules");
  });

  it("returns heuristic when Python service JSON is unparseable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockRejectedValue(new SyntaxError("Unexpected token")),
    }));
    const result = await scoreProspect("http://localhost:8000", baseInput, baseIcp, 5000);
    expect(result.source).toBe("rules");
  });
});

// ---------------------------------------------------------------------------
// scoreProspect — Python /v1/score is no longer called; /v1/classify only on a live (paid) AI score
// ---------------------------------------------------------------------------
describe("scoreProspect — Python service (intent only)", () => {
  it("makes no /v1/classify call when the score uses no live AI (rules-only, free)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await scoreProspect("http://localhost:8000", baseInput, baseIcp, 5000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.source).toBe("rules");
    expect(result.intentClassification).toBeUndefined();
  });

  it("never calls /v1/score and applies /v1/classify intent", async () => {
    mockLlm({ title_similarity: 80 });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        intent: "in_market", intent_score: 90, confidence: 0.8,
        rationale: "x", signals_used: [], outreach_readiness: "ready",
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await scoreProspect("http://localhost:8000", baseInput, baseIcp, 5000, "sk-or-test");
    const urls = fetchMock.mock.calls.map((c) => c[0] as string);
    expect(urls).toEqual(["http://localhost:8000/v1/classify"]);
    expect(result.intentScore).toBe(90);
    expect(result.outreachReadiness).toBe("ready");
    expect(result.intentClassification?.intent).toBe("in_market");
    expect(result.source).toBe("rules+llm");
    expect(result.liveAiCall).toBe(true);
  });

  it("downgrades readiness to nurture when intent needs HITL", async () => {
    mockPythonService({
      intent: "researching", intent_score: 60, confidence: 0.5,
      rationale: "x", signals_used: [], outreach_readiness: "ready",
    });
    mockLlm({ title_similarity: 80 });
    const result = await scoreProspect("http://localhost:8000", baseInput, baseIcp, 5000, "sk-or-test");
    expect(result.outreachReadiness).toBe("nurture");
  });
});

// ---------------------------------------------------------------------------
// scoreProspect — AI judgement (OpenRouter) path
// ---------------------------------------------------------------------------
const titleIcp: IcpConfig = { ...baseIcp, titles: ["Head of Growth"] };
const unmatchedInput: ScoreInput = { ...baseInput, title: "Zzz Qqq" };

describe("scoreProspect — OpenRouter judgement path", () => {
  it("returns rules+llm with pain points, similarity and reasoning", async () => {
    mockLlm({
      title_similarity: 80, industry_similarity: 60, reasoning: "Good tech fit",
      pain_points: ["hiring"], pain_rationale: "Hiring signals",
    });
    const result = await scoreProspect(undefined, unmatchedInput, titleIcp, 5000, "sk-or-test");
    expect(result.source).toBe("rules+llm");
    expect(result.dimensions.title.score).toBe(80);
    expect(result.painPoints).toEqual(["hiring"]);
    expect(result.painPointsRationale).toBe("Hiring signals");
    expect(result.reasoning).toBe("Good tech fit");
    expect(result.liveAiCall).toBe(true);
    expect(mockCreate).toHaveBeenCalledOnce();
  });

  it("asks only for similarity/pain points and includes ICP config in the system prompt", async () => {
    mockLlm({});
    await scoreProspect(undefined, baseInput, baseIcp, 5000, "sk-or-test");
    const call = mockCreate.mock.calls[0]?.[0] as { messages: { role: string; content: string }[] };
    const system = call.messages.find((m) => m.role === "system")?.content ?? "";
    expect(call.messages.some((m) => m.role === "user")).toBe(true);
    expect(system).toContain("title_similarity");
    expect(system).toContain("Software");
  });

  it("falls back to rules when LLM throws", async () => {
    mockCreate.mockRejectedValueOnce(new Error("Rate limit exceeded"));
    const result = await scoreProspect(undefined, baseInput, baseIcp, 5000, "sk-or-bad-key");
    expect(result.source).toBe("rules");
    expect(result.liveAiCall).toBe(false);
    expect(result.prospectId).toBe("test-001");
  });

  it("clamps similarity to 0-100 so the score stays in range", async () => {
    mockLlm({ title_similarity: 500, industry_similarity: -20 });
    const result = await scoreProspect(undefined, baseInput, titleIcp, 5000, "sk-or-test");
    expect(result.icpScore).toBeLessThanOrEqual(100);
    expect(result.icpScore).toBeGreaterThanOrEqual(0);
  });

  it("keeps rule dimensions for every factor", async () => {
    mockLlm({ title_similarity: 50 });
    const result = await scoreProspect(undefined, baseInput, baseIcp, 5000, "sk-or-test");
    for (const key of ["industry", "seniority", "geography", "company_size", "title", "signals"]) {
      expect(result.dimensions, `missing key: ${key}`).toHaveProperty(key);
    }
  });

  it("ignores non-array pain_points", async () => {
    mockLlm({ pain_points: "not an array" });
    const result = await scoreProspect(undefined, baseInput, baseIcp, 5000, "sk-or-test");
    expect(result.painPoints).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// classifyIntent — /v1/classify client
// ---------------------------------------------------------------------------

const baseClassifyInput: ScoreInput = {
  prospectId: "intent-001",
  title: "VP of Sales",
  seniority: "vp",
  industry: "SaaS",
  country: "US",
  employeeCount: 150,
  companyDomain: "acme.com",
  signals: ["recent_funding", "market_expansion"],
  jobPosts: [{ title: "Head of Revenue Operations", department: "Sales" }],
};

function mockClassify(payload: Record<string, unknown>, ok = true) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok,
      status: ok ? 200 : 503,
      json: vi.fn().mockResolvedValue(payload),
    })
  );
}

describe("classifyIntent — response parsing", () => {
  it("returns parsed IntentClassification on 200", async () => {
    mockClassify({
      prospect_id: "intent-001",
      intent: "in_market",
      intent_score: 90,
      confidence: 0.76,
      rationale: "Series B + EU expansion",
      signals_used: ["recent_funding", "market_expansion"],
      outreach_readiness: "warm",
      requires_hitl: false,
      source: "heuristic",
    });
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result).not.toBeNull();
    expect(result!.intent).toBe("in_market");
    expect(result!.intentScore).toBe(90);
    expect(result!.confidence).toBe(0.76);
    expect(result!.rationale).toBe("Series B + EU expansion");
    expect(result!.signalsUsed).toEqual(["recent_funding", "market_expansion"]);
    expect(result!.outreachReadiness).toBe("warm");
  });

  it("returns null on non-200 response", async () => {
    mockClassify({}, false);
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result).toBeNull();
  });

  it("returns null when service is unreachable", async () => {
    const result = await classifyIntent("http://localhost:19999", baseClassifyInput, 300);
    expect(result).toBeNull();
  });

  it("returns null when response JSON throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockRejectedValue(new SyntaxError("Bad JSON")),
    }));
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result).toBeNull();
  });
});

describe("classifyIntent — HITL gating", () => {
  it("sets requiresHitl=false when confidence >= 0.65", async () => {
    mockClassify({ intent: "in_market", intent_score: 90, confidence: 0.76,
      rationale: "x", signals_used: [], outreach_readiness: "warm" });
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result!.requiresHitl).toBe(false);
  });

  it("sets requiresHitl=true when confidence < 0.65", async () => {
    mockClassify({ intent: "researching", intent_score: 60, confidence: 0.55,
      rationale: "x", signals_used: [], outreach_readiness: "warm" });
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result!.requiresHitl).toBe(true);
  });

  it("sets requiresHitl=true at exactly the boundary (0.64)", async () => {
    mockClassify({ intent: "researching", intent_score: 60, confidence: 0.64,
      rationale: "x", signals_used: [], outreach_readiness: "warm" });
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result!.requiresHitl).toBe(true);
  });

  it("sets requiresHitl=false at exactly the threshold (0.65)", async () => {
    mockClassify({ intent: "in_market", intent_score: 90, confidence: 0.65,
      rationale: "x", signals_used: [], outreach_readiness: "warm" });
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result!.requiresHitl).toBe(false);
  });
});

describe("classifyIntent — value clamping and normalisation", () => {
  it("clamps intentScore above 100 down to 100", async () => {
    mockClassify({ intent: "in_market", intent_score: 999, confidence: 0.80,
      rationale: "x", signals_used: [], outreach_readiness: "warm" });
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result!.intentScore).toBeLessThanOrEqual(100);
  });

  it("clamps intentScore below 0 up to 0", async () => {
    mockClassify({ intent: "unknown", intent_score: -50, confidence: 0.30,
      rationale: "x", signals_used: [], outreach_readiness: "nurture" });
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result!.intentScore).toBeGreaterThanOrEqual(0);
  });

  it("clamps confidence above 1 down to 1", async () => {
    mockClassify({ intent: "in_market", intent_score: 90, confidence: 5.0,
      rationale: "x", signals_used: [], outreach_readiness: "warm" });
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result!.confidence).toBeLessThanOrEqual(1);
  });

  it("clamps confidence below 0 up to 0", async () => {
    mockClassify({ intent: "unknown", intent_score: 0, confidence: -2.0,
      rationale: "x", signals_used: [], outreach_readiness: "nurture" });
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result!.confidence).toBeGreaterThanOrEqual(0);
  });

  it("normalises unknown intent string to 'unknown'", async () => {
    mockClassify({ intent: "definitely_buying", intent_score: 90, confidence: 0.80,
      rationale: "x", signals_used: [], outreach_readiness: "warm" });
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result!.intent).toBe("unknown");
  });

  it("maps non-array signals_used to empty array", async () => {
    mockClassify({ intent: "in_market", intent_score: 90, confidence: 0.80,
      rationale: "x", signals_used: "not-an-array", outreach_readiness: "warm" });
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(Array.isArray(result!.signalsUsed)).toBe(true);
    expect(result!.signalsUsed).toHaveLength(0);
  });

  it("falls back outreachReadiness to 'nurture' when missing", async () => {
    mockClassify({ intent: "unknown", intent_score: 0, confidence: 0.30, rationale: "x", signals_used: [] });
    const result = await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);
    expect(result!.outreachReadiness).toBe("nurture");
  });
});

describe("classifyIntent — request body shape", () => {
  it("sends prospect_id, signals, firmographics, job_posts in snake_case", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        intent: "in_market", intent_score: 90, confidence: 0.76,
        rationale: "x", signals_used: [], outreach_readiness: "warm",
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await classifyIntent("http://localhost:8000", baseClassifyInput, 5000);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/v1/classify");
    const body = JSON.parse(init.body as string);
    expect(body.prospect_id).toBe("intent-001");
    expect(Array.isArray(body.signals)).toBe(true);
    expect(body.signals[0]).toHaveProperty("type");
    expect(body.firmographics).toHaveProperty("employee_count");
    expect(Array.isArray(body.job_posts)).toBe(true);
  });

  it("maps signals array of strings to [{type}] objects", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        intent: "unknown", intent_score: 0, confidence: 0.30,
        rationale: "x", signals_used: [], outreach_readiness: "nurture",
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await classifyIntent("http://localhost:8000", { ...baseClassifyInput, signals: ["recent_funding"] }, 5000);

    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.signals).toEqual([{ type: "recent_funding" }]);
  });
});

// ---------------------------------------------------------------------------
// pain points — enum constraint (OpenRouter judgement)
// ---------------------------------------------------------------------------
describe("pain points — enum constraint (OpenRouter judgement)", () => {
  it("passes valid enum values through unchanged", async () => {
    mockLlm({ pain_points: ["scaling", "hiring", "technical_debt"] });
    const result = await scoreProspect(undefined, baseInput, baseIcp, 5000, "sk-or-test");
    expect(result.painPoints).toEqual(["scaling", "hiring", "technical_debt"]);
  });

  it("filters out non-enum free-form strings", async () => {
    mockLlm({ pain_points: ["Scaling Ops", "Lead Generation Issues", "Revenue Growth"] });
    const result = await scoreProspect(undefined, baseInput, baseIcp, 5000, "sk-or-test");
    expect(result.painPoints).toEqual([]);
  });

  it("keeps valid enum values and drops invalid ones in a mixed array", async () => {
    mockLlm({ pain_points: ["scaling", "not_a_valid_point", "hiring", "free form text"] });
    const result = await scoreProspect(undefined, baseInput, baseIcp, 5000, "sk-or-test");
    expect(result.painPoints).toEqual(["scaling", "hiring"]);
  });

  it("returns painPointsRationale when pain_rationale is present", async () => {
    mockLlm({ pain_points: ["tooling"], pain_rationale: "CTO at a SaaS company wrestles with tooling." });
    const result = await scoreProspect(undefined, baseInput, baseIcp, 5000, "sk-or-test");
    expect(result.painPointsRationale).toBe("CTO at a SaaS company wrestles with tooling.");
  });

  it("returns painPointsRationale null when pain_rationale is absent or empty", async () => {
    mockLlm({ pain_points: ["pipeline"], pain_rationale: "" });
    const result = await scoreProspect(undefined, baseInput, baseIcp, 5000, "sk-or-test");
    expect(result.painPointsRationale).toBeNull();
  });

  it("returns empty painPoints when LLM omits pain_points entirely", async () => {
    mockLlm({ title_similarity: 10 });
    const result = await scoreProspect(undefined, baseInput, baseIcp, 5000, "sk-or-test");
    expect(result.painPoints).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// scoreLocally — pain points always empty (heuristic produces no pain points)
// ---------------------------------------------------------------------------
describe("scoreLocally — pain points", () => {
  it("always returns painPoints as empty array", () => {
    const result = scoreLocally(baseInput, baseIcp);
    expect(result.painPoints).toEqual([]);
  });

  it("always returns painPointsRationale as null", () => {
    const result = scoreLocally(baseInput, baseIcp);
    expect(result.painPointsRationale).toBeNull();
  });

  it("returns painPoints [] even when signals are present", () => {
    const result = scoreLocally({ ...baseInput, signals: ["recent_funding", "recent_hiring"] }, baseIcp);
    expect(result.painPoints).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// scoreProspect — aiServiceUrl and key together
// ---------------------------------------------------------------------------
describe("scoreProspect — aiServiceUrl plus LLM key", () => {
  it("uses the LLM judgement for fit and the Python service only for intent", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        intent: "in_market", intent_score: 70, confidence: 0.9,
        rationale: "x", signals_used: [], outreach_readiness: "warm",
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    mockLlm({ title_similarity: 80, reasoning: "from llm" });

    const result = await scoreProspect("http://localhost:8000", unmatchedInput, titleIcp, 5000, "sk-or-test");
    expect(result.reasoning).toBe("from llm");
    expect(result.intentScore).toBe(70);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(["http://localhost:8000/v1/classify"]);
    expect(mockCreate).toHaveBeenCalledOnce();
  });
});

describe("scoreLocally intent explanation", () => {
  it("says no buying signals when there are none", () => {
    const r = scoreLocally({ ...baseInput, signals: [] }, baseIcp);
    expect(r.dimensions.signals.explanation).toBe("No buying signals found");
  });
  it("lists signals in plain language", () => {
    const r = scoreLocally({ ...baseInput, signals: ["recent_funding"] }, baseIcp);
    expect(r.dimensions.signals.explanation).toBe("1 signal(s): recent funding");
  });
  it("appends the job post count", () => {
    const r = scoreLocally(
      { ...baseInput, signals: ["recent_funding"], jobPosts: [{ title: "SDR" }, { title: "AE" }] },
      baseIcp,
    );
    expect(r.dimensions.signals.explanation).toBe("1 signal(s): recent funding; 2 job post(s)");
  });
});
