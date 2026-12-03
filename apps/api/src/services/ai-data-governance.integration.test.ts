/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: contacts, companies (test fixtures)
 *   - Owning service: apps/crm
 *   - Reason: Phase F AI erasure test.
 *   - Review date: 2027-03-03
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { eraseFromAiRecords, sweepAiRetention } from "./ai-data-governance.service.js";
import { createApprovalRequest } from "./approval-requests.service.js";
import { raiseAttention } from "./attention.service.js";
import { recordSignal } from "./signal.service.js";

/** Phase F — erasure removes the AI layer's records about a person, and only theirs. */
const config = loadEnv();
const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");

describe("AI data governance", () => {
  let ws: string;
  const erased = `erase-${Date.now()}`;
  const kept = `keep-${Date.now()}`;
  let companyId: string;
  let contactId: string;

  beforeAll(async () => {
    const [w] = await db.insert(schema.workspaces).values({ name: `Gov ${Date.now()}`, slug: `gov-${Date.now()}` }).returning();
    ws = w!.id;
    const [c] = await db.insert(schema.companies).values({ workspaceId: ws, name: "Acme" }).returning();
    companyId = c!.id;
    const [p] = await db.insert(schema.contacts).values({ workspaceId: ws, companyId, firstName: "Ada", sourceProspectId: erased }).returning();
    contactId = p!.id;

    for (const id of [erased, kept]) {
      await recordSignal(db, { workspaceId: ws, entityType: "prospect", entityId: id, signalType: "negative_sentiment", reason: `reply from ${id}` });
      await raiseAttention(db, { workspaceId: ws, entityType: "prospect", entityId: id, title: "t", reasonCode: "risk_signal", score: 50, dedupeKey: `k-${id}` });
      await createApprovalRequest(db, { workspaceId: ws, kind: "content", actionKey: "copilot.draft_content", policyKey: "dexter.chat_write", requestedBy: { type: "agent", id: "x" }, payload: { prospectId: id, prompt: "hi" }, preview: {} });
      await db.insert(schema.skoutEvents).values({ id: crypto.randomUUID(), workspaceId: ws, type: "reply.classified", aggregateId: "t", correlationId: "c", data: { prospectId: id }, occurredAt: new Date() });
    }
    await raiseAttention(db, { workspaceId: ws, entityType: "contact", entityId: contactId, title: "t", reasonCode: "meeting_requested", score: 90, dedupeKey: "contact-item" });
    await db.insert(schema.accountBriefs).values({ workspaceId: ws, companyId, brief: { summary: "Ada said..." }, sourceHash: "h" });
  });

  afterAll(async () => {
    await db.delete(schema.signals).where(eq(schema.signals.workspaceId, ws));
    await db.delete(schema.contacts).where(eq(schema.contacts.workspaceId, ws));
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await sql.end();
  });

  it("erases the person's signals, attention items, approvals, events and their account's brief — nobody else's", async () => {
    const counts = await eraseFromAiRecords(db, ws, { emails: [], prospectIds: [erased] });
    expect(counts).toEqual({ signals: 1, attentionItems: 2, approvalRequests: 1, events: 1, accountBriefs: 1 });

    const left = async <T extends { workspaceId: unknown }>(table: T) => (await db.select().from(table as never).where(eq((table as never as { workspaceId: never }).workspaceId, ws as never))).length;
    expect(await left(schema.signals)).toBe(1);
    expect(await left(schema.attentionItems)).toBe(1);
    expect(await left(schema.approvalRequests)).toBe(1);
    expect(await left(schema.skoutEvents)).toBe(1);
    expect(JSON.stringify(await db.select().from(schema.signals).where(eq(schema.signals.workspaceId, ws)))).not.toContain(erased);
  });

  it("the retention sweep removes settled items past their window and keeps open ones", async () => {
    const [old] = await db
      .insert(schema.attentionItems)
      .values({ workspaceId: ws, entityType: "prospect", entityId: "o", title: "old", reasonCode: "risk_signal", score: 1, dedupeKey: "old", status: "done", resolvedAt: new Date("2020-01-01") })
      .returning();
    const out = await sweepAiRetention(db);
    expect(out.attentionItems).toBeGreaterThanOrEqual(1);
    expect(await db.select().from(schema.attentionItems).where(eq(schema.attentionItems.id, old!.id))).toHaveLength(0);
    expect((await db.select().from(schema.attentionItems).where(eq(schema.attentionItems.workspaceId, ws))).length).toBe(1);
  });
});
