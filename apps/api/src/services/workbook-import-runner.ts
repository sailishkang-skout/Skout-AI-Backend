import { open } from "node:fs/promises";
import { and, asc, count, eq, gt, inArray, isNotNull, lt, max, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { createLogger } from "@skout/observability";
import { WorkbookV2Error, getWorkspaceRowLimit, lockLiveWorkbook } from "./workbook-v2.service.js";
import { inputDataType } from "./workbook-cell-values.js";
import { CsvFileError, csvLine, csvRecords, type CsvRecord } from "./workbook-import-csv.js";
import { classifyRow, duplicateReason, type ClassifiedRow, type ImportPlan, type MatchKey } from "./workbook-import-plan.js";
import { KeyIndex } from "./workbook-import-keys.js";
import { identifier, type RowIdentity } from "./workbook-sheet-identity.js";
import { SHEET_FAILED_MESSAGE, assertSheetConnection, knownKeys, prepareSheetImport, rememberKeys, type SheetImportPlan, type SheetPlan } from "./workbook-sheet-runner.js";
import type { SheetsReader } from "./workbook-sheets-access.js";
import { lockAgainstErasure } from "./legacy-workbook-access.js";
import { importFromCrm, type CrmImportPlan } from "./workbook-crm-runner.js";
import type { CrmAccess } from "./workbook-crm-access.js";
import { IMPORT_SOURCE_TYPES, ImportFailure, ImportStopped, RetryLater, Superseded, countsOf, describeFailure, isFileSource, isRecordSource, lockImport, recordChunk, type Issue } from "./workbook-import-core.js";
import { addProspects } from "./workbook-prospect-runner.js";
import type { ProspectDirectory } from "./prospect-directory.js";
import { removeStaleTempFiles, reportKey, saveStream, withTempFile, type ImportStorage } from "./workbook-import-storage.js";
import { recordWorkbookActivity } from "./workbook-activity-log.js";
import { markRowSuppression } from "./workbook-suppression.service.js";
import { refreshFormulas } from "./workbook-formulas.service.js";
import { ERASED_LINE_REASON, emailColumnsOf, erasedSinceConfirmed, screenLine, type ErasedCache } from "./workbook-import-erasure.js";

/**
 * Does a confirmed CSV import (WB2-020).
 *
 * The file is worked through in chunks. Each chunk is one transaction that adds its rows, records the rows it did not
 * add, and moves the import's `processed` count past them, so a chunk happens completely or not at all. A retry reads
 * the file again and starts after `processed`: nothing is imported twice. The workbook is locked only for the length
 * of a chunk, so people can keep working in it.
 */
const { workbooks, workbookColumns, workbookRows, workbookImports, workbookImportIssues, workbookImportItems, workbookSheetSources } = schema;
const log = createLogger("workbook-import");

export { ImportFailure, countsOf, describeFailure, type ImportCounts } from "./workbook-import-core.js";

export const CHUNK_ROWS = 1_000;
/** Wide files use smaller chunks, so a chunk stays a short transaction. */
const CHUNK_CELLS = 20_000;
const MIN_CHUNK_ROWS = 100;
const REPORT_PAGE = 2_000;

export const UNFINISHED_STATUSES = ["awaiting_confirmation", "queued", "processing"] as const;
const FINISHED = new Set<string>(["completed", "failed", "cancelled"]);

export const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;
export const REQUEUE_AFTER_MS = 10 * 60 * 1000;
export const GIVE_UP_AFTER_MS = 6 * 60 * 60 * 1000;
const STALE_TEMP_AFTER_MS = 2 * 60 * 60 * 1000;

export const IMPORT_FAILED_MESSAGE =
  "The import stopped because of a problem on our side. Rows already imported are in the workbook. To add the rest, upload the file again and choose a deduplication key so rows are not added twice.";
const CRM_FAILED_MESSAGE = "The import stopped before it finished. Rows already imported are in the workbook. Import the same selection again to add the rest; records already there are skipped.";
/** What to say when an import ends because it could not be completed. */
export const failedMessage = (sourceType: string) => {
  if (sourceType === "google_sheets") return SHEET_FAILED_MESSAGE;
  return isRecordSource(sourceType) ? CRM_FAILED_MESSAGE : IMPORT_FAILED_MESSAGE;
};

export interface ImportJob {
  importId: string;
  workspaceId: string;
}

export interface ImportQueue {
  /** Whether background work can be queued right now. */
  ready(): Promise<boolean>;
  enqueue(job: ImportJob): Promise<void>;
}

const anyImport = inArray(workbookImports.sourceType, [...IMPORT_SOURCE_TYPES]);

async function loadImport(db: Db, importId: string) {
  const [found] = await db
    .select({ record: workbookImports, workspaceId: workbooks.workspaceId })
    .from(workbookImports)
    .innerJoin(workbooks, eq(workbooks.id, workbookImports.workbookId))
    .where(and(eq(workbookImports.id, importId), anyImport))
    .limit(1);
  return found ?? null;
}

interface Run {
  importId: string;
  workspaceId: string;
  workbookId: string;
  plan: ImportPlan;
  /** Stored on every imported row (PRD ROW-9); a sheet row adds its own identity. */
  source: string;
  keys: KeyIndex | null;
  /** People erased while this import runs, worked out once each. */
  erased: ErasedCache;
  /** For a Google Sheets tab: where its identities are kept, and the connection that must stay. */
  sheet?: SheetPlan & { sourceId: string; sheets: SheetsReader };
}

/** `identity` for a sheet row, whose `line` is then its row in the sheet. */
type Pending = CsvRecord & { record: number; identity?: RowIdentity };

async function checkColumns(tx: Db, run: Run) {
  const found = await tx
    .select({ id: workbookColumns.id, type: workbookColumns.type, config: workbookColumns.config })
    .from(workbookColumns)
    .where(and(eq(workbookColumns.workbookId, run.workbookId), inArray(workbookColumns.id, run.plan.columns.map((c) => c.columnId))));
  const byId = new Map(found.map((c) => [c.id, c]));
  for (const planned of run.plan.columns) {
    const column = byId.get(planned.columnId);
    if (!column || column.type !== "input" || inputDataType(column.config) !== planned.dataType) {
      throw new ImportStopped("MAPPING_CHANGED", `The column “${planned.name}” was deleted or its type changed while the import was running. Rows already imported are in the workbook.`);
    }
  }
}

async function importChunk(db: Db, run: Run, chunk: Pending[]): Promise<void> {
  const newKeys = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    // Before any row lock: a chunk is wholly before or wholly after anyone's erasure or deletion.
    await lockAgainstErasure(tx, run.workspaceId, "copier");
    const current = await lockImport(tx, run.importId);
    const counts = countsOf(current?.counts);
    if (current?.status !== "processing" || counts.processed !== chunk[0]!.record - 1) throw new Superseded();
    try {
      await lockLiveWorkbook(tx, run.workspaceId, run.workbookId);
    } catch (error) {
      if (error instanceof WorkbookV2Error && error.code === "NOT_FOUND") throw new ImportStopped("WORKBOOK_DELETED", "The workbook was deleted while the import was running.");
      throw error;
    }
    await checkColumns(tx, run);
    if (run.sheet) await assertSheetConnection(tx, run.sheet.sheets, run.workspaceId, run.sheet);
    // Under the lock, so rows added by anyone else since the last chunk are counted as existing.
    await run.keys?.refresh(tx);

    const limit = await getWorkspaceRowLimit(tx, run.workspaceId);
    const [rows] = await tx.select({ n: count() }).from(workbookRows).where(eq(workbookRows.workbookId, run.workbookId));
    const existing = rows?.n ?? 0;

    /** `origin` is what only this row's source says. */
    const accepted: Array<Extract<ClassifiedRow, { kind: "ready" }> & { origin: Record<string, unknown> }> = [];
    const issues: Issue[] = [];
    const keys = new Set<string>();
    const identities = chunk.flatMap((row) => (row.identity?.key ? [row.identity.key] : []));
    const added = run.sheet ? await knownKeys(tx, run.sheet.sourceId, identities) : new Set<string>();
    const remembered: string[] = [];
    let alreadyImported = 0;
    const erased = await erasedSinceConfirmed(tx, run.workspaceId, run.importId, run.erased);
    const emailColumns = emailColumnsOf(run.plan);
    for (let row of chunk) {
      const report = (kind: Issue["kind"], reason: string) => issues.push({ record: row.record, line: row.line, kind, reason, values: row.values });
      if (row.identity) {
        const { key, repeated } = row.identity;
        if (key === null) {
          report("skipped", `Missing value: the ID column “${run.sheet!.idHeaderName}” is empty in this row`);
          continue;
        }
        if (repeated) {
          report("duplicate", "Same ID as an earlier row of this tab");
          continue;
        }
        if (added.has(key)) {
          alreadyImported += 1;
          continue;
        }
      }
      if (erased) {
        const screened = screenLine(erased, row.values, emailColumns);
        if (screened.about) {
          // Reported without a word of what the line held. A sheet row is remembered, so a later pull leaves it too.
          issues.push({ record: row.record, line: row.line, kind: "skipped", reason: ERASED_LINE_REASON, values: [] });
          if (row.identity?.key) remembered.push(row.identity.key);
          continue;
        }
        if (screened.cleared) row = { ...row, values: screened.values };
      }
      const outcome = classifyRow(run.plan, row.values);
      if (outcome.kind !== "ready") report(outcome.kind, outcome.reason);
      else if (outcome.key !== null && (keys.has(outcome.key) || run.keys!.has(outcome.key))) report("duplicate", duplicateReason((run.plan.dedupe as { key: MatchKey }).key));
      else if (existing + accepted.length >= limit) report("over_limit", `The workbook reached its limit of ${limit.toLocaleString("en-US")} rows`);
      else {
        // A sheet row also keeps how it is recognised again, and where it was in the sheet when it was read.
        accepted.push({ ...outcome, origin: row.identity ? { rowKey: row.identity.key, sheetRow: row.line } : {} });
        if (row.identity?.key) remembered.push(row.identity.key);
        if (outcome.key !== null) keys.add(outcome.key);
      }
    }

    if (accepted.length) {
      const [last] = await tx.select({ position: max(workbookRows.position) }).from(workbookRows).where(eq(workbookRows.workbookId, run.workbookId));
      const first = (last?.position ?? -1) + 1;
      const inserted = (await tx.execute(sql`
        INSERT INTO workbook_rows (workbook_id, position, source)
        SELECT ${run.workbookId}::uuid, x.p, ${run.source}::text::jsonb || x.origin
        FROM jsonb_to_recordset(${JSON.stringify(accepted.map((row, i) => ({ p: first + i, origin: row.origin })))}::text::jsonb) AS x (p int, origin jsonb)
        RETURNING id, position`)) as unknown as Array<{ id: string | number; position: number }>;
      // Matched by position, which is unique within this chunk; the order of RETURNING is not relied on.
      const idAt = new Map(inserted.map((r) => [Number(r.position), Number(r.id)]));
      const cells = accepted.flatMap((row, i) => row.cells.map((cell) => ({ r: idAt.get(first + i)!, c: cell.columnId, v: cell.value })));
      for (let i = 0; i < cells.length; i += CHUNK_CELLS) {
        await tx.execute(sql`
          INSERT INTO workbook_cells (workbook_id, row_id, column_id, value, state)
          SELECT ${run.workbookId}::uuid, x.r, x.c, x.v, 'found'
          FROM jsonb_to_recordset(${JSON.stringify(cells.slice(i, i + CHUNK_CELLS))}::text::jsonb) AS x (r bigint, c uuid, v jsonb)`);
      }
      await refreshFormulas(tx, run.workbookId, [...idAt.values()]);
      await markRowSuppression(tx, run.workspaceId, run.workbookId, [...idAt.values()]);
      await tx.update(workbooks).set({ rowCount: existing + accepted.length, updatedAt: sql`now()` }).where(eq(workbooks.id, run.workbookId));
    }
    if (run.sheet) await rememberKeys(tx, run.sheet.sourceId, remembered);
    await recordChunk(tx, run.importId, counts, { processed: chunk.length, imported: accepted.length, alreadyImported }, issues);
    return keys;
  });
  for (const key of newKeys) run.keys?.add(key);
}

/** The queued import, marked as being worked on. Null when there is nothing to do. */
async function claim(db: Db, importId: string) {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const record = await lockImport(tx, importId);
    if (!record || (record.status !== "queued" && record.status !== "processing")) return null;
    await tx.update(workbookImports).set({ status: "processing", updatedAt: sql`now()` }).where(eq(workbookImports.id, importId));
    return record;
  });
}

/**
 * Works through a confirmed import and finishes it. Safe to call again at any point. Throws only for problems worth
 * retrying; anything else ends the import as failed.
 */
export async function processImport(db: Db, storage: ImportStorage, importId: string, directory?: ProspectDirectory, crm?: CrmAccess, sheets?: SheetsReader): Promise<void> {
  try {
    await attemptImport(db, storage, importId, directory, crm, sheets);
  } catch (error) {
    // A CRM that is busy or out of reach is not a failure of the import.
    if (error instanceof RetryLater) throw error;
    throw new ImportFailure(`Import ${importId} could not be processed`, error);
  }
}

async function attemptImport(db: Db, storage: ImportStorage, importId: string, directory?: ProspectDirectory, crm?: CrmAccess, sheets?: SheetsReader): Promise<void> {
  const found = await loadImport(db, importId);
  if (!found) return;
  if (FINISHED.has(found.record.status)) return housekeepImport(db, storage, importId);
  let record = await claim(db, importId);
  if (!record) return;
  if (!isFileSource(record.sourceType)) {
    try {
      if (isRecordSource(record.sourceType)) {
        if (!crm) throw new Error("a CRM or Apollo import needs access to it");
        await importFromCrm(db, crm, found.workspaceId, record);
      } else {
        if (!directory) throw new Error("adding prospects needs the prospect directory");
        await addProspects(db, directory, found.workspaceId, record);
      }
    } catch (error) {
      if (error instanceof Superseded) return;
      if (error instanceof ImportStopped) return finishImport(db, storage, importId, { status: "failed", code: error.code, message: error.message });
      throw error;
    }
    return finishImport(db, storage, importId, { status: "completed" });
  }

  if (record.sourceType === "google_sheets") {
    if (!sheets) throw new Error("a Google Sheets import needs access to Google");
    try {
      const prepared = await prepareSheetImport(db, storage, sheets, found.workspaceId, record);
      // A tab with no rows: there is nothing to add.
      if (!prepared) return finishImport(db, storage, importId, { status: "completed" });
      record = prepared;
    } catch (error) {
      if (error instanceof Superseded) return;
      if (error instanceof ImportStopped) return finishImport(db, storage, importId, { status: "failed", code: error.code, message: error.message });
      throw error;
    }
  }

  const plan = record.plan as unknown as ImportPlan;
  const sheet = record.sourceType === "google_sheets" ? (plan as SheetImportPlan).sheet : null;
  if (sheet && !record.sheetSourceId) {
    return finishImport(db, storage, importId, { status: "failed", code: "SHEET_FORGOTTEN", message: "This tab is no longer pulled from." });
  }
  const identify = sheet ? identifier(sheet.identity!) : null;
  const run: Run = {
    importId,
    workspaceId: found.workspaceId,
    workbookId: record.workbookId,
    plan,
    source: JSON.stringify({
      ...(sheet
        ? { type: "google_sheets", spreadsheetId: sheet.spreadsheetId, spreadsheetName: sheet.spreadsheetName, sheetId: sheet.sheetId, tabName: sheet.tabName, sourceId: record.sheetSourceId }
        : { type: "csv", fileName: record.fileName }),
      importId,
      importedAt: (record.confirmedAt ?? record.createdAt).toISOString(),
    }),
    keys: plan.dedupe.key === "none" ? null : new KeyIndex(record.workbookId, plan.dedupe.columnId, plan.dedupe.key),
    erased: new Map(),
    ...(sheet ? { sheet: { ...sheet, sourceId: record.sheetSourceId!, sheets: sheets! } } : {}),
  };
  const done = countsOf(record.counts).processed;
  const fileKey = record.fileKey;
  const size = Math.max(MIN_CHUNK_ROWS, Math.min(CHUNK_ROWS, Math.floor(CHUNK_CELLS / plan.columns.length)));

  try {
    await withTempFile(async (file) => {
      const stored = fileKey ? await storage.open(fileKey) : null;
      if (!stored) throw new ImportStopped("FILE_MISSING", "The uploaded file is no longer available. Upload it again.");
      await saveStream(stored, file);
      // The long first read happens before any lock is taken.
      await run.keys?.refresh(db);
      let chunk: Pending[] = [];
      let n = -1; // The header line is record 0.
      // A value holding line breaks takes several lines of the file, but one row of a sheet.
      let extraLines = 0;
      for await (const row of csvRecords(file, plan.delimiter)) {
        n += 1;
        const sheetRow = row.line - extraLines;
        extraLines += row.values.reduce((sum, v) => sum + (v.match(/\n/g)?.length ?? 0), 0);
        if (n === 0) continue;
        // Every row is identified, also those already dealt with: what came before tells rows apart.
        const identity = identify?.(row.values);
        if (n <= done) continue;
        chunk.push({ ...row, record: n, ...(identity ? { identity, line: sheetRow } : {}) });
        if (chunk.length === size) {
          await importChunk(db, run, chunk);
          chunk = [];
        }
      }
      if (chunk.length) await importChunk(db, run, chunk);
    });
  } catch (error) {
    if (error instanceof Superseded) return;
    if (error instanceof ImportStopped) return finishImport(db, storage, importId, { status: "failed", code: error.code, message: error.message });
    // The file was checked when it was uploaded, so this is the stored copy being damaged.
    if (error instanceof CsvFileError) return finishImport(db, storage, importId, { status: "failed", code: "FILE_UNREADABLE", message: error.message });
    throw error;
  }
  await finishImport(db, storage, importId, { status: "completed" });
}

/** One attempt by the background worker. After the last one the import is marked failed. */
export async function runImportJob(db: Db, storage: ImportStorage, importId: string, lastAttempt: boolean, directory?: ProspectDirectory, crm?: CrmAccess, sheets?: SheetsReader): Promise<void> {
  try {
    await processImport(db, storage, importId, directory, crm, sheets);
  } catch (error) {
    // A busy CRM is left for the sweep to try again later; it gives up only after hours.
    if (lastAttempt && !(error instanceof RetryLater)) {
      const sourceType = (await loadImport(db, importId).catch(() => null))?.record.sourceType ?? "csv";
      await finishImport(db, storage, importId, { status: "failed", code: "IMPORT_FAILED", message: failedMessage(sourceType) }).catch((failure) =>
        // The sweep ends it later.
        log.error("could not mark an import failed", undefined, { importId, failure: describeFailure(failure) })
      );
    }
    throw error;
  }
}

/** What the report's first column counts. */
const positionLabel = (sourceType: string) => {
  if (sourceType === "google_sheets") return "Row in sheet";
  return sourceType === "csv" ? "Line in file" : "Position in selection";
};
/** The report's other columns: those of the file or selection, after the record's id for a CRM or Apollo. */
function reportHeaders(record: { sourceType: string; plan: unknown }): string[] {
  const headers = (record.plan as ImportPlan | null)?.headers ?? [];
  if (!isRecordSource(record.sourceType)) return headers;
  return [record.sourceType === "apollo" ? "Apollo contact ID" : "CRM record ID", ...headers];
}

const RESULT_LABEL: Record<Issue["kind"], string> = {
  duplicate: "Duplicate",
  invalid: "Invalid value",
  malformed: "Malformed row",
  skipped: "Skipped",
  over_limit: "Over the row limit",
};

/**
 * Writes the downloadable report from the recorded issues, stores it and notes it on the import. False when there is
 * nothing to report. The issues are removed only by the caller, once the report is safely stored.
 */
async function writeReport(db: Db, storage: ImportStorage, workspaceId: string, importId: string, headers: string[], position: string): Promise<boolean> {
  const [any] = await db.select({ record: workbookImportIssues.record }).from(workbookImportIssues).where(eq(workbookImportIssues.importId, importId)).limit(1);
  if (!any) return false;
  const key = reportKey(workspaceId, importId);
  await withTempFile(async (file) => {
    const out = await open(file, "w", 0o600);
    try {
      // A byte-order mark makes spreadsheet programs read the file as UTF-8.
      await out.write(`\uFEFF${csvLine([position, "Result", "Reason", ...headers])}`);
      let after = 0;
      for (;;) {
        const page = await db
          .select()
          .from(workbookImportIssues)
          .where(and(eq(workbookImportIssues.importId, importId), gt(workbookImportIssues.record, after)))
          .orderBy(asc(workbookImportIssues.record))
          .limit(REPORT_PAGE);
        if (page.length) await out.write(page.map((i) => csvLine([String(i.line), RESULT_LABEL[i.kind], i.reason, ...i.values])).join(""));
        if (page.length < REPORT_PAGE) break;
        after = page[page.length - 1]!.record;
      }
    } finally {
      await out.close();
    }
    await storage.put(key, file);
  });
  await db.update(workbookImports).set({ errorReportFile: key }).where(eq(workbookImports.id, importId));
  return true;
}

export type ImportOutcome = { status: "completed" } | { status: "failed"; code: string; message: string };

/**
 * Records how an import ended, inside the caller's transaction, which holds the import's row lock. The caller has dealt
 * with the report, or says it has not (`reported`), and does the housekeeping once this is saved.
 */
export async function endImport(tx: Db, workspaceId: string, record: typeof workbookImports.$inferSelect, outcome: ImportOutcome, reported: boolean): Promise<void> {
  const importId = record.id;
  await tx
    .update(workbookImports)
    .set({
      status: outcome.status,
      error: outcome.status === "failed" ? { code: outcome.code, message: outcome.message } : null,
      preview: null,
      finishedAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(eq(workbookImports.id, importId));
  if (reported) await tx.delete(workbookImportIssues).where(eq(workbookImportIssues.importId, importId));
  await tx.delete(workbookImportItems).where(eq(workbookImportItems.importId, importId));
  const counted = countsOf(record.counts);
  const added = counted.imported;
  // An Apollo import is recorded however it ends, with what became of every record (WB2-024).
  const apollo = record.sourceType === "apollo";
  const sheet = record.sourceType === "google_sheets" ? ((record.plan as unknown as SheetImportPlan | null)?.sheet ?? null) : null;
  if (sheet && record.sheetSourceId && outcome.status === "completed") {
    await tx.update(workbookSheetSources).set({ lastPulledAt: sql`now()`, updatedAt: sql`now()` }).where(eq(workbookSheetSources.id, record.sheetSourceId));
  }
  if (added > 0 || apollo || sheet) {
    const [workbook] = await tx.select({ rowCount: workbooks.rowCount }).from(workbooks).where(eq(workbooks.id, record.workbookId));
    const requestId = (record.plan as unknown as ImportPlan | null)?.requestId ?? undefined;
    const from = isRecordSource(record.sourceType) ? (record.plan as unknown as CrmImportPlan).crm : null;
    await recordWorkbookActivity(tx, { workspaceId, userId: record.createdBy, requestId }, record.workbookId, {
      action: "workbook.rows.added",
      after: {
        source: record.sourceType,
        rows: added,
        rowCount: workbook?.rowCount ?? added,
        ...(from ? { object: from.object, ...(from.viewName ? { viewName: from.viewName } : {}) } : {}),
        ...(sheet ? { spreadsheetName: sheet.spreadsheetName, tabName: sheet.tabName, pull: sheet.pull, alreadyImported: counted.alreadyImported ?? 0 } : {}),
        ...(apollo || sheet ? { status: outcome.status, duplicates: counted.duplicates, skipped: counted.skipped, failed: counted.failed } : {}),
      },
      channel: "worker",
    });
  }
}

/**
 * Ends an import once: writes the report, records the rows added in the activity log, then removes the uploaded file.
 * The first outcome stands.
 */
export async function finishImport(db: Db, storage: ImportStorage, importId: string, outcome: ImportOutcome): Promise<void> {
  const found = await loadImport(db, importId);
  if (!found) return;
  if (!FINISHED.has(found.record.status)) {
    const headers = reportHeaders(found.record);
    const reportedUpTo = countsOf(found.record.counts).processed;
    let reported = false;
    try {
      reported = await writeReport(db, storage, found.workspaceId, importId, headers, positionLabel(found.record.sourceType));
    } catch (error) {
      // A completed import comes with its report, so try the whole step again. A failure is recorded regardless; the
      // sweep writes its report later.
      if (outcome.status === "completed") throw error;
      log.error("could not write the import report", undefined, { importId, failure: describeFailure(error) });
    }
    await db.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Db;
      await lockAgainstErasure(tx, found.workspaceId, "copier");
      const record = await lockImport(tx, importId);
      if (!record || FINISHED.has(record.status)) return;
      // A chunk landed while the report was being written: whoever is still working on it will finish it.
      if (countsOf(record.counts).processed !== reportedUpTo) return;
      await endImport(tx, found.workspaceId, record, outcome, reported);
    });
  }
  await housekeepImport(db, storage, importId);
}

/**
 * What a finished import may still owe: its report, and the removal of the uploaded file. Failures are logged and left
 * for the sweep.
 */
export async function housekeepImport(db: Db, storage: ImportStorage, importId: string): Promise<void> {
  const found = await loadImport(db, importId);
  if (!found || !FINISHED.has(found.record.status)) return;
  try {
    const headers = reportHeaders(found.record);
    if (await writeReport(db, storage, found.workspaceId, importId, headers, positionLabel(found.record.sourceType))) {
      await db.delete(workbookImportIssues).where(eq(workbookImportIssues.importId, importId));
    }
  } catch (error) {
    log.error("could not write the import report", undefined, { importId, failure: describeFailure(error) });
  }
  if (!found.record.fileKey) return;
  try {
    await storage.remove(found.record.fileKey);
    await db.update(workbookImports).set({ fileKey: null }).where(eq(workbookImports.id, importId));
  } catch (error) {
    log.error("could not remove an uploaded import file", undefined, { importId, failure: describeFailure(error) });
  }
}

export interface SweepResult {
  expired: number;
  requeued: number;
  gaveUp: number;
  cleaned: number;
}

/**
 * Looks after imports nothing else will: ones never confirmed, ones whose background job was lost, and finished ones
 * that still hold a file.
 */
export async function sweepImports(db: Db, storage: ImportStorage, queue: ImportQueue, now = new Date()): Promise<SweepResult> {
  const before = (ms: number) => new Date(now.getTime() - ms);
  const expired = await db
    .update(workbookImports)
    .set({
      status: "cancelled",
      error: { code: "EXPIRED", message: "The import was not confirmed within 24 hours, so what was read for it was removed. Start it again." },
      preview: null,
      finishedAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(and(anyImport, eq(workbookImports.status, "awaiting_confirmation"), lt(workbookImports.createdAt, before(ABANDONED_AFTER_MS))))
    .returning({ id: workbookImports.id });

  const stalled = await db
    .select({ id: workbookImports.id, sourceType: workbookImports.sourceType, confirmedAt: workbookImports.confirmedAt, workspaceId: workbooks.workspaceId })
    .from(workbookImports)
    .innerJoin(workbooks, eq(workbooks.id, workbookImports.workbookId))
    .where(and(anyImport, inArray(workbookImports.status, ["queued", "processing"]), lt(workbookImports.updatedAt, before(REQUEUE_AFTER_MS))));
  let requeued = 0;
  let gaveUp = 0;
  for (const item of stalled) {
    try {
      if (item.confirmedAt && item.confirmedAt < before(GIVE_UP_AFTER_MS)) {
        await finishImport(db, storage, item.id, { status: "failed", code: "IMPORT_STALLED", message: failedMessage(item.sourceType) });
        gaveUp += 1;
      } else {
        await queue.enqueue({ importId: item.id, workspaceId: item.workspaceId });
        requeued += 1;
      }
    } catch (error) {
      log.error("could not recover a stalled import", undefined, { importId: item.id, failure: describeFailure(error) });
    }
  }

  const finished = and(anyImport, isNotNull(workbookImports.finishedAt));
  const holdingFile = await db.select({ id: workbookImports.id }).from(workbookImports).where(and(finished, isNotNull(workbookImports.fileKey)));
  // Issues are removed when a report is written, so any left on a finished import still need one.
  const unreported = await db
    .selectDistinct({ id: workbookImports.id })
    .from(workbookImportIssues)
    .innerJoin(workbookImports, eq(workbookImports.id, workbookImportIssues.importId))
    .where(finished);
  const leftovers = [...new Set([...holdingFile, ...unreported].map((item) => item.id))];
  for (const id of leftovers) await housekeepImport(db, storage, id);

  await removeStaleTempFiles(STALE_TEMP_AFTER_MS);
  return { expired: expired.length, requeued, gaveUp, cleaned: leftovers.length };
}
