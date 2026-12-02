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
import { CAN_CONTACT_MESSAGE, canContact, findOptedOut } from "./cops-can-contact.js";
import { createProspect, normalizedEmail, prospectsWithEmail, resolvePerson, type PersonIdentity } from "./workbook-person.service.js";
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
  runId: string;
  /** Who started the run. */
  userId: string;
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

export interface Action {
  /** What a start must find in order, or throws saying what isn't. */
  check(db: Db): Promise<{ target: string }>;
  /**
   * Does the action for one row. `claim` runs `work` in a transaction that also records the row as done, so the two
   * happen together or not at all; an action that writes only to this database uses it and needs no other safeguard.
   */
  execute(db: Db, row: ActionRow, inputs: ActionInputs, commit: Commit): Promise<ActionResult | "committed">;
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

/** The person-identifying columns of an action: those chosen, else those whose names and types say what they hold. */
export function personColumns(config: Record<string, unknown>, columns: ReadonlyArray<ColumnShape>): Mapping {
  const chosen = (config as Settings).inputs;
  if (chosen && Object.keys(chosen).length) return chosen;
  return { ...suggestInputs("find_email", columns).inputs, ...suggestInputs("company_data", columns).inputs, ...suggestInputs("verify_email", columns).inputs, ...suggestInputs("linkedin_profile", columns).inputs };
}

/** Every column an action reads. */
export function actionReads(operation: ActionOperation, config: Record<string, unknown>, columns: ReadonlyArray<ColumnShape>): string[] {
  const s = config as Settings;
  const refs =
    operation === "add_to_sequence" ? [s.emailColumn, ...Object.values(personColumns(config, columns))]
    : operation === "add_to_list" ? Object.values(personColumns(config, columns))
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
  if (operation === "push_to_crm") {
    for (const m of s.mapping ?? []) {
      const value = text(cells, m);
      if (value !== undefined) inputs[m.crmField] = value;
    }
    const sourced = row.crmRef?.provider === s.provider && row.crmRef?.object === s.object;
    const keys = s.object === "company" ? ["domain"] : ["email"];
    return sourced || keys.some((k) => inputs[k]) ? { ok: true, inputs } : { ok: false, code: "needs_match_key" };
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

function sequenceAction(context: ActionContext, settings: Settings): Action {
  const { workspaceId, workbookId, config } = context;
  const sequenceId = settings.sequenceId!;
  async function sequence(db: Db) {
    const [found] = await db.select().from(sequences).where(scopedById(sequences, workspaceId, sequenceId));
    if (!found) throw unavailable("The sequence this column adds to isn't there any more.");
    if (found.status !== "active") throw unavailable(`"${found.name}" is ${found.status}. Activate it before enrolling people.`);
    const [step] = await db.select({ id: sequenceSteps.id }).from(sequenceSteps).where(eq(sequenceSteps.sequenceId, sequenceId)).limit(1);
    if (!step) throw unavailable(`"${found.name}" has no steps.`);
    return found;
  }
  return {
    async check(db) {
      return { target: (await sequence(db)).name };
    },
    async execute(db, row, inputs, commit) {
      try {
        await sequence(db);
      } catch (error) {
        if (error instanceof WorkbookV2Error) return { outcome: "pause", reason: error.message };
        throw error;
      }
      const email = normalizedEmail(inputs.email);
      if (!email) return { outcome: "skipped", code: "invalid_email" };
      const person = await resolvePerson(db, config, workspaceId, identityOf(row, inputs), email);
      if (!person) return { outcome: "skipped", code: "email_mismatch" };
      // Anyone who has been in this sequence before, under any record of this address, is not sent it again.
      const same = [...new Set([person.prospectId, ...(await prospectsWithEmail(db, workspaceId, email))])];
      const [enrolled] = await db
        .select({ id: sequenceEnrollments.id })
        .from(sequenceEnrollments)
        .where(scopedTo(sequenceEnrollments, workspaceId, and(eq(sequenceEnrollments.sequenceId, sequenceId), inArray(sequenceEnrollments.prospectId, same))))
        .limit(1);
      if (enrolled) return { outcome: "skipped", code: "already_enrolled" };
      // The address being enrolled, whatever the rest of the row says: anyone opted out in any way is left alone.
      if (await optedOut(db, workspaceId, row.rowId, email)) return { outcome: "skipped", code: "suppressed" };
      // Then the one contact gate every send and enrolment asks, which also needs email consent on record.
      const gate = await canContact(db, config, { workspaceId, email, prospectId: person.prospectId, purpose: "outreach" });
      if (!gate.allowed) {
        if (gate.reason === "subscription_restricted") return { outcome: "pause", reason: CAN_CONTACT_MESSAGE.subscription_restricted };
        return { outcome: "skipped", code: gate.reason === "channel_suppressed" ? "suppressed" : gate.reason };
      }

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
  async function list(db: Db) {
    const [found] = await db.select({ name: lists.name }).from(lists).where(scopedById(lists, workspaceId, listId));
    if (!found) throw unavailable("The list this column adds to isn't there any more.");
    return found;
  }
  return {
    async check(db) {
      return { target: (await list(db)).name };
    },
    async execute(db, row, inputs, commit) {
      try {
        await list(db);
      } catch (error) {
        if (error instanceof WorkbookV2Error) return { outcome: "pause", reason: error.message };
        throw error;
      }
      const email = normalizedEmail(inputs.email);
      if (email && (await optedOut(db, workspaceId, row.rowId, email))) return { outcome: "skipped", code: "suppressed" };
      const person = await resolvePerson(db, config, workspaceId, identityOf(row, inputs));
      if (!person) return { outcome: "skipped", code: "needs_identity" };
      await commit(async (tx) => {
        const [member] = await tx.select({ id: listMembers.prospectId }).from(listMembers).where(and(eq(listMembers.listId, listId), eq(listMembers.prospectId, person.prospectId))).limit(1);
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

export function buildAction(operation: ActionOperation, context: ActionContext, config: Record<string, unknown>): Action {
  const settings = config as Settings;
  if (operation === "add_to_sequence") return sequenceAction(context, settings);
  if (operation === "add_to_list") return listAction(context, settings);
  if (operation === "push_to_crm") return crmPushAction(context, settings as { provider: string; object: "contact" | "company"; mapping: Array<{ crmField: string }> });
  throw new WorkbookV2Error("NOT_IMPLEMENTED", 501, "Sending rows to a webhook is not available yet.");
}

/** What a person starting an action needs besides permission to run columns. */
export const ACTION_PERMISSIONS: Partial<Record<ActionOperation, string>> = { add_to_sequence: "sequences:send", add_to_list: "enrichment:capture" };
