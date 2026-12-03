import { randomUUID } from "node:crypto";
import { and, eq, getTableColumns, inArray, lt, sql } from "drizzle-orm";
import { schema, scopedTo, type Db } from "@skout/db";
import { createLogger } from "@skout/observability";
import { legacyWorkbooksArchived, lockAgainstErasure } from "./legacy-workbook-access.js";
import { ERASED_TARGET } from "./legacy-workbook-erased.js";
import { erasedPeople, findLegacyWorkbook, isErased, legacyColumns, legacyProspectIds, legacyRuns, loadPeople, type Erased, type LegacyRun } from "./legacy-workbook-data.js";
import { columnConfig, mapPerson, planColumns, type MappedCell, type PlannedColumn } from "./legacy-workbook-mapping.js";
import { writeCopsAudit } from "./cops-platform.service.js";
import { MAX_COLUMNS, addColumn } from "./workbook-v2-columns.service.js";
import { refreshFormulas } from "./workbook-formulas.service.js";
import { markRowSuppression } from "./workbook-suppression.service.js";
import { WORKBOOK_NAME_MAX, WorkbookV2Error, getWorkspaceRowLimit, type WorkbookActor } from "./workbook-v2.service.js";

/**
 * Converting an archived workbook into a new one (WB2-101; Workbooks PRD MIG-2, MIG-3). A background job copies what
 * was stored: it calls no provider and no model, reserves and charges no credits, and changes nothing in the old
 * tables.
 *
 * One record per old workbook, so repeated requests can't make a second copy. The new workbook stays out of sight until
 * every row is in. Rows are added a chunk at a time, each with the record's progress in the same transaction, so a job
 * that fails or dies carries on from where it stopped without adding anything twice.
 */
const { workbooks, workbookRows, workbookLegacyConversions } = schema;
const log = createLogger("legacy-workbook-conversion");

export const CONVERSION_CHUNK = 500;
/** A conversion not heard from this long is queued again. */
export const CONVERSION_STALE_MS = 10 * 60_000;
/** The deletion date that keeps a workbook being filled out of every list, and past restoring. */
const HIDDEN = new Date(0);
export const LEGACY_ENTITY = "legacy_workbook";

type Conversion = typeof workbookLegacyConversions.$inferSelect;

export interface ConversionDto {
  status: "queued" | "processing" | "completed" | "failed";
  /** The new workbook, once it is ready to open. */
  workbookId: string | null;
  totalRows: number;
  doneRows: number;
  error: string | null;
  /** What couldn't be carried over as it was. */
  notes: string[];
  /** People left out because their data was erased. */
  excluded: number;
}

export interface ConversionQueue {
  ready(): Promise<boolean>;
  enqueue(job: { conversionId: string }): Promise<void>;
}

interface Plan {
  prospectIds: string[];
  runIds: string[];
  columnIds: string[];
  columns: PlannedColumn[];
  /** The new column's id for each planned column key. */
  ids: Record<string, string>;
}

interface Report {
  notes: string[];
  excluded: number;
  columns: number;
  rows: number;
}

/** `deleted`: the converted workbook has since been deleted, so there is nothing to open. */
export function conversionDto(row: Conversion, deleted = false): ConversionDto {
  const report = (row.report ?? {}) as Partial<Report>;
  return {
    status: row.status,
    workbookId: row.status === "completed" && !deleted ? row.workbookId : null,
    totalRows: row.totalRows,
    doneRows: row.doneRows,
    error: row.error,
    notes: report.notes ?? [],
    excluded: report.excluded ?? 0,
  };
}

/** Whether a finished conversion's workbook is gone. */
export async function convertedWorkbookGone(db: Db, row: Conversion): Promise<boolean> {
  if (row.status !== "completed") return false;
  if (!row.workbookId) return true;
  const [book] = await db.select({ deletedAt: workbooks.deletedAt }).from(workbooks).where(eq(workbooks.id, row.workbookId)).limit(1);
  return !book || book.deletedAt !== null;
}

const audit = (db: Db, actor: { workspaceId: string; userId: string | null; requestId?: string }, legacyId: string, action: string, after: Record<string, unknown>) =>
  writeCopsAudit(db, {
    tenantId: actor.workspaceId,
    actor: actor.userId ? { type: "user", id: actor.userId } : { type: "integration", id: null },
    entityType: LEGACY_ENTITY,
    entityId: legacyId,
    action,
    after,
    correlationId: actor.requestId || randomUUID(),
    sourceChannel: actor.requestId ? "api" : "worker",
  });

/**
 * Starts a conversion, or answers with the one there already is. A failed one is queued again and carries on; one whose
 * workbook has since been deleted starts over.
 */
export async function requestConversion(db: Db, queue: ConversionQueue, actor: WorkbookActor, legacyId: string): Promise<{ conversion: ConversionDto; started: boolean }> {
  const legacy = await findLegacyWorkbook(db, actor.workspaceId, legacyId);
  if (!(await legacyWorkbooksArchived(db, actor.workspaceId))) throw new WorkbookV2Error("NOT_FOUND", 404, "Workbook not found");
  if (!(await queue.ready())) throw new WorkbookV2Error("CONVERSION_UNAVAILABLE", 503, "Workbooks can't be converted right now. Try again shortly.");

  const { row, started } = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    // Two requests at once are answered one after the other.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`legacy-conversion:${legacy.id}`}, 0))`);
    const [existing] = await tx.select().from(workbookLegacyConversions).where(scopedTo(workbookLegacyConversions, actor.workspaceId, eq(workbookLegacyConversions.legacyWorkbookId, legacy.id)));
    if (!existing) {
      const [made] = await tx.insert(workbookLegacyConversions).values({ workspaceId: actor.workspaceId, legacyWorkbookId: legacy.id, status: "queued", requestedBy: actor.userId }).returning();
      return { row: made!, started: true };
    }
    const gone = await convertedWorkbookGone(tx, existing);
    if (existing.status !== "failed" && !gone) return { row: existing, started: false };
    const [again] = await tx
      .update(workbookLegacyConversions)
      .set({ status: "queued", error: null, finishedAt: null, requestedBy: actor.userId, updatedAt: new Date(), ...(gone ? { workbookId: null, plan: null, report: null, totalRows: 0, doneRows: 0 } : {}) })
      .where(eq(workbookLegacyConversions.id, existing.id))
      .returning();
    return { row: again!, started: true };
  });
  if (!started) return { conversion: conversionDto(row), started };
  await audit(db, actor, legacy.id, "legacy_workbook.conversion_requested", { conversionId: row.id });
  try {
    await queue.enqueue({ conversionId: row.id });
  } catch {
    await fail(db, row, "The conversion could not be queued. Try again.");
    throw new WorkbookV2Error("CONVERSION_UNAVAILABLE", 503, "The conversion could not be started. Try again shortly.");
  }
  return { conversion: conversionDto(row), started };
}

async function fail(db: Db, row: Conversion, error: string) {
  const [failed] = await db
    .update(workbookLegacyConversions)
    .set({ status: "failed", error, finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(workbookLegacyConversions.id, row.id), inArray(workbookLegacyConversions.status, ["queued", "processing"])))
    .returning();
  if (failed) await audit(db, { workspaceId: row.workspaceId, userId: row.requestedBy }, row.legacyWorkbookId, "legacy_workbook.conversion_failed", { conversionId: row.id, doneRows: failed.doneRows });
}

/** A failure that trying again won't change, said in words for the person who asked. */
class CannotConvert extends Error {}
/** Another job has moved this conversion on. */
class Superseded extends Error {}

/** A conversion without the plan's list of people: at 100,000 of them, too much to read again for every chunk. */
const progressColumns = { ...getTableColumns(workbookLegacyConversions), plan: sql<Record<string, unknown> | null>`${workbookLegacyConversions.plan} - 'prospectIds'` };
const lockConversion = async (tx: Db, id: string) => (await tx.select(progressColumns).from(workbookLegacyConversions).where(eq(workbookLegacyConversions.id, id)).for("update"))[0];

/** The people the plan has at the places from `from` on, one chunk of them. */
async function plannedPeople(tx: Db, conversionId: string, from: number): Promise<string[]> {
  const found = (await tx.execute(sql`
    SELECT t.id FROM workbook_legacy_conversions c,
      jsonb_array_elements_text(jsonb_path_query_array(c.plan, '$.prospectIds[$from to $to]', jsonb_build_object('from', ${from}::int, 'to', ${from + CONVERSION_CHUNK - 1}::int))) WITH ORDINALITY AS t (id, at)
    WHERE c.id = ${conversionId}::uuid ORDER BY t.at`)) as unknown as Array<{ id: string }>;
  return found.map((r) => r.id);
}

/** Decides the rows and columns once, and makes the new workbook, out of sight and empty. */
async function prepare(db: Db, row: Conversion): Promise<void> {
  const { workspaceId } = row;
  const legacy = await findLegacyWorkbook(db, workspaceId, row.legacyWorkbookId);
  const runs = await legacyRuns(db, workspaceId, legacy.id);
  const extras = await legacyColumns(db, workspaceId, legacy.id);
  const planned = planColumns(legacy, extras);
  const columnIds = extras.map((c) => c.id);
  const erased = await erasedPeople(db, workspaceId);
  const everyone = await legacyProspectIds(db, workspaceId, runs);

  // Read through once to leave out erased people and to see which "(archived)" columns are needed.
  const prospectIds: string[] = [];
  const used = new Set<string>();
  for (let at = 0; at < everyone.length; at += CONVERSION_CHUNK) {
    for (const person of await loadPeople(db, workspaceId, runs, columnIds, everyone.slice(at, at + CONVERSION_CHUNK))) {
      const mapped = mapPerson(planned.columns, person);
      if (isErased(erased, person.prospectId, mapped.emails)) continue;
      prospectIds.push(person.prospectId);
      for (const cell of mapped.cells) used.add(cell.key);
    }
    await db.update(workbookLegacyConversions).set({ updatedAt: new Date() }).where(eq(workbookLegacyConversions.id, row.id));
  }
  const columns = planned.columns.filter((c) => !c.onlyIfUsed || used.has(c.key));
  for (const column of columns) if (column.onlyIfUsed && column.legacyColumnId) planned.notes.push(`“${column.name}” keeps past values that the new formula would show differently.`);

  const limit = await getWorkspaceRowLimit(db, workspaceId);
  if (prospectIds.length > limit) throw new CannotConvert(`This workbook has ${prospectIds.length.toLocaleString("en-US")} people; a workbook holds ${limit.toLocaleString("en-US")} rows. Contact support to raise the limit.`);
  if (columns.length > MAX_COLUMNS) throw new CannotConvert(`This workbook needs ${columns.length} columns; a workbook holds ${MAX_COLUMNS}. Contact support.`);

  await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await lockAgainstErasure(tx, workspaceId, "copier");
    const current = await lockConversion(tx, row.id);
    if (current?.status !== "processing" || current.plan) throw new Superseded();
    // An erasure saved while the people were being read has taken them out of the runs and lists.
    const stillThere = new Set(await legacyProspectIds(tx, workspaceId, await legacyRuns(tx, workspaceId, legacy.id)));
    const planned_ids = prospectIds.map((id) => (stillThere.has(id) ? id : ERASED_TARGET));
    const actor: WorkbookActor = { workspaceId, userId: current.requestedBy };
    const [book] = await tx.insert(workbooks).values({ workspaceId, name: legacy.name.replaceAll("\u0000", "").slice(0, WORKBOOK_NAME_MAX) || "Converted workbook", createdBy: current.requestedBy, rowLimit: limit, archivedSourceId: legacy.id }).returning();
    const ids: Record<string, string> = {};
    for (const column of columns) {
      const made = await addColumn(tx, actor, book!.id, { name: column.name, type: column.type, operation: column.operation ?? null, config: columnConfig(column, (key) => ids[key]!) });
      ids[column.key] = made.data.id;
    }
    await tx.update(workbooks).set({ deletedAt: HIDDEN }).where(eq(workbooks.id, book!.id));
    const plan: Plan = { prospectIds: planned_ids, runIds: runs.map((r) => r.id), columnIds, columns, ids };
    const report: Report = { notes: planned.notes, excluded: everyone.length - prospectIds.length, columns: columns.length, rows: prospectIds.length };
    await tx
      .update(workbookLegacyConversions)
      .set({ workbookId: book!.id, plan: plan as unknown as Record<string, unknown>, report: report as unknown as Record<string, unknown>, totalRows: prospectIds.length, doneRows: 0, updatedAt: new Date() })
      .where(eq(workbookLegacyConversions.id, row.id));
  });
}

/** Adds one chunk of rows and their cells, together with the progress they make. */
async function addRows(db: Db, row: Conversion, runs: LegacyRun[], erased: Erased): Promise<void> {
  const from = row.doneRows;
  const source = JSON.stringify({ type: "archive", legacyWorkbookId: row.legacyWorkbookId, addedAt: row.createdAt.toISOString() });
  await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    // Before reading anyone: an erasure under way finishes first, and what it left of the plan is what is read.
    await lockAgainstErasure(tx, row.workspaceId, "copier");
    const current = await lockConversion(tx, row.id);
    if (current?.status !== "processing" || current.doneRows !== from || current.workbookId !== row.workbookId) throw new Superseded();
    const plan = current.plan as unknown as Omit<Plan, "prospectIds">;
    const ids = await plannedPeople(tx, row.id, from);
    const people = await loadPeople(tx, row.workspaceId, runs, plan.columnIds, ids.filter((id) => id !== ERASED_TARGET));
    const place = new Map(ids.map((id, i) => [id, from + i]));
    const workbookId = current.workbookId!;
    // Someone erased is left out, their place in the plan kept.
    const kept = people.map((person) => ({ person, position: place.get(person.prospectId)!, mapped: mapPerson(plan.columns, person) })).filter((p) => !isErased(erased, p.person.prospectId, p.mapped.emails));
    if (kept.length) {
      const inserted = (await tx.execute(sql`
        INSERT INTO workbook_rows (workbook_id, position, source, prospect_id)
        SELECT ${workbookId}::uuid, x.position, ${source}::text::jsonb, x.prospect_id
        FROM jsonb_to_recordset(${JSON.stringify(kept.map((p) => ({ position: p.position, prospect_id: p.person.prospectId })))}::text::jsonb) AS x (position int, prospect_id text)
        RETURNING id, position`)) as unknown as Array<{ id: string | number; position: number }>;
      const rowAt = new Map(inserted.map((r) => [Number(r.position), Number(r.id)]));
      const cells = kept.flatMap((p) => p.mapped.cells.flatMap((c: MappedCell) => (plan.ids[c.key] ? [{ r: rowAt.get(p.position)!, c: plan.ids[c.key]!, v: c.value, s: c.state, e: c.errorCode, n: c.confidence, f: c.foundVia, ver: c.verification, p: c.provenance }] : [])));
      if (cells.length) {
        // credits_charged is left at 0: copying costs nothing.
        await tx.execute(sql`
          INSERT INTO workbook_cells (workbook_id, row_id, column_id, value, state, error_code, confidence, found_via, verification, internal_provenance)
          SELECT ${workbookId}::uuid, x.r, x.c, x.v, x.s, x.e, x.n, x.f, x.ver, x.p
          FROM jsonb_to_recordset(${JSON.stringify(cells)}::text::jsonb) AS x (r bigint, c uuid, v jsonb, s text, e text, n real, f text, ver text, p jsonb)`);
      }
      await refreshFormulas(tx, workbookId, [...rowAt.values()]);
      await markRowSuppression(tx, row.workspaceId, workbookId, [...rowAt.values()]);
    }
    await tx.update(workbookLegacyConversions).set({ doneRows: from + ids.length, updatedAt: new Date() }).where(eq(workbookLegacyConversions.id, row.id));
  });
}

/** Counts the rows and shows the workbook. */
async function finish(db: Db, row: Conversion): Promise<void> {
  await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const current = await lockConversion(tx, row.id);
    if (current?.status !== "processing" || !current.workbookId) throw new Superseded();
    const [counted] = (await tx.execute(sql`SELECT count(*)::int AS n FROM workbook_rows WHERE workbook_id = ${current.workbookId}::uuid`)) as unknown as Array<{ n: number }>;
    const report = current.report as unknown as Report;
    const rows = Number(counted!.n);
    await tx.update(workbooks).set({ rowCount: rows, deletedAt: null, updatedAt: sql`now()` }).where(and(eq(workbooks.id, current.workbookId), eq(workbooks.workspaceId, current.workspaceId)));
    await tx
      .update(workbookLegacyConversions)
      .set({ status: "completed", report: { ...report, rows, excluded: report.excluded + (current.totalRows - rows) }, finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(workbookLegacyConversions.id, row.id));
    await audit(tx, { workspaceId: current.workspaceId, userId: current.requestedBy }, current.legacyWorkbookId, "legacy_workbook.converted", { conversionId: row.id, workbookId: current.workbookId, rows, columns: report.columns });
  });
}

/** Does, or carries on with, one conversion. Safe to repeat. */
export async function runConversionJob(db: Db, conversionId: string, lastAttempt: boolean, onChunk?: (doneRows: number) => Promise<unknown>): Promise<void> {
  const [claimed] = await db
    .update(workbookLegacyConversions)
    .set({ status: "processing", updatedAt: new Date() })
    .where(and(eq(workbookLegacyConversions.id, conversionId), inArray(workbookLegacyConversions.status, ["queued", "processing"])))
    .returning();
  if (!claimed) return;
  const reload = async () => (await db.select(progressColumns).from(workbookLegacyConversions).where(eq(workbookLegacyConversions.id, conversionId)))[0]!;
  try {
    if (!(await legacyWorkbooksArchived(db, claimed.workspaceId))) throw new CannotConvert("New workbooks are switched off for this workspace.");
    if (!claimed.plan) await prepare(db, claimed);
    let row = await reload();
    const plan = row.plan as unknown as Plan;
    const runs = (await legacyRuns(db, row.workspaceId, row.legacyWorkbookId)).filter((r) => plan.runIds.includes(r.id));
    const erased = await erasedPeople(db, row.workspaceId);
    while (row.doneRows < row.totalRows) {
      await addRows(db, row, runs, erased);
      row = await reload();
      await onChunk?.(row.doneRows);
    }
    await finish(db, row);
  } catch (error) {
    if (error instanceof Superseded) return;
    if (error instanceof CannotConvert) return fail(db, claimed, error.message);
    // Only the kind of failure: a database error's text quotes the values being written.
    log.warn("conversion failed", { conversionId, error: error instanceof Error ? error.name : "unknown" });
    if (!lastAttempt) throw error;
    await fail(db, claimed, "The conversion stopped part-way. Try again: it carries on from where it got to.");
  }
}

/** Queues again every conversion that has gone quiet, such as after a lost job. */
export async function sweepConversions(db: Db, queue: ConversionQueue, now = new Date(), limit = 100): Promise<number> {
  const quiet = await db
    .select({ id: workbookLegacyConversions.id })
    .from(workbookLegacyConversions)
    .where(and(inArray(workbookLegacyConversions.status, ["queued", "processing"]), lt(workbookLegacyConversions.updatedAt, new Date(now.getTime() - CONVERSION_STALE_MS))))
    .limit(limit);
  for (const { id } of quiet) await queue.enqueue({ conversionId: id });
  return quiet.length;
}
