import { WORKBOOKS_V2_BLOCKED_KEY, invalidateWorkspaceAccess } from "@skout/auth";
import { schema, type Db } from "@skout/db";

/**
 * Switches Workbooks V2 off for a workspace, as the operations route does: its own grant is withdrawn and the open beta,
 * which every other workspace has, is blocked for it. A grant (`feature.workbooks_v2` true) switches it back on.
 */
export async function switchWorkbooksV2Off(db: Db, workspaceId: string) {
  for (const [key, value] of [["feature.workbooks_v2", false], [WORKBOOKS_V2_BLOCKED_KEY, true]] as const) {
    await db
      .insert(schema.entitlements)
      .values({ workspaceId, key, value, source: "test" })
      .onConflictDoUpdate({ target: [schema.entitlements.workspaceId, schema.entitlements.key], set: { value } });
  }
  invalidateWorkspaceAccess(workspaceId);
}
