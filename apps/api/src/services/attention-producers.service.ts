/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: contacts (read only: the CRM contact and owner linked to a prospect, to assign and title an attention item)
 *   - Owning service: apps/crm
 *   - Reason: Phase D / N2-N5 attention queue: assigns items about a prospect to the contact's owner.
 *   - Review date: 2027-03-03
 */
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedById, scopedTo } from "@skout/db";
import type { SkoutEvent } from "@skout/shared";
import { raiseAttention } from "./attention.service.js";

const { contacts, prospectScores, signals } = schema;

/** Signals that mean a deal or prospect is at risk. */
const RISK_SIGNALS = new Set(["negative_sentiment", "budget_freeze", "engagement_decay"]);
/** Prospects below this ICP score do not raise buying-signal items (noise control). */
export const BUYING_SIGNAL_MIN_SCORE = 60;

async function contactForProspect(db: Db, workspaceId: string, prospectId: string) {
  const [contact] = await db
    .select({ id: contacts.id, firstName: contacts.firstName, lastName: contacts.lastName, ownerId: contacts.ownerId })
    .from(contacts)
    .where(scopedTo(contacts, workspaceId, and(eq(contacts.sourceProspectId, prospectId), isNull(contacts.deletedAt))))
    .limit(1);
  return contact ?? null;
}

/**
 * Phase D / N2 + N3 — a new signal re-prioritises: risk signals always raise an item; buying
 * signals raise one only for prospects that already fit the ICP well, so the queue stays short.
 */
export async function attentionFromSignal(db: Db, event: SkoutEvent): Promise<"raised" | "skipped"> {
  const workspaceId = event.tenantId;
  const data = event.data as { signalId?: string; entityType?: string; entityId?: string; signalType?: string };
  if (!data.signalId || data.entityType !== "prospect" || !data.entityId || !data.signalType) return "skipped";

  const [signal] = await db.select().from(signals).where(scopedById(signals, workspaceId, data.signalId)).limit(1);
  if (!signal) return "skipped";
  const [score] = await db
    .select({ score: prospectScores.score })
    .from(prospectScores)
    .where(scopedTo(prospectScores, workspaceId, eq(prospectScores.prospectId, data.entityId)))
    .limit(1);
  const icp = score?.score ?? null;
  const contact = await contactForProspect(db, workspaceId, data.entityId);
  const name = contact ? `${contact.firstName} ${contact.lastName ?? ""}`.trim() : "A prospect";
  const label = data.signalType.replace(/_/g, " ");

  const risk = RISK_SIGNALS.has(data.signalType);
  if (!risk && (icp === null || icp < BUYING_SIGNAL_MIN_SCORE)) return "skipped";

  const raised = await raiseAttention(db, {
    workspaceId,
    assigneeUserId: contact?.ownerId ?? null,
    entityType: contact ? "contact" : "prospect",
    entityId: contact?.id ?? data.entityId,
    title: risk ? `Risk on ${name}: ${label}` : `${name} shows a buying signal: ${label}`,
    reasonCode: risk ? "risk_signal" : "buying_signal",
    detail: { signalId: signal.id, signalType: data.signalType, icpScore: icp, prospectId: data.entityId, assertion: "inferred" },
    score: risk ? 65 + (icp !== null && icp >= 70 ? 10 : 0) : 40 + Math.round((icp ?? 0) / 5),
    sourceEventId: event.id,
    dedupeKey: `${risk ? "risk" : "signal"}:${data.entityId}:${data.signalType}`,
  });
  return raised ? "raised" : "skipped";
}

/** Phase D / N5 — a hard bounce means the address on file is wrong: raise it for a person to fix. */
export async function attentionFromBounce(db: Db, workspaceId: string, prospectId: string, threadId: string) {
  const contact = await contactForProspect(db, workspaceId, prospectId);
  const name = contact ? `${contact.firstName} ${contact.lastName ?? ""}`.trim() : "A prospect";
  return raiseAttention(db, {
    workspaceId,
    assigneeUserId: contact?.ownerId ?? null,
    entityType: contact ? "contact" : "prospect",
    entityId: contact?.id ?? prospectId,
    title: `${name}'s email bounced — check the address`,
    reasonCode: "email_bounced",
    detail: { prospectId, threadId },
    score: 55,
    dedupeKey: `bounce:${prospectId}`,
  });
}

/** Phase D / N5 — a probable duplicate pair waits for a person to review the merge. */
export async function attentionFromMergeProposal(
  db: Db,
  input: { workspaceId: string; proposalId: string; entityType: string; leftEntityId: string; score: number }
) {
  return raiseAttention(db, {
    workspaceId: input.workspaceId,
    entityType: input.entityType === "company" ? "company" : "contact",
    entityId: input.leftEntityId,
    title: `Possible duplicate ${input.entityType} (match ${Math.round(input.score)}%)`,
    reasonCode: "possible_duplicate",
    detail: { proposalId: input.proposalId, score: input.score },
    score: 35,
    dedupeKey: `dup:${input.proposalId}`,
  });
}
