import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { and, desc, eq, inArray } from "drizzle-orm";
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
 * cells: never where they came from. An export is its requester's alone.
 */
const { workbookExports, workbookCells, workbookColumns, workbookRows, workbooks, users, entitlements, workspaceMembers } = schema;
const log = createLogger("workbook-exports");

/** Above this many rows an export is emailed as a link. */
export const EMAIL_ABOVE = 10_000;
export const MAX_EXPORT_ROW_IDS = 10_000;
export const EXPORT_DAYS = 7;
/** A background export untouched this long is taken to have been interrupted. */
export const STALE_MS = 30 * 60_000;
const CHUNK = 1_000;
export const EXPORT_PERMISSION = "enrichment:capture";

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
  status: "queued" | "processing" | "ready" | "failed" | "expired";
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

/** The ids of the rows asked for, in the order asked for, and the columns' types. */
async function matching(db: Db, workbookId: string, request: ExportRequest, limit: number) {
  return db.transaction(
    async (rawTx) => {
      const tx = rawTx as unknown as Db;
      const columns = await columnsOf(tx, workbookId);
      const named = [...request.columnIds, ...(request.sort ?? []).flatMap((s) => ("columnId" in s ? [s.columnId] : [])), ...(request.filters ?? []).flatMap((f) => ("columnId" in f && f.columnId ? [f.columnId] : []))];
      const unknown = named.filter((id) => !columns.has(id.toLowerCase()));
      if (unknown.length) throw new WorkbookV2Error("UNKNOWN_COLUMN", 422, "This workbook has no such column", { columnIds: [...new Set(unknown)] });
      const types = new Map([...columns.values()].map((c) => [c.id, c.type === "input" ? inputDataType(c.config) : undefined]));
      return queryRowIds(tx, workbookId, queryOf(request, limit), types, await countRows(tx, workbookId));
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

/** The file, a chunk of rows at a time, so that its size never decides how much is held in memory. */
export async function* csvChunks(db: Db, workbookId: string, request: ExportRequest, progress?: (rowsDone: number) => Promise<void>): AsyncGenerator<string> {
  const { ids } = await matching(db, workbookId, request, 1_000_000);
  const found = await db.select({ id: workbookColumns.id, name: workbookColumns.name }).from(workbookColumns).where(and(eq(workbookColumns.workbookId, workbookId), inArray(workbookColumns.id, request.columnIds)));
  const names = new Map(found.map((c) => [c.id, c.name]));
  const columnIds = request.columnIds.map((id) => id.toLowerCase()).filter((id) => names.has(id));
  const [anySuppressed] = await db.select({ id: workbookRows.id }).from(workbookRows).where(and(eq(workbookRows.workbookId, workbookId), eq(workbookRows.suppressed, true))).limit(1);
  // Suppressed people are marked, so that they are not contacted from the file.
  const marked = Boolean(anySuppressed);
  yield csvLine([...columnIds.map((id) => names.get(id)!), ...(marked ? ["Suppressed"] : [])]);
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
    yield chunk
      .filter((id) => suppressed.has(id))
      .map((id) => csvLine([...columnIds.map((column) => text(values.get(`${id}:${column}`))), ...(marked ? [suppressed.get(id) ? "Yes" : ""] : [])]))
      .join("");
    await progress?.(Math.min(ids.length, at + chunk.length));
  }
}

export async function createExport(db: Db, deps: { queue: ExportQueue; storage: ImportStorage | null }, actor: WorkbookActor, workbookId: string, request: ExportRequest): Promise<ExportDto> {
  if (!actor.userId) throw new WorkbookV2Error("EXPORT_NEEDS_PERSON", 403, "An export belongs to a signed-in person.");
  const workbook = await findLiveWorkbook(db, actor.workspaceId, workbookId);
  const { matched } = await matching(db, workbook.id, request, 1);
  const delivery = matched > EMAIL_ABOVE ? "email" : "download";
  if (delivery === "email" && !(deps.storage && (await deps.queue.ready()))) {
    throw new WorkbookV2Error("EXPORTS_UNAVAILABLE", 503, "Large exports can't be prepared right now. Export 10,000 rows or fewer, or try again later.");
  }
  const [row] = await db
    .insert(workbookExports)
    .values({ workbookId: workbook.id, createdBy: actor.userId, status: delivery === "email" ? "queued" : "ready", delivery, request: request as unknown as Record<string, unknown>, rowsTotal: matched, rowsDone: delivery === "email" ? 0 : matched })
    .returning();
  await recordExport(db, actor, workbook.id, { exportId: row!.id, format: "csv", destination: delivery, status: "started", rows: matched });
  if (delivery === "email") {
    try {
      await deps.queue.enqueue({ exportId: row!.id });
    } catch {
      await fail(db, row!, actor.workspaceId, "The export could not be queued.");
      throw new WorkbookV2Error("EXPORTS_UNAVAILABLE", 503, "The export could not be started. Try again shortly.");
    }
  }
  return toDto(row!);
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

async function fail(db: Db, row: Stored, workspaceId: string, error: string) {
  const [failed] = await db
    .update(workbookExports)
    .set({ status: "failed", error, finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(workbookExports.id, row.id), inArray(workbookExports.status, ["queued", "processing", "ready"])))
    .returning();
  if (failed) await recordExport(db, { workspaceId, userId: row.createdBy }, row.workbookId, { exportId: row.id, format: "csv", destination: row.delivery as "download" | "email", status: "failed" });
  return failed ?? row;
}

export async function getExport(db: Db, actor: WorkbookActor, workbookId: string, exportId: string, now = new Date()): Promise<ExportDto> {
  let row = await own(db, actor, workbookId, exportId);
  if ((row.status === "queued" || row.status === "processing") && now.getTime() - row.updatedAt.getTime() > STALE_MS) {
    row = await fail(db, row, actor.workspaceId, "The export was interrupted.");
  }
  return toDto(row, now);
}

export async function listExports(db: Db, actor: WorkbookActor, workbookId: string): Promise<ExportDto[]> {
  await findLiveWorkbook(db, actor.workspaceId, workbookId);
  if (!actor.userId) return [];
  const rows = await db.select().from(workbookExports).where(and(eq(workbookExports.workbookId, workbookId), eq(workbookExports.createdBy, actor.userId))).orderBy(desc(workbookExports.createdAt)).limit(10);
  return rows.map((r) => toDto(r));
}

const fileName = (workbook: string, exportId: string) => `${workbook.replace(/[^A-Za-z0-9 _-]/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "workbook"}-${exportId.slice(0, 8)}.csv`;

export async function openExport(db: Db, storage: ImportStorage | null, actor: WorkbookActor, workbookId: string, exportId: string): Promise<{ body: Readable; fileName: string }> {
  const row = await own(db, actor, workbookId, exportId);
  const workbook = await findLiveWorkbook(db, actor.workspaceId, workbookId);
  if (row.status !== "ready") throw new WorkbookV2Error("EXPORT_NOT_READY", 409, row.status === "failed" ? "This export failed. Export again." : "This export is still being prepared.");
  if (expired(row, new Date())) throw new WorkbookV2Error("EXPORT_EXPIRED", 410, "This file has expired. Export again.");
  const name = fileName(workbook.name, row.id);
  if (row.delivery === "email") {
    const body = row.fileKey ? await storage?.open(row.fileKey) : null;
    if (!body) throw new WorkbookV2Error("EXPORT_EXPIRED", 410, "This file has expired. Export again.");
    return { body, fileName: name };
  }
  const request = row.request as unknown as ExportRequest;
  async function* written() {
    let done = 0;
    try {
      yield* csvChunks(db, row.workbookId, request, async (rowsDone) => void (done = rowsDone));
      await recordExport(db, actor, row.workbookId, { exportId: row.id, format: "csv", destination: "download", status: "completed", rows: done });
    } catch (error) {
      log.warn("export download failed", { exportId: row.id, error: error instanceof Error ? error.name : "unknown" });
      await recordExport(db, actor, row.workbookId, { exportId: row.id, format: "csv", destination: "download", status: "failed" }).catch(() => {});
      throw error;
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

/** Writes one large export and emails its link. Safe to repeat: a finished export is left alone. */
export async function runExportJob(db: Db, config: Env, storage: ImportStorage, exportId: string, lastAttempt: boolean): Promise<void> {
  const [row] = await db
    .update(workbookExports)
    .set({ status: "processing", rowsDone: 0, updatedAt: new Date() })
    .where(and(eq(workbookExports.id, exportId), eq(workbookExports.delivery, "email"), inArray(workbookExports.status, ["queued", "processing"])))
    .returning();
  if (!row) return;
  const [workbook] = await db.select().from(workbooks).where(eq(workbooks.id, row.workbookId)).limit(1);
  if (!workbook) return;
  const { workspaceId } = workbook;
  if (workbook.deletedAt || !(await stillAllowed(db, workspaceId, row.createdBy))) {
    await fail(db, row, workspaceId, "The workbook was deleted, or you may no longer export it.");
    return;
  }
  const key = `workbook-exports/${workspaceId}/${row.id}.csv`;
  let rows = 0;
  try {
    await withTempFile(async (file) => {
      const chunks = csvChunks(db, row.workbookId, row.request as unknown as ExportRequest, async (done) => {
        rows = done;
        await db.update(workbookExports).set({ rowsDone: done, updatedAt: new Date() }).where(eq(workbookExports.id, row.id));
      });
      await pipeline(Readable.from(chunks, { objectMode: false }), createWriteStream(file, { mode: 0o600 }));
      await storage.put(key, file);
    });
  } catch (error) {
    log.warn("export failed", { exportId, error: error instanceof Error ? error.name : "unknown" });
    if (!lastAttempt) throw error;
    await fail(db, row, workspaceId, "The file could not be prepared.");
    return;
  }
  const [ready] = await db
    .update(workbookExports)
    .set({ status: "ready", fileKey: key, rowsDone: rows, rowsTotal: rows, finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(workbookExports.id, row.id), eq(workbookExports.status, "processing")))
    .returning({ id: workbookExports.id });
  if (!ready) return;
  await recordExport(db, { workspaceId, userId: row.createdBy }, row.workbookId, { exportId: row.id, format: "csv", destination: "email", status: "completed", rows });
  await email(db, config, row, workbook.name, rows);
}

async function email(db: Db, config: Env, row: Stored, workbook: string, rows: number) {
  let sent = false;
  try {
    const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, row.createdBy));
    if (user?.email) {
      const link = `${productAppUrl(config.FRONTEND_URL ?? config.CORS_ORIGIN?.[0] ?? "http://localhost:3000")}/enrichment/workbooks-v2/${row.workbookId}?export=${row.id}`;
      const words = `Your export of ${rows.toLocaleString("en-US")} rows from “${workbook}” is ready. Sign in to download it within ${EXPORT_DAYS} days.`;
      sent = (
        await sendMail(config, {
          to: user.email,
          subject: `Your export is ready: ${workbook}`,
          text: `${words}\n\n${link}`,
          html: renderTransactionalLayout({
            preheader: words,
            title: "Your export is ready",
            bodyHtml: `<p>${escapeHtml(words)}</p><p>${ctaButton(link, "Download the CSV")}</p>`,
            footerNote: "You're receiving this because you exported a workbook.",
          }),
        })
      ).sent;
    }
  } catch (error) {
    log.warn("could not email an export link", { exportId: row.id, error: error instanceof Error ? error.name : "unknown" });
  }
  await db.update(workbookExports).set({ emailed: sent, updatedAt: new Date() }).where(eq(workbookExports.id, row.id));
}
