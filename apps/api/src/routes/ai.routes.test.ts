import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { HttpError } from "../utils/http.js";
import { aiRoutes } from "./ai.routes.js";

const draft = {
  id: "11111111-1111-1111-1111-111111111111",
  workspaceId: "ws-1",
  prospectId: "p-1",
  threadId: null,
  enrollmentStepId: null,
  subject: "Hello",
  body: "Body",
  status: "pending_review",
  model: "openai/gpt-4o-mini",
  confidenceScore: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  reviewedAt: null,
  reviewedBy: null,
  prospectName: "Ada",
  prospectTitle: "VP Sales",
  companyName: "Acme",
  icpScore: 80,
};

const mockDrafts = {
  list: vi.fn().mockResolvedValue({ workspaceId: "ws-1", data: [draft], total: 1 }),
  getById: vi.fn().mockResolvedValue(draft),
  create: vi.fn().mockResolvedValue(draft),
  update: vi.fn().mockResolvedValue({ ...draft, subject: "Edited", status: "edited" }),
  approve: vi.fn().mockResolvedValue({ ...draft, status: "approved" }),
  reject: vi.fn().mockResolvedValue({ ...draft, status: "rejected" }),
  bulkApprove: vi.fn().mockResolvedValue({ approved: 1, skipped: 0 }),
};

vi.mock("../services/ai-draft.service.js", async () => {
  const actual = await vi.importActual<typeof import("../services/ai-draft.service.js")>(
    "../services/ai-draft.service.js"
  );
  return {
    ...actual,
    buildAiDraftService: vi.fn(() => mockDrafts),
  };
});

const mockChat = vi.fn().mockResolvedValue({ reply: "Hi there", action: { type: "none" } });
vi.mock("../services/ai.service.js", () => ({
  aiService: {
    generateEmail: vi.fn().mockResolvedValue({ subject: "Gen subject", html: "<p>Hi</p>" }),
    chat: (...args: unknown[]) => mockChat(...args),
  },
}));

const mockSend = vi.fn().mockResolvedValue({ sent: true, threadId: "t-1", to: "ada@acme.com" });
vi.mock("../services/ai-draft-send.service.js", () => ({
  sendApprovedDraftEmail: (...args: unknown[]) => mockSend(...args),
}));

vi.mock("../services/ai-evidence.service.js", () => ({
  pinAiClaim: vi.fn().mockResolvedValue({ evidenceId: "ev-1", modelVersionId: null, promptVersionId: null }),
}));

const mockToolRunner = {
  tools: [],
  run: vi.fn().mockResolvedValue(JSON.stringify({ ok: true })),
  getCreatedExports: vi.fn().mockReturnValue([]),
  getCreatedSequenceIds: vi.fn().mockReturnValue([]),
  getPendingToolPreview: vi.fn().mockReturnValue(null),
};
vi.mock("../services/ai-workspace-tools.service.js", () => ({
  createWorkspaceToolRunner: vi.fn(() => mockToolRunner),
}));

async function buildTestApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorate("config", { OPENROUTER_API_KEY: "test-key" } as never);
  app.decorate("db", {} as never);
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({ error: "validation_error", issues: error.issues });
    }
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    reply.code(500).send({ error: String(error) });
  });
  app.addHook("preHandler", async (req) => {
    req.workspaceId = "ws-1";
    req.userId = "u-1";
    const role = req.headers["x-test-role"];
    if (typeof role === "string") req.role = role as never;
  });
  await app.register(aiRoutes);
  return app;
}

const mockSetAutoApprove = vi.hoisted(() => vi.fn());
vi.mock("../services/draft-auto-approve.service.js", async () => ({
  ...(await vi.importActual<typeof import("../services/draft-auto-approve.service.js")>("../services/draft-auto-approve.service.js")),
  setDraftAutoApproveSettings: mockSetAutoApprove,
}));

describe("ai routes — auto-approve settings", () => {
  const put = async (role: string | undefined, payload: Record<string, unknown>) => {
    const app = await buildTestApp();
    mockSetAutoApprove.mockReset().mockResolvedValue({ enabled: payload.enabled });
    return app.inject({
      method: "PUT",
      url: "/ai/draft-auto-approve-settings",
      payload,
      ...(role ? { headers: { "x-test-role": role } } : {}),
    });
  };

  it.each([undefined, "member", "viewer"])("refuses %s", async (role) => {
    expect((await put(role, { enabled: false })).statusCode).toBe(403);
    expect(mockSetAutoApprove).not.toHaveBeenCalled();
  });

  it.each([
    { enabled: true },
    { enabled: true, minIcpScore: 80 },
    { enabled: true, minIcpScore: null, minConfidence: 0.9 },
  ])("refuses to turn on with a blank minimum: %o", async (payload) => {
    expect((await put("owner", payload)).statusCode).toBe(422);
    expect(mockSetAutoApprove).not.toHaveBeenCalled();
  });

  it.each(["owner", "admin"])("lets an %s turn it on with both minimums, and off without any", async (role) => {
    expect((await put(role, { enabled: true, minIcpScore: 0, minConfidence: 0 })).statusCode).toBe(200);
    expect(mockSetAutoApprove).toHaveBeenCalledTimes(1);
    expect((await put(role, { enabled: false })).statusCode).toBe(200);
    expect(mockSetAutoApprove).toHaveBeenCalledTimes(1);
  });
});

describe("ai routes — draft review", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildTestApp();
  });

  it("GET /ai/drafts lists drafts", async () => {
    const res = await app.inject({ method: "GET", url: "/ai/drafts?status=pending_review" });
    expect(res.statusCode).toBe(200);
    expect(res.json().total).toBe(1);
    expect(res.json().data[0].prospectName).toBe("Ada");
    expect(mockDrafts.list).toHaveBeenCalledWith("ws-1", {
      status: "pending_review",
      limit: undefined,
      offset: undefined,
    });
  });

  it("GET /ai/drafts/:id returns a draft", async () => {
    const res = await app.inject({ method: "GET", url: `/ai/drafts/${draft.id}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(draft.id);
  });

  it("POST /ai/drafts/:id/approve approves and sends a standalone draft", async () => {
    mockDrafts.getById.mockResolvedValueOnce({
      ...draft,
      status: "sent",
      threadId: "t-1",
    });
    const res = await app.inject({ method: "POST", url: `/ai/drafts/${draft.id}/approve` });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("sent");
    expect(mockDrafts.approve).toHaveBeenCalledWith("ws-1", draft.id, "u-1");
    // Standalone draft (no enrollmentStepId) is delivered on approval and marked sent.
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(res.json().send).toEqual({ sent: true, threadId: "t-1", to: "ada@acme.com" });
  });

  it("POST /ai/drafts/:id/approve skips send when draft is already sent", async () => {
    mockDrafts.approve.mockResolvedValueOnce({
      ...draft,
      status: "sent",
      threadId: "t-1",
    });
    const res = await app.inject({ method: "POST", url: `/ai/drafts/${draft.id}/approve` });
    expect(res.statusCode).toBe(200);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("POST /ai/drafts/:id/approve does not send an enrollment-linked draft", async () => {
    mockDrafts.approve.mockResolvedValueOnce({
      ...draft,
      status: "approved",
      enrollmentStepId: "estep-1",
    });
    const res = await app.inject({ method: "POST", url: `/ai/drafts/${draft.id}/approve` });
    expect(res.statusCode).toBe(200);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("POST /ai/drafts/:id/reject rejects", async () => {
    const res = await app.inject({ method: "POST", url: `/ai/drafts/${draft.id}/reject` });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("rejected");
  });

  it("PATCH /ai/drafts/:id edits subject/body", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/ai/drafts/${draft.id}`,
      payload: { subject: "Edited" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("edited");
  });

  it("POST /ai/drafts/bulk-approve approves many", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/ai/drafts/bulk-approve",
      payload: { ids: [draft.id] },
    });
    expect(res.statusCode).toBe(200);
    // getById mock still reports "pending_review", so no standalone send is attempted here.
    expect(res.json()).toEqual({ approved: 1, skipped: 0, sent: 0, sendFailures: [] });
  });

  it("POST /ai/drafts creates from OpenRouter when body omitted", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/ai/drafts",
      payload: { prospectId: "p-1", fullName: "Ada Lovelace", companyDomain: "acme.com" },
    });
    expect(res.statusCode).toBe(201);
    expect(mockDrafts.create).toHaveBeenCalled();
  });
});

/** SP-04 — POST /ai/execute-tool with toolName: "enroll_list" and confirmed: true must
 * succeed, not 400 with tool_not_mutating (the live bug MUTATING_TOOL_NAMES was missing it). */
describe("ai routes — POST /ai/execute-tool (§8.13)", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockToolRunner.run.mockResolvedValue(JSON.stringify({ ok: true }));
    app = await buildTestApp();
  });

  it("enroll_list with confirmed: true succeeds instead of 400ing", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/ai/execute-tool",
      payload: { toolName: "enroll_list", args: { listId: "list-1", sequenceId: "seq-1", confirmed: true } },
    });

    expect(res.statusCode).toBe(200);
    expect(mockToolRunner.run).toHaveBeenCalledWith("enroll_list", {
      listId: "list-1",
      sequenceId: "seq-1",
      confirmed: true,
    });
  });

  it("create_outbound_sequence with confirmed: true still succeeds (no regression)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/ai/execute-tool",
      payload: { toolName: "create_outbound_sequence", args: { name: "Q4 outbound", steps: [], confirmed: true } },
    });
    expect(res.statusCode).toBe(200);
  });

  it("400s a tool that is not in MUTATING_TOOL_NAMES, without ever calling the runner", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/ai/execute-tool",
      payload: { toolName: "get_thread", args: { confirmed: true } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "tool_not_mutating" });
    expect(mockToolRunner.run).not.toHaveBeenCalled();
  });

  /** SP-05 — the two new mutating tools must pass this same route-level gate. The runner's own
   * preview/confirm/execute logic for these is covered in ai-workspace-tools.service.test.ts;
   * this only proves the route's MUTATING_TOOL_NAMES check doesn't 400 them. */
  it("start_enrichment_run with confirmed: true succeeds instead of 400ing", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/ai/execute-tool",
      payload: { toolName: "start_enrichment_run", args: { workbookId: "wb-1", listId: "list-1", mode: "scheduled", confirmed: true } },
    });
    expect(res.statusCode).toBe(200);
    expect(mockToolRunner.run).toHaveBeenCalledWith("start_enrichment_run", {
      workbookId: "wb-1",
      listId: "list-1",
      mode: "scheduled",
      confirmed: true,
    });
  });

  it("draft_content with confirmed: true succeeds instead of 400ing", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/ai/execute-tool",
      payload: { toolName: "draft_content", args: { prospectId: "p-1", prompt: "Follow up", confirmed: true } },
    });
    expect(res.statusCode).toBe(200);
    expect(mockToolRunner.run).toHaveBeenCalledWith("draft_content", {
      prospectId: "p-1",
      prompt: "Follow up",
      confirmed: true,
    });
  });
});

/** SP-06 — POST /ai/chat must thread an optional `persona` through to both the tool runner
 * (which narrows the tool set) and aiService.chat (which composes the system prompt) — the two
 * places persona actually does anything, per ai-copilot-personas.service.ts's decision. */
describe("ai routes — POST /ai/chat persona threading (§8.13 SP-06)", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockToolRunner.run.mockResolvedValue(JSON.stringify({ ok: true }));
    mockChat.mockResolvedValue({ reply: "Hi there", action: { type: "none" } });
    app = await buildTestApp();
  });

  it("passes persona through to createWorkspaceToolRunner and aiService.chat when given", async () => {
    const createRunnerModule = await import("../services/ai-workspace-tools.service.js");
    const res = await app.inject({
      method: "POST",
      url: "/ai/chat",
      payload: { messages: [{ role: "user", content: "hi" }], persona: "crm_data" },
    });

    expect(res.statusCode).toBe(200);
    expect(createRunnerModule.createWorkspaceToolRunner).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "ws-1",
      false,
      "skout",
      "u-1",
      false,
      "crm_data"
    );
    expect(mockChat).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "skout", persona: "crm_data" }),
      expect.anything()
    );
  });

  it("works with no persona given (undefined, backward compatible)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/ai/chat",
      payload: { messages: [{ role: "user", content: "hi" }] },
    });
    expect(res.statusCode).toBe(200);
    expect(mockChat).toHaveBeenCalledWith(expect.objectContaining({ persona: undefined }), expect.anything());
  });

  it("400s an unknown persona value", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/ai/chat",
      payload: { messages: [{ role: "user", content: "hi" }], persona: "marketing" },
    });
    expect(res.statusCode).toBe(400);
  });
});

/** §8.13 SP-13 — explain_score is read-only and never goes through the preview/confirm gate, so
 * its structured breakdown has to ride along in the chat response itself for the UI to render a
 * real card instead of only the model's prose summary. */
describe("ai routes — POST /ai/chat scoreBreakdown passthrough (§8.13 SP-13)", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockToolRunner.run.mockResolvedValue(JSON.stringify({ ok: true }));
    app = await buildTestApp();
  });

  const scoreBreakdown = {
    prospectId: "p-1",
    icp: {
      score: 72,
      band: "medium",
      version: "v3",
      source: "heuristic" as const,
      dimensions: { industry: { score: 80, matched: true, explanation: "SaaS is in target industries" } },
      reasoning: "Strong industry fit, mid seniority.",
    },
    signalStack: {
      score: 41,
      band: "warm",
      distinctSignalTypes: 2,
      reachableDecisionMaker: true,
      contributingSignals: [
        { id: "sig-1", signalType: "recent_funding", confidence: 0.8, detectedAt: "2026-01-01T00:00:00Z", weight: 1.2 },
      ],
      weights: { defaultConfidence: 0.6 },
    },
  };

  it("echoes aiService.chat's scoreBreakdown through to the response", async () => {
    mockChat.mockResolvedValue({ reply: "Here's the breakdown.", action: { type: "none" }, scoreBreakdown });

    const res = await app.inject({
      method: "POST",
      url: "/ai/chat",
      payload: { messages: [{ role: "user", content: "why does this prospect score 72" }] },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().scoreBreakdown).toEqual(scoreBreakdown);
  });

  it("omits scoreBreakdown (undefined, not a fabricated empty shape) when the turn never called explain_score", async () => {
    mockChat.mockResolvedValue({ reply: "Sure, done.", action: { type: "none" } });

    const res = await app.inject({
      method: "POST",
      url: "/ai/chat",
      payload: { messages: [{ role: "user", content: "hi" }] },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().scoreBreakdown).toBeUndefined();
  });
});
