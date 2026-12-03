/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: companies, contacts, deals, activities, tasks, meetings (read only: the record, its people, open deals, recent activity, open tasks and the latest meeting, for AI context)
 *   - Owning service: apps/crm
 *   - Reason: R15 / Phase D Context Service: one tenant-scoped read path for AI features (NBA, Copilot, account briefs) instead of each feature querying its own subset.
 *   - Review date: 2027-03-03
 */
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedById, scopedTo } from "@skout/db";
import { listSignalsForEntity } from "./signal.service.js";
import { untrusted } from "./llm-gateway.js";

const {
  activities,
  companies,
  contacts,
  deals,
  inboxMessages,
  inboxThreads,
  meetings,
  prospectActivations,
  prospectScores,
  tasks,
} = schema;

/**
 * R15 (AI-native review §6.2) — one tenant-scoped way to assemble what an AI feature knows about
 * a record, instead of each feature querying its own subset (NBA had no conversation history,
 * Copilot no record context at all).
 *
 * Every fact carries where it came from and how far it can be trusted (R12):
 *  - verified: a record people or integrations wrote (CRM fields, logged activity, meetings).
 *  - inferred: something Skout computed or an AI produced (ICP score, signals, reply tags).
 *  - untrusted: third-party text (email bodies). Rendered fenced as data, never as instructions.
 */
export type FactAssertion = "verified" | "inferred" | "untrusted";

export interface ContextFact {
  kind: "entity" | "company" | "person" | "deal" | "activity" | "task" | "meeting" | "score" | "signal" | "conversation";
  text: string;
  assertion: FactAssertion;
  /** table:id the fact was read from, for provenance. */
  source: string;
  observedAt?: string;
}

export type ContextEntity =
  | { type: "contact"; id: string }
  | { type: "deal"; id: string }
  | { type: "prospect"; id: string }
  | { type: "company"; id: string };

export interface EntityContext {
  label: string;
  refs: { contactId: string | null; companyId: string | null; prospectId: string | null };
  facts: ContextFact[];
}

const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : "no date");

/** Facts about one record in one workspace. Null when the record is not in this workspace. */
export async function buildEntityContext(
  db: Db,
  input: { workspaceId: string; entity: ContextEntity; include?: { conversations?: boolean } }
): Promise<EntityContext | null> {
  const { workspaceId, entity } = input;
  if (entity.type === "company") return buildCompanyContext(db, workspaceId, entity.id, input.include?.conversations !== false);
  const facts: ContextFact[] = [];
  let label = "";
  let contactId: string | null = null;
  let companyId: string | null = null;
  let prospectId: string | null = null;

  if (entity.type === "contact") {
    const [contact] = await db.select().from(contacts).where(scopedById(contacts, workspaceId, entity.id)).limit(1);
    if (!contact) return null;
    contactId = contact.id;
    companyId = contact.companyId;
    prospectId = contact.sourceProspectId ?? null;
    label = `${contact.firstName} ${contact.lastName ?? ""}`.trim();
    facts.push({
      kind: "entity",
      assertion: "verified",
      source: `contacts:${contact.id}`,
      text: `Contact: ${label}, title: ${contact.title ?? "unknown"}, lifecycle stage: ${contact.lifecycleStage}`,
    });
  } else if (entity.type === "deal") {
    const [deal] = await db.select().from(deals).where(scopedById(deals, workspaceId, entity.id)).limit(1);
    if (!deal) return null;
    companyId = deal.companyId;
    label = deal.name;
    facts.push({
      kind: "entity",
      assertion: "verified",
      source: `deals:${deal.id}`,
      text: `Deal: ${deal.name}, status: ${deal.status}, amount: ${deal.amount ?? "unknown"} ${deal.currency ?? ""}`.trim(),
    });
  } else {
    const [activation] = await db
      .select()
      .from(prospectActivations)
      .where(scopedTo(prospectActivations, workspaceId, eq(prospectActivations.prospectId, entity.id)))
      .limit(1);
    if (!activation) return null;
    prospectId = entity.id;
    const snap = (activation.snapshot ?? {}) as Record<string, unknown>;
    const str = (k: string) => (typeof snap[k] === "string" ? (snap[k] as string) : undefined);
    label = str("fullName") ?? entity.id;
    facts.push({
      kind: "entity",
      assertion: "verified",
      source: `prospect_activations:${activation.id}`,
      observedAt: activation.updatedAt?.toISOString(),
      text: `Prospect: ${label}, title: ${str("title") ?? "unknown"}, company: ${str("companyName") ?? str("companyDomain") ?? "unknown"}${str("country") ? `, country: ${str("country")}` : ""}`,
    });
  }

  if (companyId) {
    const [company] = await db.select().from(companies).where(scopedById(companies, workspaceId, companyId)).limit(1);
    if (company) {
      facts.push({
        kind: "company",
        assertion: "verified",
        source: `companies:${company.id}`,
        text: `Company: ${company.name}${company.industry ? `, industry: ${company.industry}` : ""}`,
      });
    }
  }

  if (entity.type !== "prospect") {
    const recent = await db
      .select()
      .from(activities)
      .where(scopedTo(activities, workspaceId, eq(activities.entityType, entity.type), eq(activities.entityId, entity.id)))
      .orderBy(desc(activities.occurredAt))
      .limit(5);
    for (const a of recent) {
      facts.push({
        kind: "activity",
        assertion: "verified",
        source: `activities:${a.id}`,
        observedAt: a.occurredAt.toISOString(),
        text: `Activity [${day(a.occurredAt)}] ${a.activityType}${a.subject ? `: ${a.subject}` : ""}`,
      });
    }

    const open = await db
      .select()
      .from(tasks)
      .where(scopedTo(tasks, workspaceId, eq(tasks.relatedEntityType, entity.type), eq(tasks.relatedEntityId, entity.id), eq(tasks.status, "open")))
      .limit(5);
    for (const t of open) {
      facts.push({ kind: "task", assertion: "verified", source: `tasks:${t.id}`, text: `Open task: ${t.title} (due ${day(t.dueDate)})` });
    }
  }

  if (contactId) {
    const [meeting] = await db
      .select()
      .from(meetings)
      .where(scopedTo(meetings, workspaceId, eq(meetings.contactId, contactId)))
      .orderBy(desc(meetings.scheduledAt))
      .limit(1);
    if (meeting) {
      facts.push({
        kind: "meeting",
        assertion: "verified",
        source: `meetings:${meeting.id}`,
        observedAt: meeting.scheduledAt.toISOString(),
        text: `Most recent meeting (${day(meeting.scheduledAt)}): outcome=${meeting.outcome ?? "not set"}${meeting.summary ? `, summary: ${meeting.summary.slice(0, 500)}` : ""}`,
      });
    }
  }

  if (prospectId) {
    const [score] = await db
      .select()
      .from(prospectScores)
      .where(scopedTo(prospectScores, workspaceId, eq(prospectScores.prospectId, prospectId)))
      .limit(1);
    if (score) {
      facts.push({
        kind: "score",
        assertion: "inferred",
        source: `prospect_scores:${prospectId}`,
        text: `ICP score: ${score.score}/100${score.priority ? ` (priority: ${score.priority})` : ""}`,
      });
    }

    const signalRecords = await listSignalsForEntity(db, prospectId, { workspaceId, entityType: "prospect", limit: 20 });
    const types = [...new Set(signalRecords.map((s) => s.signalType))];
    if (types.length > 0) {
      facts.push({ kind: "signal", assertion: "inferred", source: `signals:prospect:${prospectId}`, text: `Active signals: ${types.join(", ")}` });
    }

    if (input.include?.conversations !== false) {
      facts.push(...(await conversationFacts(db, workspaceId, prospectId)));
    }
  }

  return { label, refs: { contactId, companyId, prospectId }, facts };
}

/**
 * Phase D / N4 — an account: the company record, its people, open deals, recent activity,
 * account-level signals, and its contacts' latest conversations.
 */
async function buildCompanyContext(db: Db, workspaceId: string, companyId: string, conversations: boolean): Promise<EntityContext | null> {
  const [company] = await db.select().from(companies).where(scopedById(companies, workspaceId, companyId)).limit(1);
  if (!company) return null;
  const facts: ContextFact[] = [
    {
      kind: "entity",
      assertion: "verified",
      source: `companies:${company.id}`,
      text: `Account: ${company.name}${company.domain ? ` (${company.domain})` : ""}${company.industry ? `, industry: ${company.industry}` : ""}, status: ${company.status}`,
    },
  ];

  const people = await db
    .select({ id: contacts.id, firstName: contacts.firstName, lastName: contacts.lastName, title: contacts.title, sourceProspectId: contacts.sourceProspectId })
    .from(contacts)
    .where(scopedTo(contacts, workspaceId, eq(contacts.companyId, company.id), isNull(contacts.deletedAt)))
    .limit(10);
  for (const p of people) {
    facts.push({ kind: "person", assertion: "verified", source: `contacts:${p.id}`, text: `Person: ${`${p.firstName} ${p.lastName ?? ""}`.trim()}, ${p.title ?? "title unknown"}` });
  }

  const openDeals = await db
    .select()
    .from(deals)
    .where(scopedTo(deals, workspaceId, eq(deals.companyId, company.id), eq(deals.status, "open"), isNull(deals.deletedAt)))
    .limit(5);
  for (const d of openDeals) {
    facts.push({
      kind: "deal",
      assertion: "verified",
      source: `deals:${d.id}`,
      text: `Open deal: ${d.name}, amount ${d.amount ?? "unknown"} ${d.currency ?? ""}${d.closeDate ? `, close date ${d.closeDate}` : ""}`.trim(),
    });
  }

  const recent = await db
    .select()
    .from(activities)
    .where(scopedTo(activities, workspaceId, eq(activities.entityType, "company"), eq(activities.entityId, company.id)))
    .orderBy(desc(activities.occurredAt))
    .limit(5);
  for (const a of recent) {
    facts.push({
      kind: "activity",
      assertion: "verified",
      source: `activities:${a.id}`,
      observedAt: a.occurredAt.toISOString(),
      text: `Activity [${day(a.occurredAt)}] ${a.activityType}${a.subject ? `: ${a.subject}` : ""}`,
    });
  }

  if (company.sourceProspectCompanyId) {
    const companySignals = await listSignalsForEntity(db, company.sourceProspectCompanyId, { workspaceId, entityType: "company", limit: 20 });
    const types = [...new Set(companySignals.map((s) => s.signalType))];
    if (types.length > 0) {
      facts.push({ kind: "signal", assertion: "inferred", source: `signals:company:${company.sourceProspectCompanyId}`, text: `Account signals: ${types.join(", ")}` });
    }
  }

  if (conversations) {
    for (const p of people.filter((x) => x.sourceProspectId).slice(0, 3)) {
      facts.push(...(await conversationFacts(db, workspaceId, p.sourceProspectId!)));
    }
  }

  return { label: company.name, refs: { contactId: null, companyId: company.id, prospectId: null }, facts };
}

/** The prospect's latest threads: status and tag (inferred), and the last inbound text (untrusted). */
async function conversationFacts(db: Db, workspaceId: string, prospectId: string): Promise<ContextFact[]> {
  const threads = await db
    .select()
    .from(inboxThreads)
    .where(scopedTo(inboxThreads, workspaceId, eq(inboxThreads.prospectId, prospectId)))
    .orderBy(desc(inboxThreads.lastMessageAt))
    .limit(3);
  if (threads.length === 0) return [];

  const facts: ContextFact[] = threads.map((t) => ({
    kind: "conversation" as const,
    assertion: "inferred" as const,
    source: `inbox_threads:${t.id}`,
    observedAt: t.lastMessageAt?.toISOString(),
    text: `Email thread "${t.subject}" (${day(t.lastMessageAt)}): status ${t.status}${t.replyTag ? `, reply tagged ${t.replyTag}` : ""}`,
  }));

  const [lastInbound] = await db
    .select({ id: inboxMessages.id, bodyText: inboxMessages.bodyText, sentAt: inboxMessages.sentAt })
    .from(inboxMessages)
    .where(and(inArray(inboxMessages.threadId, threads.map((t) => t.id)), eq(inboxMessages.direction, "inbound")))
    .orderBy(desc(inboxMessages.sentAt))
    .limit(1);
  if (lastInbound?.bodyText) {
    facts.push({
      kind: "conversation",
      assertion: "untrusted",
      source: `inbox_messages:${lastInbound.id}`,
      observedAt: lastInbound.sentAt.toISOString(),
      text: `Their last reply (${day(lastInbound.sentAt)}): ${lastInbound.bodyText.slice(0, 600)}`,
    });
  }
  return facts;
}

const ORDER: ContextFact["kind"][] = ["entity", "company", "score", "signal", "conversation", "meeting", "activity", "task"];

/**
 * Renders facts for a prompt within `maxChars`: most important kinds first, each line labelled
 * with how far it can be trusted, third-party text fenced as data. Facts that do not fit are dropped.
 */
export function renderContext(facts: ContextFact[], maxChars = 4_000): string {
  const sorted = [...facts].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  const lines: string[] = [];
  let used = 0;
  for (const f of sorted) {
    const line = f.assertion === "untrusted" ? untrusted(f.text, 800) : `[${f.assertion}] ${f.text}`;
    if (used + line.length + 1 > maxChars) continue;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n");
}
