import { randomUUID } from "node:crypto";
import type { Db } from "@skout/db";
import { writeCopsAudit } from "./cops-platform.service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const LEGACY_AUDIT_ENTITY = "legacy_workbook";

/** A record about an old workbook. With no workbook yet (one being created), it is filed under the workspace. */
export async function auditLegacyWorkbook(db: Db, actor: { workspaceId: string; userId: string | null; requestId?: string }, workbookId: string | undefined, action: string, after: Record<string, unknown>): Promise<void> {
  await writeCopsAudit(db, {
    tenantId: actor.workspaceId,
    actor: actor.userId && UUID.test(actor.userId) ? { type: "user", id: actor.userId } : { type: "integration", id: null },
    entityType: LEGACY_AUDIT_ENTITY,
    entityId: workbookId && UUID.test(workbookId) ? workbookId : actor.workspaceId,
    action,
    after,
    correlationId: actor.requestId || randomUUID(),
    sourceChannel: "api",
  });
}
