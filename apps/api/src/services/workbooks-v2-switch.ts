import { eq } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { workbookCreditHolds, type HoldsSetting } from "./workbook-credit-holds.js";

/**
 * Switching Workbooks V2 on makes a workspace's old workbooks read-only (WB2-100). Where new enrichment runs can't start
 * (no credit reservations: `workbookCreditHolds`), that leaves a workspace with old workbooks able to run neither.
 */
export const STRANDED_MESSAGE =
  "This workspace has old workbooks, and new enrichment runs can't start in this environment yet (shared credit reservations don't support workbooks). Switching Workbooks V2 on would leave it unable to run either. To switch it on anyway, for a test workspace, send accept_old_workbooks_read_only: true.";

export async function wouldStrandOldWorkbooks(db: Db, workspaceId: string, nodeEnv: string, holds?: HoldsSetting): Promise<boolean> {
  if (workbookCreditHolds(db, nodeEnv, holds)) return false;
  const { enrichmentWorkbooks } = schema;
  const [old] = await db.select({ id: enrichmentWorkbooks.id }).from(enrichmentWorkbooks).where(eq(enrichmentWorkbooks.workspaceId, workspaceId)).limit(1);
  return Boolean(old);
}
