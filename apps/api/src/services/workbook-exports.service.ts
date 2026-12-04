import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { createLogger } from "@skout/observability";
import type { Env } from "../config/env.js";
import { productAppUrl } from "../utils/app-url.js";
import { ctaButton, escapeHtml, renderTransactionalLayout, sendMail } from "./mail.service.js";
import { getMemberPermissions } from "@skout/auth";
import { recordExport } from "./workbook-activity.service.js";
import { inputDataType } from "./workbook-cell-values.js";
import { csvLine } from "./workbook-import-csv.js";
import { withTempFile, type ImportStorage } from "./workbook-import-storage.js";
import { queryRowIds, type RowFilter, type RowQuery, type RowSort } from "./workbook-rows.query.js";
import { columnsOf, countRows } from "./workbook-rows.service.js";
import { WorkbookV2Error, findLiveWorkbook, type WorkbookActor } from "./workbook-v2.service.js";

/**
 * Exporting a workbook to CSV (WB2-090, WB2-091; Workbooks PRD EXP-1, EXP-2, EXP-4): all rows, the rows filters and
 * a search show, or chosen rows, with chosen columns. Up to 10,000 rows are written as they are downloaded; more are
 * written to storage in the background and the person is emailed a link to the app, where they download it signed in.
 * Every value goes through `csvLine`, which stops a spreadsheet running it as a formula. Only values are read from
 * cells: never where they came from. An export is its requester's alone. One still being prepared can be cancelled;
 * files are removed, with any older versions, when their downloads end. A stored file's key is noted before the file
 * is written, so that a copy left by a job that died is still found.
 */
const { workbookExports, workbookCells, workbookColumns, workbookRows, workbooks, users, entitlements, workspaceMembers, notifications } = schema;
const log = createLogger("workbook-exports");

/**
 * An export asked for is to be accepted, and a large one queued, within this long (product decision on PRD §10, 4 December
 * 2026). It covers acceptance only: preparing the file and emailing the link are timed apart and have no such limit.
 */
export const EXPORT_ACCEPT_TARGET_MS = 5_000;

/**
 * How long each part of an export took, as structured log lines: `accepted` (request to queued), `queue_refused`,
 * `processed` (waiting in the queue, then writing the file) and `emailed` (handing the link to the mail server, which
 * is not delivery to the person's inbox). Ids, counts and milliseconds only.
 */
export const exportTimings = {
  record(event: "accepted" | "queue_refused" | "processed" | "emailed", fields: Record<string, string | number | boolean>) {
    const late = event === "accepted" && Number(fields.acceptMs) > EXPORT_ACCEPT_TARGET_MS;
    log[late ? "warn" : "info"](`workbook export ${event}`, { ...fields, ...(late ? { targetMs: EXPORT_ACCEPT_TARGET_MS } : {}) });
  },
};
const since = (started: number) => Math.max(0, Math.round(Date.now() - started));

/** Above this many rows an export is emailed as a link. */
export const EMAIL_ABOVE = 10_000;
export const MAX_EXPORT_ROW_IDS = 10_000;
export const EXPORT_DAYS = 7;
/** A background export untouched this long is taken to have been interrupted. */
export const STALE_MS = 30 * 60_000;
const CHUNK = 1_000;
export const EXPORT_PERMISSION = "enrichment:capture";
export const NOTIFICATION_TYPE = "workbook.export.finished";

export type ExportScope = "all" | "filtered" | "selected";
export interface ExportRequest {
  scope: ExportScope;
  columnIds: string[];
  filters?: RowFilter[];
  search?: string;
  sort?: RowSort[];
  rowIds?: number[];
}

export interface ExportDto {
  id: string;
  status: "queued" | "processing" | "ready" | "failed" | "cancelled" | "expired";
  delivery: "download" | "email";
  rows: number;
  rowsDone: number;
  error: string | null;
  emailed: boolean | null;
  createdAt: string;
}

export interface ExportQueue {
  ready(): Promise<boolean>;
  enqueue(job: { exportId: string }): Promise<void>;
}

type Stored = typeof workbookExports.$inferSelect;

const expired = (row: Pick<Stored, "createdAt">, now: Date) => now.getTime() - row.createdAt.getTime() > EXPORT_DAYS * 86_400_000;

function toDto(row: Stored, now = new Date()): ExportDto {
  return {
    id: row.id,
    status: row.status === "ready" && expired(row, now) ? "expired" : (row.status as ExportDto["status"]),
    delivery: row.delivery as ExportDto["delivery"],
    rows: row.rowsTotal,
    rowsDone: row.rowsDone,
    error: row.error,
    emailed: row.emailed,
    createdAt: row.createdAt.toISOString(),
  };
}

const queryOf = (request: ExportRequest, limit: number): RowQuery => ({
  offset: 0,
  limit,
  sort: request.sort ?? [],
  filters: request.scope === "filtered" ? (request.filters ?? []) : [],
  ...(request.scope === "filtered" && request.search ? { search: request.search } : {}),
  ...(request.scope === "selected" ? { rowIds: request.rowIds } : {}),
});

/**
 * The ids of the rows asked for, in the order asked for. `countOnly` is for answering how many without putting a whole
 * workbook in order first, which a request being accepted can't wait for; the columns named are still checked.
 */
async function matching(db: Db, workbookId: string, request: ExportRequest, limit: number, countOnly = false) {
  return db.transaction(
    async (rawTx) => {
      const tx = rawTx as unknown as Db;
      const columns = await columnsOf(tx, workbookId);
      const named = [...request.columnIds, ...(request.sort ?? []).flatMap((s) => ("columnId" in s ? [s.columnId] : [])), ...(request.filters ?? []).flatMap((f) => ("columnId" in f && f.columnId ? [f.columnId] : []))];
      const unknown = named.filter((id) => !columns.has(id.toLowerCase()));
      if (unknown.length) throw new WorkbookV2Error("UNKNOWN_COLUMN", 422, "This workbook has no such column", { columnIds: [...new Set(unknown)] });
      const types = new Map([...columns.values()].map((c) => [c.id, c.type === "input" ? inputDataType(c.config) : undefined]));
      const query = queryOf(request, limit);
      return queryRowIds(tx, workbookId, countOnly ? { ...query, sort: [] } : query, types, await countRows(tx, workbookId));
    },
    { isolationLevel: "repeatable read" }
  );
}

/** A cell's value as the grid shows it. */
function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") return Object.entries(value as Record<string, unknown>).map(([name, field]) => `${name}: ${text(field)}`).join("; ");
  return String(value);
}

/**
 * The file, a chunk of rows at a time, so that its size never decides how much is held in memory. Which rows, and in
 * what order, is settled at the start (as row ids); their cells are read a chunk at a time. `progress` is told how many
 * of those rows have been dealt with and how many were written (a row deleted meanwhile is not).
 */
export async function* csvChunks(db: Db, workbookId: string, request: ExportRequest, progress?: (rowsDone: number, written: number) => Promise<void>): AsyncGenerator<string> {
  const { ids } = await matching(db, workbookId, request, 1_000_000);
  const found = await db.select({ id: workbookColumns.id, name: workbookColumns.name }).from(workbookColumns).where(and(eq(workbookColumns.workbookId, workbookId), inArray(workbookColumns.id, request.columnIds)));
  const names = new Map(found.map((c) => [c.id, c.name]));
  const columnIds = request.columnIds.map((id) => id.toLowerCase()).filter((id) => names.has(id));
  const [anySuppressed] = await db.select({ id: workbookRows.id }).from(workbookRows).where(and(eq(workbookRows.workbookId, workbookId), eq(workbookRows.suppressed, true))).limit(1);
  // Suppressed people are marked, so that they are not contacted from the file.
  const marked = Boolean(anySuppressed);
  yield csvLine([...columnIds.map((id) => names.get(id)!), ...(marked ? ["Suppressed"] : [])]);
  let written = 0;
  for (let at = 0; at < ids.length; at += CHUNK) {
    const chunk = ids.slice(at, at + CHUNK);
    const rows = await db.select({ id: workbookRows.id, suppressed: workbookRows.suppressed }).from(workbookRows).where(and(eq(workbookRows.workbookId, workbookId), inArray(workbookRows.id, chunk)));
    const cells = columnIds.length
      ? await db
          .select({ rowId: workbookCells.rowId, columnId: workbookCells.columnId, value: workbookCells.value })
          .from(workbookCells)
          .where(and(eq(workbookCells.workbookId, workbookId), inArray(workbookCells.rowId, chunk), inArray(workbookCells.columnId, columnIds)))
      : [];
    const values = new Map(cells.map((c) => [`${c.rowId}:${c.columnId}`, c.value]));
    const suppressed = new Map(rows.map((r) => [r.id, r.suppressed]));
    // A row deleted since the list was made is left out.
    const present = chunk.filter((id) => suppressed.has(id));
    yield present.map((id) => csvLine([...columnIds.map((column) => text(values.get(`${id}:${column}`))), ...(marked ? [suppressed.get(id) ? "Yes" : ""] : [])])).join("");
    written += present.length;
    await progress?.(Math.min(ids.length, at + chunk.length), written);
  }
}

/** An export's activity record: what was asked for, as ids, and never a value. */
function record(db: Db, actor: WorkbookActor, row: Stored, status: "started" | "completed" | "failed" | "cancelled", more: { rows?: number; rerun?: boolean } = {}) {
  const { scope, columnIds } = row.request as unknown as ExportRequest;
  return recordExport(db, actor, row.workbookId, { exportId: row.id, format: "csv", destination: row.delivery as "download" | "email", status, scope, columnIds, ...more });
}

export async function createExport(db: Db, deps: { queue: ExportQueue; storage: ImportStorage | null }, actor: WorkbookActor, workbookId: string, request: ExportRequest): Promise<ExportDto> {
  const started = Date.now();
  const { userId } = actor;
  if (!userId) throw new WorkbookV2Error("EXPORT_NEEDS_PERSON", 403, "An export belongs to a signed-in person.");
  const workbook = await findLiveWorkbook(db, actor.workspaceId, workbookId);
  const { matched } = await matching(db, workbook.id, request, 1, true);
  if (request.scope === "selected") {
    // Rows of another workbook, or deleted since they were ticked, are refused rather than quietly left out.
    const missing = new Set(request.rowIds).size - matched;
    if (missing > 0) throw new WorkbookV2Error("UNKNOWN_ROW", 422, "Some selected rows are not in this workbook.", { missing });
  }
  const delivery = matched > EMAIL_ABOVE ? "email" : "download";
  if (delivery === "email" && !(deps.storage && (await deps.queue.ready()))) {
    exportTimings.record("queue_refused", { workbookId: workbook.id, rows: matched, afterMs: since(started) });
    throw new WorkbookV2Error("EXPORTS_UNAVAILABLE", 503, "Large exports can't be queued right now, so nothing was started. Try again shortly, or export 10,000 rows or fewer.");
  }
  const { row, existing } = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    if (delivery === "email") {
      // Asking again while the same file is being prepared answers with that one, so one file is made and one email sent.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`workbook-export-request:${workbook.id}:${userId}`}, 0))`);
      const [same] = await tx
        .select()
        .from(workbookExports)
        .where(
          and(
            eq(workbookExports.workbookId, workbook.id),
            eq(workbookExports.createdBy, userId),
            eq(workbookExports.delivery, "email"),
            inArray(workbookExports.status, ["queued", "processing"]),
            sql`${workbookExports.request} = ${JSON.stringify(request)}::text::jsonb`
          )
        )
        .orderBy(desc(workbookExports.createdAt))
        .limit(1);
      if (same && !interrupted(same, new Date())) return { row: same, existing: true };
    }
    const [made] = await tx
      .insert(workbookExports)
      .values({ workbookId: workbook.id, createdBy: userId, status: delivery === "email" ? "queued" : "ready", delivery, request: request as unknown as Record<string, unknown>, rowsTotal: matched, rowsDone: delivery === "email" ? 0 : matched })
      .returning();
    return { row: made!, existing: false };
  });
  if (existing) return toDto(row);
  await record(db, actor, row, "started", { rows: matched });
  if (delivery === "email") {
    try {
      await deps.queue.enqueue({ exportId: row.id });
    } catch {
      // The person is told by the answer itself, so no notification is written.
      await fail(db, row, actor.workspaceId, "The export could not be queued.", false);
      exportTimings.record("queue_refused", { exportId: row.id, workbookId: workbook.id, rows: matched, afterMs: since(started) });
      throw new WorkbookV2Error("EXPORTS_UNAVAILABLE", 503, "The export couldn't be queued, so nothing will be emailed. Try again shortly.");
    }
  }
  exportTimings.record("accepted", { exportId: row.id, workbookId: workbook.id, delivery, rows: matched, acceptMs: since(started) });
  return toDto(row);
}

/** The requester's export of this workbook, in the caller's workspace; anything else is not found. */
async function own(db: Db, actor: WorkbookActor, workbookId: string, exportId: string): Promise<Stored> {
  await findLiveWorkbook(db, actor.workspaceId, workbookId);
  const [row] = actor.userId
    ? await db.select().from(workbookExports).where(and(eq(workbookExports.id, exportId), eq(workbookExports.workbookId, workbookId), eq(workbookExports.createdBy, actor.userId))).limit(1)
    : [];
  if (!row) throw new WorkbookV2Error("NOT_FOUND", 404, "Export not found");
  return row;
}

async function fail(db: Db, row: Stored, workspaceId: string, error: string, tell = true) {
  const [failed] = await db
    .update(workbookExports)
    .set({ status: "failed", error, finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(workbookExports.id, row.id), inArray(workbookExports.status, ["queued", "processing"])))
    .returning();
  if (!failed) return row;
  await record(db, { workspaceId, userId: row.createdBy }, failed, "failed");
  if (tell) await notify(db, workspaceId, failed, "Export failed", error);
  return failed;
}

/**
 * The in-app notification for a background export that ended, written once. Nobody who has left the workspace is told,
 * and a notification that can't be written never changes how the export ended.
 */
async function notify(db: Db, workspaceId: string, row: Stored, title: string, body: string) {
  try {
    const [member] = await db.select({ id: workspaceMembers.userId }).from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, row.createdBy))).limit(1);
    const [workbook] = await db.select({ name: workbooks.name }).from(workbooks).where(and(eq(workbooks.id, row.workbookId), eq(workbooks.workspaceId, workspaceId)));
    if (!member || !workbook) return;
    await db
      .insert(notifications)
      .values({
        workspaceId,
        userId: row.createdBy,
        type: NOTIFICATION_TYPE,
        title: `${title}: ${workbook.name}`,
        body,
        entityType: "workbook_export",
        entityId: `${row.workbookId}:${row.id}`,
        deliveredChannels: ["in_app"],
        sourceEventId: row.id,
      })
      .onConflictDoNothing();
  } catch (error) {
    log.warn("could not notify about an export", { exportId: row.id, error: error instanceof Error ? error.name : "unknown" });
  }
}

const interrupted = (row: Pick<Stored, "status" | "updatedAt">, now: Date) => (row.status === "queued" || row.status === "processing") && now.getTime() - row.updatedAt.getTime() > STALE_MS;

export async function getExport(db: Db, actor: WorkbookActor, workbookId: string, exportId: string, now = new Date()): Promise<ExportDto> {
  let row = await own(db, actor, workbookId, exportId);
  if (interrupted(row, now)) row = await fail(db, row, actor.workspaceId, "The export was interrupted.");
  return toDto(row, now);
}

export async function listExports(db: Db, actor: WorkbookActor, workbookId: string): Promise<ExportDto[]> {
  await findLiveWorkbook(db, actor.workspaceId, workbookId);
  if (!actor.userId) return [];
  const rows = await db.select().from(workbookExports).where(and(eq(workbookExports.workbookId, workbookId), eq(workbookExports.createdBy, actor.userId))).orderBy(desc(workbookExports.createdAt)).limit(10);
  const now = new Date();
  const out: ExportDto[] = [];
  for (const row of rows) out.push(toDto(interrupted(row, now) ? await fail(db, row, actor.workspaceId, "The export was interrupted.") : row, now));
  return out;
}

/** Stops a background export. Its job notices at the next chunk, and removes anything it had written. */
export async function cancelExport(db: Db, actor: WorkbookActor, workbookId: string, exportId: string): Promise<ExportDto> {
  const row = await own(db, actor, workbookId, exportId);
  const [cancelled] = await db
    .update(workbookExports)
    .set({ status: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(workbookExports.id, row.id), inArray(workbookExports.status, ["queued", "processing"])))
    .returning();
  if (cancelled) {
    await record(db, actor, cancelled, "cancelled");
    return toDto(cancelled);
  }
  const current = await own(db, actor, workbookId, exportId);
  if (current.status !== "cancelled") throw new WorkbookV2Error("EXPORT_FINISHED", 409, "This export has already finished.");
  return toDto(current);
}

const fileName = (workbook: string, exportId: string) => `${workbook.replace(/[^A-Za-z0-9 _-]/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "workbook"}-${exportId.slice(0, 8)}.csv`;

export async function openExport(db: Db, storage: ImportStorage | null, actor: WorkbookActor, workbookId: string, exportId: string): Promise<{ body: Readable; fileName: string }> {
  const row = await own(db, actor, workbookId, exportId);
  const workbook = await findLiveWorkbook(db, actor.workspaceId, workbookId);
  if (row.status !== "ready") {
    const why = row.status === "failed" ? "This export failed. Export again." : row.status === "cancelled" ? "This export was cancelled. Export again." : "This export is still being prepared.";
    throw new WorkbookV2Error("EXPORT_NOT_READY", 409, why);
  }
  const gone = () => new WorkbookV2Error("EXPORT_EXPIRED", 410, "This file has expired. Export again.");
  if (expired(row, new Date())) throw gone();
  const name = fileName(workbook.name, row.id);
  if (row.delivery === "email") {
    const body = row.fileKey ? await storage?.open(row.fileKey) : null;
    if (!body) throw gone();
    return { body, fileName: name };
  }
  const request = row.request as unknown as ExportRequest;
  // Checked before the response starts, while a refusal can still say why. The file is written from the rows as they
  // are now, which may be more than when it was asked for.
  const { matched } = await matching(db, row.workbookId, request, 1);
  if (matched > EMAIL_ABOVE) throw new WorkbookV2Error("EXPORT_OUTGROWN", 409, "There are now more than 10,000 rows to export. Export again to have the file emailed to you.");
  async function* written() {
    let count = 0;
    let outcome: "completed" | "failed" | "cancelled" = "cancelled";
    const chunks = csvChunks(db, row.workbookId, request, async (_done, written) => void (count = written));
    try {
      for (;;) {
        // Only an error from writing the file is a failure; one arriving at the `yield` is the reader going away.
        const next = await chunks.next().catch((error: unknown) => {
          outcome = "failed";
          log.warn("export download failed", { exportId: row.id, error: error instanceof Error ? error.name : "unknown" });
          throw error;
        });
        if (next.done) break;
        yield next.value;
      }
      outcome = "completed";
      await record(db, actor, row, "completed", { rows: count, rerun: true });
    } finally {
      if (outcome !== "completed") await record(db, actor, row, outcome, { rerun: true }).catch(() => {});
    }
  }
  return { body: Readable.from(written(), { objectMode: false }), fileName: name };
}

/** Whether the person who asked may still have the file, when it is made some time later. */
async function stillAllowed(db: Db, workspaceId: string, userId: string): Promise<boolean> {
  const [feature] = await db.select({ value: entitlements.value }).from(entitlements).where(and(eq(entitlements.workspaceId, workspaceId), eq(entitlements.key, "feature.workbooks_v2"))).limit(1);
  if (feature?.value !== true) return false;
  const [member] = await db.select({ id: workspaceMembers.userId }).from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId))).limit(1);
  return Boolean(member) && (await getMemberPermissions(db, workspaceId, userId)).includes(EXPORT_PERMISSION);
}

export const ERASED_AFTER_WRITING = "A person was erased and this file may have held them, so it was removed. Export again.";
export const ERASED_WHILE_WRITING = "A person was erased while this file was being prepared, so it was not kept. Export again.";

/**
 * Stops every export of a workspace that is being written (SEC-8): it may already hold someone who has just been erased.
 * Its job notices at the next piece, or when it has stored the file, and removes what it wrote. Exports still waiting
 * are left: they read the workbook afterwards.
 */
export async function stopExportsBeingWritten(db: Db, workspaceId: string): Promise<number> {
  const writing = await db
    .select({ row: workbookExports })
    .from(workbookExports)
    .innerJoin(workbooks, eq(workbooks.id, workbookExports.workbookId))
    .where(and(eq(workbooks.workspaceId, workspaceId), eq(workbookExports.status, "processing")));
  for (const { row } of writing) await fail(db, row, workspaceId, ERASED_WHILE_WRITING);
  return writing.length;
}

/** Thrown inside a job whose export was cancelled, or given up on, while it was being written. */
class Stopped extends Error {}

/** Writes one large export and emails its link. Safe to repeat: a finished export is not made or sent again. */
export async function runExportJob(db: Db, config: Env, storage: ImportStorage, exportId: string, lastAttempt: boolean, onProgress?: (rowsDone: number) => Promise<unknown>): Promise<void> {
  const started = Date.now();
  const [row] = await db
    .update(workbookExports)
    .set({ status: "processing", rowsDone: 0, updatedAt: new Date() })
    .where(and(eq(workbookExports.id, exportId), eq(workbookExports.delivery, "email"), inArray(workbookExports.status, ["queued", "processing"])))
    .returning();
  if (!row) {
    // An earlier attempt may have stored the file and died before saying so.
    const [unsaid] = await db.select().from(workbookExports).where(and(eq(workbookExports.id, exportId), eq(workbookExports.delivery, "email"), eq(workbookExports.status, "ready"), isNull(workbookExports.emailed)));
    if (unsaid) await announce(db, config, unsaid);
    return;
  }
  const [workbook] = await db.select().from(workbooks).where(eq(workbooks.id, row.workbookId)).limit(1);
  if (!workbook) return;
  const { workspaceId } = workbook;
  if (workbook.deletedAt || !(await stillAllowed(db, workspaceId, row.createdBy))) {
    await fail(db, row, workspaceId, "The workbook was deleted, or you may no longer export it.");
    return;
  }
  const key = `workbook-exports/${workspaceId}/${row.id}.csv`;
  const [noted] = await db.update(workbookExports).set({ fileKey: key }).where(and(eq(workbookExports.id, row.id), eq(workbookExports.status, "processing"))).returning({ id: workbookExports.id });
  if (!noted) return;
  let rows = 0;
  try {
    await withTempFile(async (file) => {
      const chunks = csvChunks(db, row.workbookId, row.request as unknown as ExportRequest, async (done, written) => {
        rows = written;
        await onProgress?.(done);
        const [going] = await db
          .update(workbookExports)
          .set({ rowsDone: done, updatedAt: new Date() })
          .where(and(eq(workbookExports.id, row.id), eq(workbookExports.status, "processing")))
          .returning({ id: workbookExports.id });
        if (!going) throw new Stopped();
      });
      await pipeline(Readable.from(chunks, { objectMode: false }), createWriteStream(file, { mode: 0o600 }));
      // What an earlier attempt stored must not live on as an older version. Only an attempt that recorded the key can have stored one.
      if (row.fileKey) await storage.purge(key);
      await storage.put(key, file);
    });
  } catch (error) {
    // An earlier attempt may have stored a file. The sweep tries again if this fails.
    if (error instanceof Stopped) return void (await storage.purge(key).catch(() => {}));
    log.warn("export failed", { exportId, error: error instanceof Error ? error.name : "unknown" });
    if (!lastAttempt) throw error;
    await storage.purge(key).catch(() => {});
    await fail(db, row, workspaceId, "The file could not be prepared.");
    return;
  }
  const [ready] = await db
    .update(workbookExports)
    .set({ status: "ready", rowsDone: rows, rowsTotal: rows, finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(workbookExports.id, row.id), eq(workbookExports.status, "processing")))
    .returning();
  if (!ready) {
    // Cancelled while the file was being stored.
    await storage.purge(key);
    return;
  }
  // `waitedMs` counts from the request, so it includes any earlier attempt.
  exportTimings.record("processed", { exportId, rows, waitedMs: Math.max(0, started - row.createdAt.getTime()), processingMs: since(started) });
  await announce(db, config, ready);
}

/** Records a ready export, and tells its requester in the app and by email. */
async function announce(db: Db, config: Env, row: Stored) {
  const [workbook] = await db.select().from(workbooks).where(eq(workbooks.id, row.workbookId)).limit(1);
  if (!workbook) return;
  const { workspaceId } = workbook;
  await record(db, { workspaceId, userId: row.createdBy }, row, "completed", { rows: row.rowsTotal });
  await notify(db, workspaceId, row, "Export ready", `${row.rowsTotal.toLocaleString("en-US")} rows. Download within ${EXPORT_DAYS} days.`);
  // The link is only for someone who could still use it.
  const started = Date.now();
  const sent = (await stillAllowed(db, workspaceId, row.createdBy)) && (await email(db, config, row, workbook.name));
  exportTimings.record("emailed", { exportId: row.id, sent, emailMs: since(started), sinceRequestMs: Math.max(0, Date.now() - row.createdAt.getTime()) });
  await db.update(workbookExports).set({ emailed: sent, updatedAt: new Date() }).where(eq(workbookExports.id, row.id));
}

async function email(db: Db, config: Env, row: Stored, workbook: string): Promise<boolean> {
  try {
    const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, row.createdBy));
    if (!user?.email) return false;
    const link = `${productAppUrl(config.FRONTEND_URL ?? config.CORS_ORIGIN?.[0] ?? "http://localhost:3000")}/enrichment/workbooks-v2/${row.workbookId}?export=${row.id}`;
    const words = `Your export of ${row.rowsTotal.toLocaleString("en-US")} rows from “${workbook}” is ready. Sign in to download it within ${EXPORT_DAYS} days.`;
    const { sent } = await sendMail(config, {
      to: user.email,
      subject: `Your export is ready: ${workbook}`,
      text: `${words}\n\n${link}`,
      html: renderTransactionalLayout({
        preheader: words,
        title: "Your export is ready",
        bodyHtml: `<p>${escapeHtml(words)}</p><p>${ctaButton(link, "Download the CSV")}</p>`,
        footerNote: "You're receiving this because you exported a workbook.",
      }),
    });
    return sent;
  } catch (error) {
    log.warn("could not email an export link", { exportId: row.id, error: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

/**
 * What nobody is waiting on: gives up on interrupted exports, announces ready ones that were never announced, and
 * removes files whose downloads have ended, or whose export failed or was cancelled a while ago.
 */
export async function sweepExports(db: Db, config: Env, storage: ImportStorage, limit = 100): Promise<void> {
  const now = Date.now();
  const stale = new Date(now - STALE_MS);
  const ended = new Date(now - EXPORT_DAYS * 86_400_000);
  const each = async (rows: Stored[], act: (row: Stored) => Promise<unknown>) => {
    for (const row of rows) await act(row).catch((error) => log.warn("could not tidy an export", { exportId: row.id, error: error instanceof Error ? error.name : "unknown" }));
  };
  const abandoned = await db.select().from(workbookExports).where(and(inArray(workbookExports.status, ["queued", "processing"]), lt(workbookExports.updatedAt, stale))).limit(limit);
  await each(abandoned, async (row) => {
    const [workbook] = await db.select({ workspaceId: workbooks.workspaceId }).from(workbooks).where(eq(workbooks.id, row.workbookId));
    if (workbook) await fail(db, row, workbook.workspaceId, "The export was interrupted.");
  });
  const unsaid = await db
    .select()
    .from(workbookExports)
    .where(and(eq(workbookExports.delivery, "email"), eq(workbookExports.status, "ready"), isNull(workbookExports.emailed), lt(workbookExports.updatedAt, stale), sql`${workbookExports.createdAt} >= ${ended.toISOString()}::timestamptz`))
    .limit(limit);
  await each(unsaid, (row) => announce(db, config, row));
  // A stopped export is left a while first: its job may still be storing the file.
  const unwanted = or(lt(workbookExports.createdAt, ended), and(inArray(workbookExports.status, ["failed", "cancelled"]), lt(workbookExports.updatedAt, stale)));
  const old = await db.select().from(workbookExports).where(and(isNotNull(workbookExports.fileKey), unwanted)).limit(limit);
  await each(old, async (row) => {
    await storage.purge(row.fileKey!);
    await db.update(workbookExports).set({ fileKey: null, updatedAt: new Date() }).where(eq(workbookExports.id, row.id));
  });
}
