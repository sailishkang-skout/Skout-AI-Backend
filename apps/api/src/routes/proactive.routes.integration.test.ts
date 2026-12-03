/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: companies, contacts, tasks
 *   - Owning service: apps/crm
 *   - Reason: Phase D route test fixtures: an account and contact to brief, and the task an approved reply creates.
 *   - Review date: 2027-03-03
 */
/** Phase D — attention, account brief and reply-task approval through their routes, on Postgres. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";

const llmJson = vi.fn();
vi.mock("../services/llm-gateway.js", async () => {
  const actual = await vi.importActual<typeof import("../services/llm-gateway.js")>("../services/llm-gateway.js");
  return { ...actual, llmJson: (...a: unknown[]) => llmJson(...a) };
});

const { attentionRoutes } = await import("./attention.routes.js");
const { accountBriefRoutes } = await import("./account-brief.routes.js");
const { approvalRoutes } = await import("./approvals.routes.js");
const { raiseAttention } = await import("../services/attention.service.js");
const { handleReplyClassified } = await import("../services/conversation-pipeline.service.js");

const base = loadEnv();
const { db, sql } = createDb(base.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");

describe("Phase D routes", () => {
  let ws: string;
  let rep: string;
  let companyId: string;
  let contactId: string;
  const prospectId = `pdr-${Date.now()}`;
  let app: FastifyInstance;
  let config = { ...base, RBAC_ENFORCEMENT_ENABLED: false, OPENROUTER_API_KEY: "test-key" };

  beforeAll(async () => {
    const [w] = await db.insert(schema.workspaces).values({ name: `PD routes ${Date.now()}`, slug: `pd-routes-${Date.now()}` }).returning();
    ws = w!.id;
    const [u] = await db.insert(schema.users).values({ email: `pd-rep-${Date.now()}@example.test` }).returning();
    rep = u!.id;
    const [c] = await db.insert(schema.companies).values({ workspaceId: ws, name: "Acme", domain: "acme.example", industry: "SaaS" }).returning();
    companyId = c!.id;
    const [p] = await db
      .insert(schema.contacts)
      .values({ workspaceId: ws, companyId, firstName: "Ada", lastName: "Lovelace", title: "VP Sales", ownerId: rep, sourceProspectId: prospectId })
      .returning();
    contactId = p!.id;

    app = Fastify();
    app.decorate("db", db);
    app.decorate("config", config);
    app.addHook("onRequest", async (req) => {
      Object.assign(req, { workspaceId: ws, userId: rep, role: "member" });
    });
    await app.register(attentionRoutes);
    await app.register(accountBriefRoutes);
    await app.register(approvalRoutes);
  });

  afterAll(async () => {
    await app.close();
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await db.delete(schema.users).where(eq(schema.users.id, rep));
    await sql.end();
  });

  it("lists attention and resolves an item once", async () => {
    const item = await raiseAttention(db, { workspaceId: ws, entityType: "contact", entityId: contactId, title: "Look", reasonCode: "buying_signal", score: 50, dedupeKey: "route-1" });
    expect((await app.inject({ method: "GET", url: "/attention" })).json().data.map((i: { id: string }) => i.id)).toContain(item!.id);
    expect((await app.inject({ method: "POST", url: `/attention/${item!.id}/done` })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/attention/${item!.id}/done` })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/attention/${item!.id}/explode` })).statusCode).toBe(400);
  });

  it("generates an account brief that cites facts, caches it, and drops claims citing facts that do not exist", async () => {
    llmJson.mockResolvedValueOnce({
      summary: "Acme is a SaaS account with an open expansion deal.",
      whatChanged: [{ text: "Open deal in progress", sources: [1] }],
      risks: [{ text: "Invented risk", sources: [999] }],
      nextSteps: [{ text: "Talk to Ada", sources: [2] }],
    });
    const first = (await app.inject({ method: "GET", url: `/accounts/${companyId}/brief` })).json().data;
    expect(first).toMatchObject({ label: "Acme", assertion: "inferred", cached: false });
    expect(first.facts[0]).toMatchObject({ n: 1, assertion: "verified", text: expect.stringContaining("Account: Acme") });
    expect(first.brief.risks).toEqual([]);
    expect(first.brief.nextSteps).toEqual([{ text: "Talk to Ada", sources: [2] }]);

    const second = (await app.inject({ method: "GET", url: `/accounts/${companyId}/brief` })).json().data;
    expect(second.cached).toBe(true);
    expect(llmJson).toHaveBeenCalledTimes(1);
    expect(llmJson.mock.calls[0]![0]).toMatchObject({ purpose: "account_brief", workspaceId: ws });
  });

  it("returns 404 for an account in another workspace", async () => {
    expect((await app.inject({ method: "GET", url: `/accounts/${crypto.randomUUID()}/brief` })).statusCode).toBe(404);
  });

  it("a meeting-request reply's task is created when approved from the inbox", async () => {
    const threadId = crypto.randomUUID();
    await handleReplyClassified(db, {
      id: crypto.randomUUID(),
      type: "reply.classified",
      version: "1",
      tenantId: ws,
      aggregateId: threadId,
      correlationId: threadId,
      occurredAt: new Date().toISOString(),
      data: { threadId, prospectId, tag: "meeting_request", confidence: 0.9 },
    });
    const inbox = (await app.inject({ method: "GET", url: "/approval-inbox" })).json().data;
    const req = inbox.requests.find((r: { actionKey: string }) => r.actionKey === "conversation.create_task");
    expect(req).toBeDefined();
    const approved = await app.inject({ method: "POST", url: `/approval-requests/${req.id}/approve`, payload: {} });
    expect(approved.statusCode, approved.body).toBe(200);
    const created = await db.select().from(schema.tasks).where(eq(schema.tasks.workspaceId, ws));
    expect(created.some((t) => t.relatedEntityId === contactId && t.title.includes("Book the meeting"))).toBe(true);
  });
});
