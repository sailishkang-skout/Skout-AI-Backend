import { and, eq, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { HttpError } from "../utils/http.js";

/**
 * Whether a workspace's old workbooks are archived (WB2-100; Workbooks PRD MIG-1). They are from the moment Workbooks
 * V2 is switched on for it (entitlement `feature.workbooks_v2`): until then the old workbooks work as before. Archived
 * means read-only: nothing runs, nothing is activated or edited, and everything can still be read, exported and
 * converted.
 */
export const ARCHIVED_CODE = "WORKBOOK_ARCHIVED";
export const ARCHIVED_MESSAGE = "This workbook is archived and read-only. Use “Convert to new workbook” (Workbooks → Archived workbooks) to keep working with it.";

export async function legacyWorkbooksArchived(db: Db, workspaceId: string): Promise<boolean> {
  const { entitlements } = schema;
  const [row] = await db.select({ value: entitlements.value }).from(entitlements).where(and(eq(entitlements.workspaceId, workspaceId), eq(entitlements.key, "feature.workbooks_v2"))).limit(1);
  return row?.value === true;
}

/**
 * Orders erasures against conversions (SEC-8). An erasure holds this alone, conversions share it while they read who
 * to copy and write them, so a conversion sees either all of an erasure or none of it. Held until the transaction ends;
 * take it before any row lock.
 */
export async function lockAgainstErasure(tx: Db, workspaceId: string, as: "eraser" | "copier"): Promise<void> {
  const key = sql`hashtextextended(${`legacy-erasure:${workspaceId}`}, 0)`;
  await tx.execute(as === "eraser" ? sql`SELECT pg_advisory_xact_lock(${key})` : sql`SELECT pg_advisory_xact_lock_shared(${key})`);
}

export class WorkbookArchivedError extends HttpError {
  constructor() {
    super(ARCHIVED_CODE, 409, { message: ARCHIVED_MESSAGE });
  }
}

/** Called by everything that would change or run an old workbook, whichever way it was reached. */
export async function assertLegacyWritable(db: Db, workspaceId: string): Promise<void> {
  if (await legacyWorkbooksArchived(db, workspaceId)) throw new WorkbookArchivedError();
}
