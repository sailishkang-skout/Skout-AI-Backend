/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: contacts, activities, tasks
 *   - Owning service: apps/crm
 *   - Reason: Phase D test fixtures and assertions: a contact linked to a prospect; the timeline row and task the pipeline writes.
 *   - Review date: 2027-03-03
 */
/**
 * Phase D (review §14) against Postgres: N1 conversation-to-pipeline, N2 attention queue
 * (dedupe, suppression, assignment), N3 signal re-prioritisation, N5 data-quality items.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, schema } from "@skout/db";
import { and, eq } from "drizzle-orm";
import type { SkoutEvent } from "@skout/shared";
import { loadEnv } from "../config/env.js";
import { handleReplyClassified, REPLY_TASK_ACTION } from "./conversation-pipeline.service.js";
import { listAttention, raiseAttention, resolveAttention } from "./attention.service.js";
import { attentionFromSignal, attentionFromBounce } from "./attention-producers.service.js";
import { upsertActionMode } from "./policy-gateway.service.js";
import { recordSignal } from "./signal.service.js";

const config = loadEnv();
const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");
const { activities, approvalRequests, attentionItems, contacts, prospectScores, tasks, users, workspaces } = schema;

let ws: string;
let owner: string;
let contactId: string;
const prospectId = `pd-prospect-${Date.now()}`;

function replyEvent(tag: string, confidence: number, threadId = crypto.randomUUID()): SkoutEvent {
  const id = crypto.randomUUID();
  return {
    id,
    type: "reply.classified",
    version: "1",
    tenantId: ws,
    aggregateId: threadId,
    correlationId: id,
    occurredAt: new Date().toISOString(),
    data: { workspaceId: ws, threadId, prospectId, tag, confidence },
    actor: { type: "ai", id: "reply-tagger" },
  };
}

beforeAll(async () => {
  const [w] = await db.insert(workspaces).values({ name: `Proactive ${Date.now()}`, slug: `proactive-${Date.now()}` }).returning();
  ws = w!.id;
  const [u] = await db.insert(users).values({ email: `rep-${Date.now()}@example.test` }).returning();
  owner = u!.id;
  const [c] = await db
    .insert(contacts)
    .values({ workspaceId: ws, firstName: "Ada", lastName: "Lovelace", ownerId: owner, sourceProspectId: prospectId })
    .returning();
  contactId = c!.id;
});

afterAll(async () => {
  await db.delete(schema.signals).where(eq(schema.signals.entityId, prospectId));
  await db.delete(prospectScores).where(eq(prospectScores.prospectId, prospectId));
  await db.delete(workspaces).where(eq(workspaces.id, ws));
  await db.delete(users).where(eq(users.id, owner));
  await sql.end();
});

beforeEach(async () => {
  await db.delete(attentionItems).where(eq(attentionItems.workspaceId, ws));
  await db.delete(approvalRequests).where(eq(approvalRequests.workspaceId, ws));
  await db.delete(tasks).where(eq(tasks.workspaceId, ws));
});

describe("N1 — conversation to pipeline", () => {
  it("logs the reply on the CRM timeline, raises attention, and by default asks to approve the task", async () => {
    const out = await handleReplyClassified(db, replyEvent("meeting_request", 0.92));
    expect(out).toEqual({ activityLogged: true, attentionRaised: true, task: "awaiting_approval" });

    const logged = await db.select().from(activities).where(and(eq(activities.workspaceId, ws), eq(activities.entityId, contactId)));
    expect(logged.some((a) => a.activityType === "email_reply" && a.subject?.includes("meeting_request"))).toBe(true);

    const [item] = await listAttention(db, ws, owner);
    expect(item).toMatchObject({ reasonCode: "meeting_requested", score: 95, entityType: "contact", entityId: contactId, assigneeUserId: owner });

    const [req] = await db.select().from(approvalRequests).where(eq(approvalRequests.workspaceId, ws));
    expect(req).toMatchObject({ actionKey: REPLY_TASK_ACTION, policyKey: "reply.create_task", status: "pending", kind: "crm_change" });
    expect(await db.select().from(tasks).where(eq(tasks.workspaceId, ws))).toHaveLength(0);
  });

  it("creates the task directly when the workspace set reply.create_task to auto", async () => {
    await upsertActionMode(db, ws, "reply.create_task", "auto");
    try {
      expect((await handleReplyClassified(db, replyEvent("meeting_request", 0.9))).task).toBe("created");
      const [task] = await db.select().from(tasks).where(eq(tasks.workspaceId, ws));
      expect(task).toMatchObject({ relatedEntityId: contactId, assignedTo: owner, priority: "high", type: "follow-up", prospectId });
    } finally {
      await upsertActionMode(db, ws, "reply.create_task", "draft");
    }
  });

  it("does nothing but log when the tag is low confidence, and nothing at all for the task at Level 0", async () => {
    expect(await handleReplyClassified(db, replyEvent("meeting_request", 0.4))).toEqual({ activityLogged: true, attentionRaised: false, task: "not_needed" });
    await upsertActionMode(db, ws, "reply.create_task", "off");
    try {
      expect((await handleReplyClassified(db, replyEvent("meeting_request", 0.95))).task).toBe("off");
      expect(await db.select().from(approvalRequests).where(eq(approvalRequests.workspaceId, ws))).toHaveLength(0);
    } finally {
      await upsertActionMode(db, ws, "reply.create_task", "draft");
    }
  });
});

describe("N2 — attention queue", () => {
  const base = () => ({ workspaceId: ws, entityType: "contact" as const, entityId: contactId, title: "t", reasonCode: "buying_signal" as const });

  it("raises one open item per dedupe key and keeps the higher score", async () => {
    await raiseAttention(db, { ...base(), score: 40, dedupeKey: "k1" });
    await raiseAttention(db, { ...base(), score: 70, dedupeKey: "k1" });
    await raiseAttention(db, { ...base(), score: 50, dedupeKey: "k1" });
    const items = await db.select().from(attentionItems).where(eq(attentionItems.workspaceId, ws));
    expect(items).toHaveLength(1);
    expect(items[0]!.score).toBe(70);
  });

  it("does not raise again what a person dismissed, but does after it was done", async () => {
    const item = await raiseAttention(db, { ...base(), score: 40, dedupeKey: "k2" });
    await resolveAttention(db, { workspaceId: ws, id: item!.id, userId: owner, action: "dismiss" });
    expect(await raiseAttention(db, { ...base(), score: 90, dedupeKey: "k2" })).toBeNull();

    const other = await raiseAttention(db, { ...base(), score: 40, dedupeKey: "k3" });
    await resolveAttention(db, { workspaceId: ws, id: other!.id, userId: owner, action: "done" });
    expect(await raiseAttention(db, { ...base(), score: 40, dedupeKey: "k3" })).not.toBeNull();
  });

  it("orders by score, hides snoozed items until their time, and shows others' items only if unassigned", async () => {
    await raiseAttention(db, { ...base(), score: 30, dedupeKey: "low" });
    const high = await raiseAttention(db, { ...base(), score: 90, dedupeKey: "high" });
    await raiseAttention(db, { ...base(), score: 99, dedupeKey: "someone-else", assigneeUserId: crypto.randomUUID() }).catch(() => null);
    expect((await listAttention(db, ws, owner)).map((i) => i.dedupeKey)).toEqual(["high", "low"]);
    await resolveAttention(db, { workspaceId: ws, id: high!.id, userId: owner, action: "snooze", snoozeUntil: new Date(Date.now() + 60_000) });
    expect((await listAttention(db, ws, owner)).map((i) => i.dedupeKey)).toEqual(["low"]);
  });
});

describe("N3/N5 — signals, bounces", () => {
  async function signalEvent(signalType: string): Promise<SkoutEvent> {
    const s = await recordSignal(db, { workspaceId: ws, entityType: "prospect", entityId: prospectId, signalType });
    const id = crypto.randomUUID();
    return {
      id,
      type: "signal.detected",
      version: "1",
      tenantId: ws,
      aggregateId: prospectId,
      correlationId: id,
      occurredAt: new Date().toISOString(),
      data: { workspaceId: ws, signalId: s.id, entityType: "prospect", entityId: prospectId, signalType },
    };
  }

  it("a buying signal raises an item only for a strong ICP fit; a risk signal always does", async () => {
    await db.delete(prospectScores).where(eq(prospectScores.prospectId, prospectId));
    expect(await attentionFromSignal(db, await signalEvent("recent_funding"))).toBe("skipped");
    expect(await attentionFromSignal(db, await signalEvent("budget_freeze"))).toBe("raised");

    await db.insert(prospectScores).values({ workspaceId: ws, prospectId, score: 80, painPoints: [], scoredAt: new Date() });
    expect(await attentionFromSignal(db, await signalEvent("recent_funding"))).toBe("raised");
    const reasons = (await listAttention(db, ws, owner)).map((i) => i.reasonCode).sort();
    expect(reasons).toEqual(["buying_signal", "risk_signal"]);
  });

  it("a hard bounce asks a person to fix the address", async () => {
    await attentionFromBounce(db, ws, prospectId, crypto.randomUUID());
    const [item] = await listAttention(db, ws, owner);
    expect(item).toMatchObject({ reasonCode: "email_bounced", entityId: contactId });
  });
});
