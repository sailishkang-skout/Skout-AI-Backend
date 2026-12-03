/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: contacts (read: the CRM contact linked to a replying prospect, by source_prospect_id), activities (insert: one email_reply timeline row per classified reply), tasks (insert: the follow-up task for a meeting request, after policy or a person's approval)
 *   - Owning service: apps/crm
 *   - Reason: Phase D / N1 conversation-to-pipeline: a reply must reach the CRM timeline and become a task within the same event consumer; a call through apps/crm per reply would add a network hop to the event bus with no change in ownership of the rows' shape.
 *   - Review date: 2027-03-03
 */
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedTo } from "@skout/db";
import type { SkoutEvent } from "@skout/shared";
import { createLogger } from "@skout/observability";
import { classifyAndRecord } from "./policy-gateway.service.js";
import { createApprovalRequest } from "./approval-requests.service.js";
import { raiseAttention } from "./attention.service.js";

const log = createLogger("conversation-pipeline");
const { activities, contacts, tasks } = schema;

/** Phase D / N1 — the Policy Gateway key for creating a follow-up task from a reply. Default: draft (Level 2). */
export const REPLY_TASK_POLICY_KEY = "reply.create_task";
export const REPLY_TASK_ACTION = "conversation.create_task";
/** Below this the tag went to manual review; nothing downstream acts on it. */
export const REPLY_ACTION_MIN_CONFIDENCE = 0.75;

const ATTENTION: Partial<Record<string, { reason: "meeting_requested" | "reply_needs_response"; score: number; title: string }>> = {
  meeting_request: { reason: "meeting_requested", score: 95, title: "asked for a meeting" },
  positive: { reason: "reply_needs_response", score: 80, title: "replied positively" },
  question: { reason: "reply_needs_response", score: 70, title: "asked a question" },
};

export interface ReplyTaskPayload extends Record<string, unknown> {
  contactId: string;
  prospectId: string;
  threadId: string;
  title: string;
  assignedTo: string | null;
  dueDate: string;
}

/** Next business day, 10:00 UTC. */
function nextBusinessDay(from: Date): Date {
  const d = new Date(from);
  d.setUTCDate(d.getUTCDate() + 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
  d.setUTCHours(10, 0, 0, 0);
  return d;
}

export async function createReplyTask(db: Db, workspaceId: string, p: ReplyTaskPayload) {
  const [task] = await db
    .insert(tasks)
    .values({
      workspaceId,
      assignedTo: p.assignedTo,
      relatedEntityType: "contact",
      relatedEntityId: p.contactId,
      title: p.title,
      type: "follow-up",
      priority: "high",
      dueDate: new Date(p.dueDate),
      prospectId: p.prospectId,
    })
    .returning({ id: tasks.id });
  return task!;
}

export type ConversationOutcome = {
  activityLogged: boolean;
  attentionRaised: boolean;
  task: "created" | "awaiting_approval" | "off" | "not_needed";
};

/**
 * Phase D / N1 (review §14, Scenario B steps 5-7) — a classified reply moves the pipeline:
 *  1. it is logged on the CRM contact's timeline (a fact, not an action — always written);
 *  2. a reply that needs a person (meeting request, positive, question) raises an attention item;
 *  3. a meeting request creates a follow-up task, governed by reply.create_task: auto creates it,
 *     draft/ask/approve raise an approval request, off does nothing.
 * Low-confidence tags (sent to manual review) only get step 1.
 */
export async function handleReplyClassified(db: Db, event: SkoutEvent): Promise<ConversationOutcome> {
  const workspaceId = event.tenantId;
  const data = event.data as { threadId?: string; prospectId?: string | null; tag?: string; confidence?: number };
  const outcome: ConversationOutcome = { activityLogged: false, attentionRaised: false, task: "not_needed" };
  if (!data.prospectId || !data.tag || !data.threadId) return outcome;

  const [contact] = await db
    .select({ id: contacts.id, firstName: contacts.firstName, lastName: contacts.lastName, ownerId: contacts.ownerId })
    .from(contacts)
    .where(scopedTo(contacts, workspaceId, and(eq(contacts.sourceProspectId, data.prospectId), isNull(contacts.deletedAt))))
    .limit(1);

  const confident = (data.confidence ?? 0) >= REPLY_ACTION_MIN_CONFIDENCE;
  const name = contact ? `${contact.firstName} ${contact.lastName ?? ""}`.trim() : "A prospect";

  if (contact) {
    await db.insert(activities).values({
      workspaceId,
      entityType: "contact",
      entityId: contact.id,
      activityType: "email_reply",
      subject: `Replied — tagged ${data.tag}${confident ? "" : " (low confidence, sent for review)"}`,
      ownerId: contact.ownerId,
      occurredAt: new Date(event.occurredAt),
    });
    outcome.activityLogged = true;
  }

  if (!confident) return outcome;

  const attention = ATTENTION[data.tag];
  if (attention) {
    const raised = await raiseAttention(db, {
      workspaceId,
      assigneeUserId: contact?.ownerId ?? null,
      entityType: contact ? "contact" : "prospect",
      entityId: contact?.id ?? data.prospectId,
      title: `${name} ${attention.title}`,
      reasonCode: attention.reason,
      detail: { threadId: data.threadId, tag: data.tag, confidence: data.confidence, prospectId: data.prospectId },
      score: attention.score,
      sourceEventId: event.id,
      dedupeKey: `reply:${data.threadId}`,
    });
    outcome.attentionRaised = Boolean(raised);
  }

  if (data.tag !== "meeting_request" || !contact) return outcome;

  const payload: ReplyTaskPayload = {
    contactId: contact.id,
    prospectId: data.prospectId,
    threadId: data.threadId,
    title: `Book the meeting ${name} asked for`,
    assignedTo: contact.ownerId,
    dueDate: nextBusinessDay(new Date(event.occurredAt)).toISOString(),
  };
  const policy = await classifyAndRecord(db, {
    workspaceId,
    actionKey: REPLY_TASK_POLICY_KEY,
    actorType: "system",
    entityType: "contact",
    entityId: contact.id,
    detail: { threadId: data.threadId, eventId: event.id },
  });
  if (policy.deniedBy === "off") {
    outcome.task = "off";
    return outcome;
  }
  if (policy.outcome === "allowed") {
    await createReplyTask(db, workspaceId, payload);
    outcome.task = "created";
    return outcome;
  }
  await createApprovalRequest(db, {
    workspaceId,
    kind: "crm_change",
    actionKey: REPLY_TASK_ACTION,
    policyKey: REPLY_TASK_POLICY_KEY,
    requestedBy: { type: "system", id: "conversation-pipeline" },
    payload,
    preview: {
      scope: `Create a high-priority task: "${payload.title}", due ${payload.dueDate.slice(0, 10)}.`,
      affectedRecordCount: 1,
      externalSideEffects: [],
      reversible: true,
    },
    rationale: `${name}'s reply was tagged meeting_request with confidence ${data.confidence}.`,
    policyDecisionId: policy.decisionId,
    requiredPermission: "crm:manage",
    correlationId: event.correlationId,
  });
  outcome.task = "awaiting_approval";
  log.debug("reply task awaiting approval", { workspaceId, threadId: data.threadId });
  return outcome;
}
