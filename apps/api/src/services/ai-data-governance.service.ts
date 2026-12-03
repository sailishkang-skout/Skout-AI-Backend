/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: contacts (read only: the CRM contacts and accounts linked to an
 *     erased person's prospect ids, so the AI records about them can be found)
 *   - Owning service: apps/crm
 *   - Reason: Phase F data governance: an erasure (DSAR) must also remove AI records about the person,
 *     inside the same transaction as the rest of the erasure.
 *   - Review date: 2027-03-03
 */
import { and, eq, inArray, isNotNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema } from "@skout/db";

const { accountBriefs, approvalRequests, attentionItems, contacts, llmCalls, signals, skoutEvents } = schema;

export interface AiErasureCounts {
  signals: number;
  attentionItems: number;
  approvalRequests: number;
  events: number;
  accountBriefs: number;
}

const json = (values: string[]) => sql`(SELECT x FROM jsonb_array_elements_text(${JSON.stringify(values)}::text::jsonb) AS x)`;

/**
 * Phase F / review §10.3 — erasure (DSAR) for what the AI layer stored about a person: signals
 * (their reasons can quote replies), attention items, approval requests whose payload names them,
 * spine events about them, and account briefs that may summarise them (regenerated without them).
 * llm_calls hold no personal data. Runs inside the erasure's transaction.
 */
export async function eraseFromAiRecords(
  db: Db,
  workspaceId: string,
  subject: { emails: string[]; prospectIds: string[] }
): Promise<AiErasureCounts> {
  const counts: AiErasureCounts = { signals: 0, attentionItems: 0, approvalRequests: 0, events: 0, accountBriefs: 0 };
  const ids = subject.prospectIds;
  const emails = subject.emails.map((e) => e.toLowerCase());
  if (ids.length === 0 && emails.length === 0) return counts;

  const linked = ids.length
    ? await db
        .select({ id: contacts.id, companyId: contacts.companyId })
        .from(contacts)
        .where(and(eq(contacts.workspaceId, workspaceId), inArray(contacts.sourceProspectId, ids)))
    : [];
  const contactIds = linked.map((c) => c.id);
  const companyIds = [...new Set(linked.map((c) => c.companyId).filter((x): x is string => Boolean(x)))];

  if (ids.length) {
    counts.signals = (
      await db.delete(signals).where(and(eq(signals.workspaceId, workspaceId), inArray(signals.entityId, ids))).returning({ id: signals.id })
    ).length;
  }

  const attentionMatch: SQL[] = [];
  if (ids.length) attentionMatch.push(inArray(attentionItems.entityId, ids), sql`${attentionItems.detail}->>'prospectId' in ${json(ids)}`);
  if (contactIds.length) attentionMatch.push(inArray(attentionItems.entityId, contactIds));
  if (attentionMatch.length) {
    counts.attentionItems = (
      await db.delete(attentionItems).where(and(eq(attentionItems.workspaceId, workspaceId), or(...attentionMatch))).returning({ id: attentionItems.id })
    ).length;
  }

  const approvalMatch: SQL[] = [];
  if (ids.length) approvalMatch.push(sql`${approvalRequests.payload}->>'prospectId' in ${json(ids)}`);
  if (contactIds.length) approvalMatch.push(sql`${approvalRequests.payload}->>'contactId' in ${json(contactIds)}`);
  for (const e of emails) approvalMatch.push(sql`strpos(lower(${approvalRequests.payload}::text), ${JSON.stringify(e)}) > 0`);
  if (approvalMatch.length) {
    counts.approvalRequests = (
      await db.delete(approvalRequests).where(and(eq(approvalRequests.workspaceId, workspaceId), or(...approvalMatch))).returning({ id: approvalRequests.id })
    ).length;
  }

  if (ids.length) {
    counts.events = (
      await db
        .delete(skoutEvents)
        .where(and(eq(skoutEvents.workspaceId, workspaceId), or(inArray(skoutEvents.aggregateId, ids), sql`${skoutEvents.data}->>'prospectId' in ${json(ids)}`)))
        .returning({ id: skoutEvents.id })
    ).length;
  }

  if (companyIds.length) {
    counts.accountBriefs = (
      await db
        .delete(accountBriefs)
        .where(and(eq(accountBriefs.workspaceId, workspaceId), inArray(accountBriefs.companyId, companyIds)))
        .returning({ id: accountBriefs.id })
    ).length;
  }
  return counts;
}

/** How long AI records are kept once they are settled. */
export const AI_RETENTION_DAYS = {
  /** Done or dismissed attention items (dismissals suppress re-raising for 14 days, so keep longer). */
  resolvedAttention: 90,
  /** Decided, expired or failed approval requests; the audit log keeps the decision itself. */
  settledApprovals: 180,
  /** Published spine events (the support timeline); dead-lettered ones are kept for replay. */
  publishedEvents: 400,
  /** LLM metering rows (no personal data; kept for cost history). */
  llmCalls: 400,
} as const;

/** Phase F — daily: delete settled AI records past their retention. All workspaces. */
export async function sweepAiRetention(db: Db, now = new Date()) {
  const ago = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const attention = await db
    .delete(attentionItems)
    .where(and(inArray(attentionItems.status, ["done", "dismissed"]), lt(attentionItems.resolvedAt, ago(AI_RETENTION_DAYS.resolvedAttention))))
    .returning({ id: attentionItems.id });
  const approvals = await db
    .delete(approvalRequests)
    .where(and(inArray(approvalRequests.status, ["executed", "failed", "rejected", "expired"]), lt(approvalRequests.createdAt, ago(AI_RETENTION_DAYS.settledApprovals))))
    .returning({ id: approvalRequests.id });
  const events = await db
    .delete(skoutEvents)
    .where(and(isNotNull(skoutEvents.publishedAt), lt(skoutEvents.createdAt, ago(AI_RETENTION_DAYS.publishedEvents))))
    .returning({ id: skoutEvents.id });
  const calls = await db.delete(llmCalls).where(lt(llmCalls.createdAt, ago(AI_RETENTION_DAYS.llmCalls))).returning({ id: llmCalls.id });
  return { attentionItems: attention.length, approvalRequests: approvals.length, events: events.length, llmCalls: calls.length };
}
