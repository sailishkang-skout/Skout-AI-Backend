import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { count, desc, eq, inArray, max } from "drizzle-orm";
import { schema, scopedTo, type Db } from "@skout/db";
import { writeCopsAudit } from "./cops-platform.service.js";
import { legacyWorkbooksArchived } from "./legacy-workbook-access.js";
import { ERASED_TARGET } from "./legacy-workbook-erased.js";
import { LEGACY_ENTITY, conversionDto, convertedWorkbookGone, type ConversionDto } from "./legacy-workbook-conversion.service.js";
import { erasedPeople, findLegacyWorkbook, isErased, legacyColumns, legacyRuns, loadPeople, type LegacyWorkbook } from "./legacy-workbook-data.js";
import type { LegacyPerson } from "./legacy-workbook-mapping.js";
import { csvLine } from "./workbook-import-csv.js";
import { WorkbookV2Error, type WorkbookActor } from "./workbook-v2.service.js";

/** The archive of old workbooks (WB2-100): what there is, and its past results as a file. Reads only. */
const { enrichmentWorkbooks, enrichmentWorkbookRuns, workbookLegacyConversions } = schema;

export interface ArchivedWorkbook {
  id: string;
  name: string;
  fields: string[];
  runs: number;
  lastRunAt: string | null;
  createdAt: string;
  conversion: ConversionDto | null;
}

async function describe(db: Db, workspaceId: string, books: LegacyWorkbook[]): Promise<ArchivedWorkbook[]> {
  if (!books.length) return [];
  const ids = books.map((b) => b.id);
  const runs = await db
    .select({ id: enrichmentWorkbookRuns.workbookId, n: count(), last: max(enrichmentWorkbookRuns.queuedAt) })
    .from(enrichmentWorkbookRuns)
    .where(scopedTo(enrichmentWorkbookRuns, workspaceId, inArray(enrichmentWorkbookRuns.workbookId, ids)))
    .groupBy(enrichmentWorkbookRuns.workbookId);
  const conversions = await db.select().from(workbookLegacyConversions).where(scopedTo(workbookLegacyConversions, workspaceId, inArray(workbookLegacyConversions.legacyWorkbookId, ids)));
  const runsOf = new Map(runs.map((r) => [r.id, r]));
  const converted = new Map<string, ConversionDto>();
  for (const row of conversions) {
    const gone = await convertedWorkbookGone(db, row);
    converted.set(row.legacyWorkbookId, conversionDto(row, gone));
  }
  return books.map((b) => ({
    id: b.id,
    name: b.name,
    fields: b.fields,
    runs: runsOf.get(b.id)?.n ?? 0,
    lastRunAt: runsOf.get(b.id)?.last?.toISOString() ?? null,
    createdAt: b.createdAt.toISOString(),
    conversion: converted.get(b.id) ?? null,
  }));
}

/** Empty for a workspace whose old workbooks are still in use. */
export async function listArchive(db: Db, workspaceId: string, page: number, pageSize: number) {
  if (!(await legacyWorkbooksArchived(db, workspaceId))) return { data: [], total: 0, page, pageSize };
  const where = scopedTo(enrichmentWorkbooks, workspaceId);
  const [books, [total]] = await Promise.all([
    db.select().from(enrichmentWorkbooks).where(where).orderBy(desc(enrichmentWorkbooks.createdAt), desc(enrichmentWorkbooks.id)).limit(pageSize).offset((page - 1) * pageSize),
    db.select({ n: count() }).from(enrichmentWorkbooks).where(where),
  ]);
  return { data: await describe(db, workspaceId, books), total: total?.n ?? 0, page, pageSize };
}

export async function getArchived(db: Db, workspaceId: string, id: string): Promise<ArchivedWorkbook> {
  const book = await findLegacyWorkbook(db, workspaceId, id);
  if (!(await legacyWorkbooksArchived(db, workspaceId))) throw new WorkbookV2Error("NOT_FOUND", 404, "Workbook not found");
  return (await describe(db, workspaceId, [book]))[0]!;
}

const CHUNK = 500;
const HEADINGS = ["Run", "Run started", "Run status", "Full name", "Title", "Company", "Company domain", "LinkedIn URL", "Result", "Company name found", "Industry", "Employees", "HQ city", "HQ country", "Email", "Email status", "Phone"];

/** One person's row of one run: who they are now, and what that run stored. */
function line(person: LegacyPerson, columnIds: string[], run: { number: number; queuedAt: Date; status: string }): string {
  const text = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "");
  const job = person.jobs[0];
  const result = (field: string) => job?.results.find((r) => r.field === field);
  const firm = (result("company")?.valueJson ?? {}) as Record<string, unknown>;
  const s = person.snapshot;
  return csvLine([
    String(run.number),
    run.queuedAt.toISOString(),
    run.status,
    text(s.fullName),
    text(s.title),
    text(s.companyName),
    text(s.companyDomain),
    text(s.linkedinUrl),
    job?.status ?? "no result",
    text(firm.companyName),
    text(firm.industry),
    text(firm.employeeCount),
    text(firm.hqCity),
    text(firm.hqCountry),
    text(result("email")?.value),
    text(result("email_status")?.value),
    text(result("phone")?.value),
    ...columnIds.map((id) => {
      const value = person.values.find((v) => v.columnDefinitionId === id);
      return value?.status === "succeeded" ? text(value.value) : value?.status === "failed" ? "(failed)" : "";
    }),
  ]);
}

/**
 * Every past result of an archived workbook as CSV: a row for each person each run targeted, a chunk at a time. Who
 * provided a value is not included. Erased people are left out.
 */
export async function exportArchived(db: Db, actor: WorkbookActor, id: string): Promise<{ body: Readable; fileName: string }> {
  const book = await findLegacyWorkbook(db, actor.workspaceId, id);
  const runs = await legacyRuns(db, actor.workspaceId, book.id);
  const columns = await legacyColumns(db, actor.workspaceId, book.id);
  const erased = await erasedPeople(db, actor.workspaceId);
  await writeCopsAudit(db, {
    tenantId: actor.workspaceId,
    actor: actor.userId ? { type: "user", id: actor.userId } : { type: "integration", id: null },
    entityType: LEGACY_ENTITY,
    entityId: book.id,
    action: "legacy_workbook.exported",
    after: { format: "csv", runs: runs.length },
    correlationId: actor.requestId || randomUUID(),
    sourceChannel: "api",
  });
  const columnIds = columns.map((c) => c.id);
  async function* written() {
    yield csvLine([...HEADINGS, ...columns.map((c) => c.label)]);
    for (const [i, run] of runs.entries()) {
      const targets = (run.targetProspectIds as string[]).filter((id) => id !== ERASED_TARGET);
      for (let at = 0; at < targets.length; at += CHUNK) {
        // This run's results only.
        const people = await loadPeople(db, actor.workspaceId, [run], columnIds, targets.slice(at, at + CHUNK));
        yield people
          .filter((p) => !isErased(erased, p.prospectId, [p.snapshot.email, ...p.jobs.flatMap((j) => j.results.filter((r) => r.field === "email").map((r) => r.value))].flatMap((e) => (typeof e === "string" ? [e.trim().toLowerCase()] : []))))
          .map((p) => line(p, columnIds, { number: i + 1, queuedAt: run.queuedAt, status: run.status }))
          .join("");
      }
    }
  }
  const name = book.name.replace(/[^A-Za-z0-9 _-]/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "workbook";
  return { body: Readable.from(written(), { objectMode: false }), fileName: `${name}-archive.csv` };
}
