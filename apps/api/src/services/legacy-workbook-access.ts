import { and, eq } from "drizzle-orm";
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

export class WorkbookArchivedError extends HttpError {
  constructor() {
    super(ARCHIVED_CODE, 409, { message: ARCHIVED_MESSAGE });
  }
}

/** Called by everything that would change or run an old workbook, whichever way it was reached. */
export async function assertLegacyWritable(db: Db, workspaceId: string): Promise<void> {
  if (await legacyWorkbooksArchived(db, workspaceId)) throw new WorkbookArchivedError();
}
