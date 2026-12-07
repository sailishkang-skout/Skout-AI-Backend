import { and, asc, eq, gt, inArray } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { names, isEmpty, wantedOf, type ErasureSubject, type Wanted } from "./workbook-erasure.service.js";
import { IMPORT_SOURCE_TYPES, countsOf, isFileSource, isRecordSource } from "./workbook-import-core.js";
import { CsvFileError, csvRecords } from "./workbook-import-csv.js";
import type { ImportPlan } from "./workbook-import-plan.js";
import { endImport } from "./workbook-import-runner.js";
import { saveStream, withTempFile, type ImportStorage } from "./workbook-import-storage.js";
import type { ProspectPlan } from "./workbook-prospect-runner.js";

/**
 * A person someone deletes is not put back by an import that was already under way (product decision, 4 December 2026).
 *
 * Nothing about them is kept to do it: there is no suppression record, so there is nothing to retain or expire. Instead,
 * while the deletion holds its locks, every import that could still add them is ended:
 * - a CSV file or copied sheet whose rows still to be added name them;
 * - a CRM or Apollo import, or a sheet not yet copied, because what it has still to read is not known;
 * - a smart list still being read, because it has no selection to take them out of.
 * Other additions from lists and Search carry a fixed selection, from which the deletion blanks them.
 *
 * Importing again afterwards is a person's own new choice, and adds what the source holds then.
 *
 * Data subject erasure is different and unchanged: it records a request, and imports under way screen against it
 * (`workbook-import-erasure.ts`).
 */
const { workbooks, workbookImports, workbookImportIssues } = schema;

export const PERSON_DELETED_CODE = "PERSON_DELETED";
export const PERSON_DELETED_MESSAGE =
  "This import was stopped because a person was deleted while it was running, and it could have added them back. Rows already imported are in the workbook. If you import again, it is a new import and adds what the source holds then.";

const ISSUE_PAGE = 2_000;

type ImportRecord = typeof workbookImports.$inferSelect;

/** What was read before the deletion's transaction, and for whom. */
export interface ImportScan {
  subject: ErasureSubject;
  /** By import and stored file: whether rows still to be added name the person. */
  files: Map<string, boolean>;
}

const underWay = (db: Db, workspaceId: string) =>
  db
    .select({ record: workbookImports })
    .from(workbookImports)
    .innerJoin(workbooks, eq(workbooks.id, workbookImports.workbookId))
    .where(and(eq(workbooks.workspaceId, workspaceId), inArray(workbookImports.sourceType, [...IMPORT_SOURCE_TYPES]), inArray(workbookImports.status, ["queued", "processing"])));

const fileOf = (record: ImportRecord) => `${record.id}:${record.fileKey}`;

/** Whether a row this import has still to add names the person. A file that can't be read counts as naming them. */
async function rowsStillName(storage: ImportStorage, record: ImportRecord, wanted: Wanted): Promise<boolean> {
  const stored = await storage.open(record.fileKey!);
  // Without its file the import can add nothing more; it ends itself.
  if (!stored) return false;
  const delimiter = (record.plan as unknown as ImportPlan | null)?.delimiter ?? ",";
  const done = countsOf(record.counts).processed;
  return withTempFile(async (file) => {
    await saveStream(stored, file);
    let n = -1; // The header line is record 0.
    try {
      for await (const row of csvRecords(file, delimiter)) {
        n += 1;
        if (n > 0 && n > done && row.values.some((value) => names(wanted, value))) return true;
      }
    } catch (error) {
      if (error instanceof CsvFileError) return true;
      throw error;
    }
    return false;
  });
}

/** Reads the stored files of imports under way, so that the deletion need not wait on storage while it holds its locks. */
export async function scanImportsUnderWay(db: Db, storage: ImportStorage | null, workspaceId: string, subject: ErasureSubject): Promise<ImportScan> {
  const scan: ImportScan = { subject, files: new Map() };
  if (!storage || isEmpty(subject)) return scan;
  for (const { record } of await underWay(db, workspaceId)) {
    if (isFileSource(record.sourceType) && record.fileKey) scan.files.set(fileOf(record), await rowsStillName(storage, record, wantedOf(subject)));
  }
  return scan;
}

const covers = (earlier: ErasureSubject, now: ErasureSubject) =>
  (["emails", "prospectIds", "linkedinKeys"] as const).every((kind) => now[kind].every((value) => earlier[kind].includes(value)));

async function couldRestore(storage: ImportStorage | null, record: ImportRecord, subject: ErasureSubject, scan: ImportScan): Promise<boolean> {
  if (isRecordSource(record.sourceType)) return true;
  if (!isFileSource(record.sourceType)) return (record.plan as unknown as ProspectPlan | null)?.collect === true;
  if (!record.fileKey || !storage) return true;
  const before = covers(scan.subject, subject) ? scan.files.get(fileOf(record)) : undefined;
  return before ?? rowsStillName(storage, record, wantedOf(subject));
}

/** Takes the person's values out of what the stopped import's report will be written from. */
async function dropIssuesNaming(tx: Db, importId: string, wanted: Wanted): Promise<void> {
  let after = 0;
  for (;;) {
    const issues = await tx
      .select({ record: workbookImportIssues.record, values: workbookImportIssues.values })
      .from(workbookImportIssues)
      .where(and(eq(workbookImportIssues.importId, importId), gt(workbookImportIssues.record, after)))
      .orderBy(asc(workbookImportIssues.record))
      .limit(ISSUE_PAGE);
    const named = issues.filter((issue) => (issue.values as string[]).some((value) => names(wanted, value))).map((issue) => issue.record);
    if (named.length) await tx.delete(workbookImportIssues).where(and(eq(workbookImportIssues.importId, importId), inArray(workbookImportIssues.record, named)));
    if (issues.length < ISSUE_PAGE) return;
    after = issues[issues.length - 1]!.record;
  }
}

/**
 * Ends the imports that could still add the person, and answers their ids; the caller does their housekeeping once the
 * deletion is saved. Call inside the deletion's transaction after `eraseFromWorkbooks`: by then no chunk of any import
 * is in progress (they wait on the same lock), and none can be confirmed, because every workbook is locked.
 */
export async function stopImportsThatCouldRestore(tx: Db, storage: ImportStorage | null, workspaceId: string, subject: ErasureSubject, scan: ImportScan): Promise<string[]> {
  if (isEmpty(subject)) return [];
  const ids = (await underWay(tx, workspaceId)).map((found) => found.record.id);
  if (!ids.length) return [];
  const locked = await tx
    .select()
    .from(workbookImports)
    .where(and(inArray(workbookImports.id, ids), inArray(workbookImports.status, ["queued", "processing"])))
    .orderBy(asc(workbookImports.id))
    .for("no key update");
  const stopped: string[] = [];
  for (const record of locked) {
    if (!(await couldRestore(storage, record, subject, scan))) continue;
    await dropIssuesNaming(tx, record.id, wantedOf(subject));
    await endImport(tx, workspaceId, record, { status: "failed", code: PERSON_DELETED_CODE, message: PERSON_DELETED_MESSAGE }, false);
    stopped.push(record.id);
  }
  return stopped;
}
