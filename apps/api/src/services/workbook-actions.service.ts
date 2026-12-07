import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { schema, scopedById, scopedTo, type Db } from "@skout/db";
import { referencedValue, type FormulaCell } from "@skout/shared";
import { createLogger } from "@skout/observability";
import type { Env } from "../config/env.js";
import { openSearchConfigFromEnv } from "../lib/opensearch-config.js";
import { isRedisAvailable } from "../lib/redis.js";
import { enqueueSequenceAdvanceJob } from "../workers/sequence-enrollment.queue.js";
import { ListService } from "./list.service.js";
import { SequenceService } from "./sequence.service.js";
import { dispatchWebhookEvent } from "./webhook.service.js";
import { CAN_CONTACT_MESSAGE, canContact, findOptedOut, outreachBlocks, type CanContactBlock } from "./cops-can-contact.js";
import { subscriptionAccessBlock } from "./cops-subscription-access.js";
import { batchedLookup, createProspect, directLookup, normalizedEmail, resolvePerson, type PersonIdentity, type PersonLookup, type ResolvedPerson } from "./workbook-person.service.js";
import { webhookAction, webhookInputs, type WebhookSettings } from "./workbook-webhook-action.service.js";
import { crmPushAction } from "./workbook-crm-push.service.js";
import { suggestInputs } from "./workbook-inputs.js";
import type { ActionOperation, ColumnShape } from "./workbook-v2-column-config.js";
import { WorkbookV2Error } from "./workbook-v2.service.js";

/**
 * What action columns do, one row at a time (WB2-062 to WB2-064; Workbooks PRD ACT-1 to ACT-3, ACT-5). Actions are
 * free: they reserve and charge nothing. Each uses the service the rest of Skout uses for the same thing, and each is
 * safe to repeat: whatever a retry finds already done is not done again.
 */
const { sequences, sequenceSteps, sequenceEnrollments, lists, listMembers, workbookRows, auditLogs } = schema;
const log = createLogger("workbook-actions");

export interface ActionRow {
  rowId: number;
  prospectId: string | null;
  crmRef: Record<string, unknown> | null;
}

export interface ActionContext {
  config: Env;
  workspaceId: string;
  workbookId: string;
  columnId: string;
  runId: string;
  /** Who started the run. */
  userId: string;
  /** What `check` said the run was started against. */
  binding?: string;
}

/** The values an action reads from one row, taken before anything is done. */
export type ActionInputs = Record<string, string>;

export type ActionResult =
  /** Done. `value` is what the cell says; `details` hold ids the browser may see. */
  | { outcome: "done"; value: string; details: Record<string, string> }
  | { outcome: "skipped"; code: string }
  | { outcome: "error"; code: string }
  /** Nothing is known to have been done; try this row again later. */
  | { outcome: "retry"; code: string; afterMs?: number }
  /** Nothing more can be done until a person fixes something. */
  | { outcome: "pause"; reason: string };

/** Lets an action that can't be undone make sure a row is only tried again when it is safe to. */
export interface Attempt {
  /** Notes that the row's request is about to leave; false when one may already have. */
  begin(): Promise<boolean>;
  /** The request certainly did not arrive, so the row may be tried again. */
  release(): Promise<void>;
}

export interface Action {
  /**
   * What a start must find in order, or throws saying what isn't. `target` names what will be acted on; `binding`
   * is whatever else a confirmation must stay tied to, such as which CRM account is connected.
   */
  check(db: Db): Promise<{ target: string; binding: string }>;
  /**
   * Which of these rows would be skipped, and why, as things stand: the same rules `execute` applies, asked without
   * doing anything, so that a preview counts what will happen (WB2-066). Call it with rows in workbook order, on one
   * instance: a later row holding the same person as an earlier one is counted as the duplicate it will be.
   */
  assess(db: Db, rows: Array<{ row: ActionRow; inputs: ActionInputs }>): Promise<Map<number, string>>;
  /**
   * Does the action for one row. `claim` runs `work` in a transaction that also records the row as done, so the two
   * happen together or not at all; an action that writes only to this database uses it and needs no other safeguard.
   */
  execute(db: Db, row: ActionRow, inputs: ActionInputs, commit: Commit, attempt: Attempt): Promise<ActionResult | "committed">;
  /** For a row a preview already counted as skipped: anything worth noting about it. Does nothing outside the workbook. */
  skipped?(db: Db, row: ActionRow, inputs: ActionInputs, code: string): Promise<void>;
}

/** Runs `work` and records its result for the row in one transaction. */
export type Commit = (work: (tx: Db) => Promise<ActionResult>) => Promise<void>;

type Mapping = Partial<Record<string, { columnId: string; field?: string }>>;
interface Settings {
  emailColumn?: { columnId: string; field?: string };
  sequenceId?: string;
  listId?: string;
  inputs?: Mapping;
  mapping?: Array<{ crmField: string; columnId: string; field?: string }>;
  provider?: string;
  object?: "contact" | "company";
}

/**
 * The person-identifying columns of an action: those chosen, else those whose names and types say what they hold. With
 * no email among the inputs, the workbook's own Find work email column, if it has exactly one, gives the email: the
 * addresses a run found are what the action is usually for (WB2-074).
 */
export function personColumns(config: Record<string, unknown>, columns: ReadonlyArray<ColumnShape>): Mapping {
  const chosen = (config as Settings).inputs;
  if (chosen && Object.keys(chosen).length) return chosen;
  const suggested: Mapping = { ...suggestInputs("find_email", columns).inputs, ...suggestInputs("company_data", columns).inputs, ...suggestInputs("verify_email", columns).inputs, ...suggestInputs("linkedin_profile", columns).inputs };
  const found = columns.filter((c) => c.type === "enrichment" && c.operation === "find_email");
  if (!suggested.email && found.length === 1) suggested.email = { columnId: found[0]!.id };
  return suggested;
}

/** Every column an action reads. */
export function actionReads(operation: ActionOperation, config: Record<string, unknown>, columns: ReadonlyArray<ColumnShape>): string[] {
  const s = config as Settings;
  const refs =
    operation === "add_to_sequence" ? [s.emailColumn, ...Object.values(personColumns(config, columns))]
    : operation === "add_to_list" ? Object.values(personColumns(config, columns))
    : operation === "send_to_webhook" ? (config as unknown as WebhookSettings).columns
    : (s.mapping ?? []);
  return [...new Set(refs.flatMap((r) => (r ? [r.columnId] : [])))];
}

const text = (cells: ReadonlyMap<string, FormulaCell>, ref?: { columnId: string; field?: string }): string | undefined => {
  if (!ref) return undefined;
  const value = referencedValue(cells.get(ref.columnId), ref.field);
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value).trim() || undefined : undefined;
};

/** A row's inputs for an action, or the code saying what it lacks. */
export function actionInputs(
  operation: ActionOperation,
  config: Record<string, unknown>,
  columns: ReadonlyArray<ColumnShape>,
  cells: ReadonlyMap<string, FormulaCell>,
  row: ActionRow
): { ok: true; inputs: ActionInputs } | { ok: false; code: string } {
  const s = config as Settings;
  const inputs: ActionInputs = {};
  if (operation === "send_to_webhook") {
    const chosen = webhookInputs(config as unknown as WebhookSettings, cells);
    return chosen ? { ok: true, inputs: chosen } : { ok: false, code: "needs_webhook_value" };
  }
  if (operation === "push_to_crm") {
    for (const m of s.mapping ?? []) {
      const value = text(cells, m);
      if (value !== undefined) inputs[m.crmField] = value;
    }
    const sourced = row.crmRef?.provider === s.provider && row.crmRef?.object === s.object;
    // Pipedrive has no domain field: its organisations are found by name.
    const key = s.object === "company" ? (s.provider === "pipedrive" ? "name" : "domain") : "email";
    if (sourced || inputs[key]) return { ok: true, inputs };
    return { ok: false, code: key === "name" ? "needs_match_name" : "needs_match_key" };
  }
  const mapping = personColumns(config, columns);
  const first = text(cells, mapping.firstName);
  const last = text(cells, mapping.lastName);
  const found: Record<string, string | undefined> = {
    email: text(cells, operation === "add_to_sequence" ? s.emailColumn : mapping.email),
    linkedinUrl: text(cells, mapping.linkedinUrl),
    fullName: text(cells, mapping.fullName) ?? ([first, last].filter(Boolean).join(" ") || undefined),
    companyName: text(cells, mapping.companyName),
    companyDomain: text(cells, mapping.companyDomain),
  };
  for (const [key, value] of Object.entries(found)) if (value) inputs[key] = value;
  if (operation === "add_to_sequence") return inputs.email ? { ok: true, inputs } : { ok: false, code: "needs_email" };
  return row.prospectId || inputs.email || inputs.linkedinUrl ? { ok: true, inputs } : { ok: false, code: "needs_identity" };
}

/**
 * A mark of what a row says that decides what an action does with it. The prospect a row is linked to is left out: an
 * action links a row to the person it already describes, which changes nothing that was confirmed.
 */
export const rowMark = (row: ActionRow, inputs: ActionInputs): string =>
  createHash("sha256")
    .update(JSON.stringify([row.crmRef ? [row.crmRef.provider, row.crmRef.object, row.crmRef.id, row.crmRef.accountId] : null, Object.entries(inputs).sort(([a], [b]) => a.localeCompare(b))]))
    .digest("hex");

const unavailable = (message: string) => new WorkbookV2Error("ACTION_UNAVAILABLE", 422, message);

const optedOut = async (db: Db, workspaceId: string, ref: number, email: string) => (await findOptedOut(db, workspaceId, [{ ref, kind: "email", value: email }])).size > 0;

const identityOf = (row: ActionRow, inputs: ActionInputs): PersonIdentity => ({ prospectId: row.prospectId, ...inputs });

/**
 * Notes on the row which prospect it turned out to be, if it doesn't say already. A workbook links each prospect to
 * one row, so a second row holding the same person keeps none; its cell still names the prospect.
 */
async function linkRow(tx: Db, workbookId: string, rowId: number, prospectId: string) {
  await tx
    .update(workbookRows)
    .set({ prospectId })
    .where(
      and(
        eq(workbookRows.workbookId, workbookId),
        eq(workbookRows.id, rowId),
        isNull(workbookRows.prospectId),
        sql`NOT EXISTS (SELECT 1 FROM workbook_rows o WHERE o.workbook_id = ${workbookId}::uuid AND o.prospect_id = ${prospectId})`
      )
    );
}

/** One entry for each thing an action did, naming ids and never the row's values. */
export async function auditAction(tx: Db, context: ActionContext, action: string, rowId: number, details: Record<string, string>) {
  await tx.insert(auditLogs).values({
    workspaceId: context.workspaceId,
    actorId: context.userId,
    action: `workbook.action.${action}`,
    entityType: "workbook",
    entityId: context.workbookId,
    afterState: { runId: context.runId, rowId, ...details },
  });
}

/** Runs `work` over items a few at a time, keeping their order. */
async function inTurns<T, R>(items: T[], work: (item: T) => Promise<R>, width = 8): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += width) out.push(...(await Promise.all(items.slice(i, i + width).map(work))));
  return out;
}

function sequenceAction(context: ActionContext, settings: Settings): Action {
  const { workspaceId, workbookId, config } = context;
  const sequenceId = settings.sequenceId!;
  /** Addresses earlier rows of this preview will enrol. */
  const taken = new Set<string>();
  async function sequence(db: Db) {
    const [found] = await db.select().from(sequences).where(scopedById(sequences, workspaceId, sequenceId));
    if (!found) throw unavailable("The sequence this column adds to isn't there any more.");
    if (found.status !== "active") throw unavailable(`"${found.name}" is ${found.status}. Activate it before enrolling people.`);
    const [step] = await db.select({ id: sequenceSteps.id }).from(sequenceSteps).where(eq(sequenceSteps.sequenceId, sequenceId)).limit(1);
    if (!step) throw unavailable(`"${found.name}" has no steps.`);
    return found;
  }

  /** The facts a row's decision turns on: asked one at a time when enrolling, all at once when counting. */
  interface Facts {
    lookup: PersonLookup;
    /** Whether any of these prospects has ever been in this sequence. */
    enrolled(prospectIds: string[]): Promise<boolean>;
    optedOut(rowId: number, email: string): Promise<boolean>;
    /** Why the contact gate refuses, or null. */
    gate(rowId: number, email: string, prospectId: string): Promise<CanContactBlock | null>;
  }
  const enrolledAmong = (db: Db, prospectIds: string[]) =>
    db
      .select({ prospectId: sequenceEnrollments.prospectId })
      .from(sequenceEnrollments)
      .where(scopedTo(sequenceEnrollments, workspaceId, and(eq(sequenceEnrollments.sequenceId, sequenceId), inArray(sequenceEnrollments.prospectId, prospectIds))));
  const factsNow = (db: Db): Facts => ({
    lookup: directLookup(db, config, workspaceId),
    enrolled: async (ids) => (await enrolledAmong(db, ids)).length > 0,
    optedOut: (rowId, email) => optedOut(db, workspaceId, rowId, email),
    // The one contact gate every send and enrolment asks, which also needs email consent on record.
    async gate(_rowId, email, prospectId) {
      const found = await canContact(db, config, { workspaceId, email, prospectId, purpose: "outreach" });
      return found.allowed ? null : found.reason;
    },
  });

  /** What becomes of a row, without doing anything: the person to enrol, or why not. */
  async function decide(facts: Facts, row: ActionRow, inputs: ActionInputs): Promise<{ person: ResolvedPerson; email: string } | { skip: string } | { pause: string }> {
    const email = normalizedEmail(inputs.email);
    if (!email) return { skip: "invalid_email" };
    const person = await resolvePerson(facts.lookup, identityOf(row, inputs), email);
    if (!person) return { skip: "email_mismatch" };
    // Anyone who has been in this sequence before, under any record of this address, is not sent it again.
    if (await facts.enrolled([...new Set([person.prospectId, ...(await facts.lookup.withEmail(email))])])) return { skip: "already_enrolled" };
    // The address being enrolled, whatever the rest of the row says: anyone opted out in any way is left alone.
    if (await facts.optedOut(row.rowId, email)) return { skip: "suppressed" };
    const blocked = await facts.gate(row.rowId, email, person.prospectId);
    if (blocked === "subscription_restricted") return { pause: CAN_CONTACT_MESSAGE.subscription_restricted };
    if (blocked) return { skip: blocked === "channel_suppressed" ? "suppressed" : blocked };
    return { person, email };
  }

  /** The same facts for a window of rows, read in a few queries. The send-eligibility service is not asked. */
  async function factsFor(db: Db, rows: Array<{ row: ActionRow; inputs: ActionInputs }>): Promise<Facts> {
    const lookup = await batchedLookup(db, config, workspaceId, rows.map(({ row, inputs }) => identityOf(row, inputs)));
    const people = (
      await inTurns(rows, async ({ row, inputs }) => {
        const email = normalizedEmail(inputs.email);
        const person = email ? await resolvePerson(lookup, identityOf(row, inputs), email) : null;
        return person ? { ref: row.rowId, email: email!, prospectId: person.prospectId, others: await lookup.withEmail(email!) } : null;
      })
    ).flatMap((p) => (p ? [p] : []));
    const ids = [...new Set(people.flatMap((p) => [p.prospectId, ...p.others]))];
    const enrolled = new Set(ids.length ? (await enrolledAmong(db, ids)).map((e) => e.prospectId) : []);
    const opted = await findOptedOut(db, workspaceId, people.map((p) => ({ ref: p.ref, kind: "email" as const, value: p.email })));
    const restricted = Boolean(await subscriptionAccessBlock(db, workspaceId));
    const blocks = await outreachBlocks(db, workspaceId, people);
    return {
      lookup,
      enrolled: async (wanted) => wanted.some((id) => enrolled.has(id)),
      optedOut: async (rowId) => opted.has(rowId),
      gate: async (rowId) => (restricted ? "subscription_restricted" : (blocks.get(rowId) ?? null)),
    };
  }

  return {
    async check(db) {
      return { target: (await sequence(db)).name, binding: "" };
    },
    async assess(db, rows) {
      const facts = await factsFor(db, rows);
      const decided = await inTurns(rows, async ({ row, inputs }) => ({ rowId: row.rowId, decision: await decide(facts, row, inputs) }));
      const skipped = new Map<number, string>();
      for (const { rowId, decision } of decided) {
        if ("pause" in decision) throw unavailable(decision.pause);
        if ("skip" in decision) skipped.set(rowId, decision.skip);
        else if (taken.has(decision.email)) skipped.set(rowId, "already_enrolled");
        else taken.add(decision.email);
      }
      return skipped;
    },
    async execute(db, row, inputs, commit) {
      try {
        await sequence(db);
      } catch (error) {
        if (error instanceof WorkbookV2Error) return { outcome: "pause", reason: error.message };
        throw error;
      }
      const decision = await decide(factsNow(db), row, inputs);
      if ("pause" in decision) return { outcome: "pause", reason: decision.pause };
      if ("skip" in decision) return { outcome: "skipped", code: decision.skip };
      const { person } = decision;

      let started: { enrollmentId: string; prospectId: string; firstStepScheduledAt: Date | null } | undefined;
      await commit(async (tx) => {
        await createProspect(tx, workspaceId, person);
        const result = await new SequenceService(tx).enroll(sequenceId, workspaceId, { prospectIds: [person.prospectId] });
        started = result.newEnrollments[0];
        if (!started) return { outcome: "skipped", code: "already_enrolled" };
        await linkRow(tx, workbookId, row.rowId, person.prospectId);
        await auditAction(tx, context, "add_to_sequence", row.rowId, { sequenceId, prospectId: person.prospectId, enrollmentId: started.enrollmentId });
        // Queued before the commit, to run a little after it: a worker that stops can't leave an enrolment with
        // nothing to start it. If the commit never happens, the job finds no enrolment and does nothing.
        await queueFirstStep(config, workspaceId, sequenceId, started);
        return { outcome: "done", value: "Enrolled", details: { prospectId: person.prospectId, enrollmentId: started.enrollmentId } };
      });
      if (started) {
        const { enrollmentId, prospectId } = started;
        await dispatchWebhookEvent(db, config, "prospect.enrolled", workspaceId, { enrollmentId, sequenceId, prospectId }).catch((error) =>
          log.warn("could not send the enrolment webhook", { enrollmentId, error: error instanceof Error ? error.name : "unknown" })
        );
      }
      return "committed";
    },
  };
}

/** Long enough for the transaction that queued a step to commit before the step is looked for. */
const COMMIT_MARGIN_MS = 5_000;

/**
 * Queues an enrolment's first step, as enrolling from the sequence screen does. A queue that can't be reached is logged
 * and doesn't stop the enrolment.
 */
async function queueFirstStep(config: Env, workspaceId: string, sequenceId: string, enrolment: { enrollmentId: string; prospectId: string; firstStepScheduledAt: Date | null }) {
  const { enrollmentId, prospectId, firstStepScheduledAt } = enrolment;
  try {
    if (!(await isRedisAvailable(config))) return void log.warn("sequence queue unavailable; the first step was not queued", { enrollmentId });
    const delay = config.BYPASS_BUSINESS_HOURS || !firstStepScheduledAt ? 0 : firstStepScheduledAt.getTime() - Date.now();
    await enqueueSequenceAdvanceJob(config, { enrollmentId, workspaceId, prospectId, sequenceId }, Math.max(COMMIT_MARGIN_MS, delay));
  } catch (error) {
    log.warn("could not queue an enrolment's first step", { enrollmentId, error: error instanceof Error ? error.name : "unknown" });
  }
}

function listAction(context: ActionContext, settings: Settings): Action {
  const { workspaceId, workbookId, config } = context;
  const listId = settings.listId!;
  /** People earlier rows of this preview will add. */
  const taken = new Set<string>();
  async function list(db: Db) {
    const [found] = await db.select({ name: lists.name }).from(lists).where(scopedById(lists, workspaceId, listId));
    if (!found) throw unavailable("The list this column adds to isn't there any more.");
    return found;
  }
  const isMember = async (db: Db, prospectId: string) =>
    (await db.select({ id: listMembers.prospectId }).from(listMembers).where(and(eq(listMembers.listId, listId), eq(listMembers.prospectId, prospectId))).limit(1)).length > 0;

  /** The person to add, or why not. Membership is looked at again as the row is written. */
  async function decide(lookup: PersonLookup, isOptedOut: (email: string) => Promise<boolean>, row: ActionRow, inputs: ActionInputs): Promise<{ person: ResolvedPerson } | { skip: string }> {
    const email = normalizedEmail(inputs.email);
    if (email && (await isOptedOut(email))) return { skip: "suppressed" };
    const person = await resolvePerson(lookup, identityOf(row, inputs));
    return person ? { person } : { skip: "needs_identity" };
  }
  const decideNow = (db: Db, row: ActionRow, inputs: ActionInputs) =>
    decide(directLookup(db, config, workspaceId), (email) => optedOut(db, workspaceId, row.rowId, email), row, inputs);

  return {
    async check(db) {
      return { target: (await list(db)).name, binding: "" };
    },
    async assess(db, rows) {
      const lookup = await batchedLookup(db, config, workspaceId, rows.map(({ row, inputs }) => identityOf(row, inputs)));
      const opted = await findOptedOut(
        db,
        workspaceId,
        rows.flatMap(({ row, inputs }) => {
          const email = normalizedEmail(inputs.email);
          return email ? [{ ref: row.rowId, kind: "email" as const, value: email }] : [];
        })
      );
      const decided = await inTurns(rows, async ({ row, inputs }) => ({ rowId: row.rowId, decision: await decide(lookup, async () => opted.has(row.rowId), row, inputs) }));
      const ids = [...new Set(decided.flatMap((d) => ("person" in d.decision ? [d.decision.person.prospectId] : [])))];
      const members = new Set(
        ids.length ? (await db.select({ id: listMembers.prospectId }).from(listMembers).where(and(eq(listMembers.listId, listId), inArray(listMembers.prospectId, ids)))).map((m) => m.id) : []
      );
      const skipped = new Map<number, string>();
      for (const { rowId, decision } of decided) {
        if ("skip" in decision) skipped.set(rowId, decision.skip);
        else if (members.has(decision.person.prospectId) || taken.has(decision.person.prospectId)) skipped.set(rowId, "already_in_list");
        else taken.add(decision.person.prospectId);
      }
      return skipped;
    },
    // The row still says which prospect its person turned out to be.
    async skipped(db, row, inputs, code) {
      if (code !== "already_in_list") return;
      const decision = await decideNow(db, row, inputs);
      if ("person" in decision && (await isMember(db, decision.person.prospectId))) await linkRow(db, workbookId, row.rowId, decision.person.prospectId);
    },
    async execute(db, row, inputs, commit) {
      try {
        await list(db);
      } catch (error) {
        if (error instanceof WorkbookV2Error) return { outcome: "pause", reason: error.message };
        throw error;
      }
      const decision = await decideNow(db, row, inputs);
      if ("skip" in decision) return { outcome: "skipped", code: decision.skip };
      const { person } = decision;
      await commit(async (tx) => {
        const member = await isMember(tx, person.prospectId);
        await linkRow(tx, workbookId, row.rowId, person.prospectId);
        if (member) return { outcome: "skipped", code: "already_in_list" };
        // An existing prospect keeps what it holds; a new one is stored with what the row says about it.
        await new ListService(tx, openSearchConfigFromEnv(config)).addMembers(workspaceId, listId, [{ prospectId: person.prospectId, ...(person.create ? { snapshot: person.create } : {}) }], { returnMembers: false });
        await createProspect(tx, workspaceId, person);
        await auditAction(tx, context, "add_to_list", row.rowId, { listId, prospectId: person.prospectId });
        return { outcome: "done", value: "Added to list", details: { prospectId: person.prospectId, listId } };
      });
      return "committed";
    },
  };
}

export function buildAction(operation: ActionOperation, context: ActionContext, config: Record<string, unknown>, columns: ReadonlyArray<ColumnShape> = []): Action {
  const settings = config as Settings;
  if (operation === "add_to_sequence") return sequenceAction(context, settings);
  if (operation === "add_to_list") return listAction(context, settings);
  if (operation === "push_to_crm") return crmPushAction(context, settings as { provider: string; object: "contact" | "company"; mapping: Array<{ crmField: string }> });
  return webhookAction(context, config as unknown as WebhookSettings, columns);
}

/** What a person starting an action needs besides permission to run columns. */
export const ACTION_PERMISSIONS: Partial<Record<ActionOperation, string>> = { add_to_sequence: "sequences:send", add_to_list: "enrichment:capture" };
