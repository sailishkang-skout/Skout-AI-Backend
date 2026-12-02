import { and, asc, eq, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { columnsOf } from "./workbook-rows.service.js";
import type { RowFilter, RowSort } from "./workbook-rows.query.js";
import { WorkbookV2Error, findLiveWorkbook, lockLiveWorkbook } from "./workbook-v2.service.js";

/**
 * Saved views (WB2-072; Workbooks PRD GRID-5): a named filter, sort and set of hidden columns, shared by everyone in
 * the workspace who can open the workbook. A view holds settings only; the rows it shows are still asked for through
 * the rows query, which checks them again.
 */
const { workbookViews } = schema;

export const MAX_VIEWS = 50;

export interface ViewSettings {
  filters: RowFilter[];
  sorts: RowSort[];
  hiddenColumns: string[];
}

export interface ViewDto extends ViewSettings {
  id: string;
  name: string;
  updatedAt: string;
}

const toDto = (v: typeof workbookViews.$inferSelect): ViewDto => ({
  id: v.id,
  name: v.name,
  filters: v.filters as RowFilter[],
  sorts: v.sorts as RowSort[],
  hiddenColumns: v.hiddenColumns,
  updatedAt: v.updatedAt.toISOString(),
});

export async function listViews(db: Db, workspaceId: string, workbookId: string): Promise<ViewDto[]> {
  await findLiveWorkbook(db, workspaceId, workbookId);
  const found = await db.select().from(workbookViews).where(eq(workbookViews.workbookId, workbookId)).orderBy(asc(workbookViews.createdAt), asc(workbookViews.id));
  return found.map(toDto);
}

/** Every column a view names must be this workbook's. */
async function checkColumns(tx: Db, workbookId: string, settings: Partial<ViewSettings>) {
  const named = [
    ...(settings.hiddenColumns ?? []),
    ...[...(settings.filters ?? []), ...(settings.sorts ?? [])].flatMap((entry) => ("columnId" in entry && entry.columnId ? [entry.columnId] : [])),
  ];
  if (!named.length) return;
  const columns = await columnsOf(tx, workbookId);
  const unknown = [...new Set(named.filter((id) => !columns.has(id.toLowerCase())))];
  if (unknown.length) throw new WorkbookV2Error("UNKNOWN_COLUMN", 422, "This workbook has no such column", { columnIds: unknown });
}

async function checkName(tx: Db, workbookId: string, name: string, except?: string) {
  const [taken] = await tx
    .select({ id: workbookViews.id })
    .from(workbookViews)
    .where(and(eq(workbookViews.workbookId, workbookId), sql`lower(${workbookViews.name}) = lower(${name})`, except ? sql`${workbookViews.id} <> ${except}::uuid` : sql`true`));
  if (taken) throw new WorkbookV2Error("VIEW_NAME_TAKEN", 409, "This workbook already has a view with that name.");
}

/** One change at a time for a workbook, so two cannot take the same name or pass the limit together. */
function locked<T>(db: Db, workspaceId: string, workbookId: string, work: (tx: Db) => Promise<T>): Promise<T> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await lockLiveWorkbook(tx, workspaceId, workbookId);
    return work(tx);
  });
}

export async function createView(db: Db, workspaceId: string, workbookId: string, input: { name: string } & ViewSettings): Promise<ViewDto> {
  return locked(db, workspaceId, workbookId, async (tx) => {
    const existing = await tx.select({ id: workbookViews.id }).from(workbookViews).where(eq(workbookViews.workbookId, workbookId));
    if (existing.length >= MAX_VIEWS) throw new WorkbookV2Error("VIEW_LIMIT_EXCEEDED", 422, `A workbook can have ${MAX_VIEWS} saved views.`, { limit: MAX_VIEWS });
    await checkName(tx, workbookId, input.name);
    await checkColumns(tx, workbookId, input);
    const [made] = await tx.insert(workbookViews).values({ workbookId, name: input.name, filters: input.filters, sorts: input.sorts, hiddenColumns: input.hiddenColumns }).returning();
    return toDto(made!);
  });
}

export async function updateView(db: Db, workspaceId: string, workbookId: string, viewId: string, patch: { name?: string } & Partial<ViewSettings>): Promise<ViewDto> {
  return locked(db, workspaceId, workbookId, async (tx) => {
    if (patch.name !== undefined) await checkName(tx, workbookId, patch.name, viewId);
    await checkColumns(tx, workbookId, patch);
    const [changed] = await tx
      .update(workbookViews)
      .set({ name: patch.name, filters: patch.filters, sorts: patch.sorts, hiddenColumns: patch.hiddenColumns, updatedAt: sql`now()` })
      .where(and(eq(workbookViews.workbookId, workbookId), eq(workbookViews.id, viewId)))
      .returning();
    if (!changed) throw new WorkbookV2Error("NOT_FOUND", 404, "View not found");
    return toDto(changed);
  });
}

export async function deleteView(db: Db, workspaceId: string, workbookId: string, viewId: string): Promise<{ id: string }> {
  return locked(db, workspaceId, workbookId, async (tx) => {
    const [gone] = await tx.delete(workbookViews).where(and(eq(workbookViews.workbookId, workbookId), eq(workbookViews.id, viewId))).returning({ id: workbookViews.id });
    if (!gone) throw new WorkbookV2Error("NOT_FOUND", 404, "View not found");
    return gone;
  });
}
