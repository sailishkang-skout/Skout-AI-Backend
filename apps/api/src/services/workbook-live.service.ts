import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { getMemberPermissions } from "@skout/auth";
import { CHANGE_RETENTION_MS, currentSnapshot, decodeCursor, encodeCursor } from "./workbook-cell-changes.js";
import { toCellDto, type CellDto } from "./workbook-rows.service.js";
import { liveRuns, type RunDto } from "./workbook-run-engine.js";
import { findLiveWorkbook } from "./workbook-v2.service.js";

/**
 * What has changed in a workbook since a browser last looked (WB2-055). A browser starts from the `cursor` of a rows
 * window and asks for changes from there; each answer carries the next cursor. A change is given the first time it can
 * be read and may be given again, and applying one twice does no harm, since it is the cell as it is now.
 *
 * When too much has changed, or the cursor is too old or not one of ours, the answer says `resync`: load the rows again.
 */
const { workbookCells, workspaceMembers, entitlements, publicWorkbookCellColumns } = schema;

export const CHANGE_LIMIT = 1_000;

export interface ChangeSet {
  cursor: string;
  /** Reload the rows: what changed is not all here. */
  resync: boolean;
  /** `cell` is null where there is no longer one. */
  cells: Array<{ rowId: number; columnId: string; cell: CellDto | null }>;
  /** Runs that are unfinished or just ended. */
  runs: RunDto[];
}

/** Whether this person may still watch workbooks in this workspace; asked again while they do. */
export async function mayWatch(db: Db, workspaceId: string, userId: string): Promise<boolean> {
  const [feature] = await db.select({ value: entitlements.value }).from(entitlements).where(and(eq(entitlements.workspaceId, workspaceId), eq(entitlements.key, "feature.workbooks_v2"))).limit(1);
  if (feature?.value !== true) return false;
  const [member] = await db.select({ id: workspaceMembers.userId }).from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId))).limit(1);
  return Boolean(member) && (await getMemberPermissions(db, workspaceId, userId)).includes("enrichment:read");
}

/** `news` is false when the answer holds nothing the browser hasn't been told. */
export async function readChanges(db: Db, workspaceId: string, workbookId: string, since?: string): Promise<{ changes: ChangeSet; news: boolean }> {
  return db.transaction(
    async (rawTx) => {
      const tx = rawTx as unknown as Db;
      await findLiveWorkbook(tx, workspaceId, workbookId);
      const snapshot = await currentSnapshot(tx);
      const runs = await liveRuns(tx, workbookId);
      const mark = createHash("sha256").update(JSON.stringify(runs)).digest("base64url").slice(0, 22);
      const answer = (resync: boolean, cells: ChangeSet["cells"] = []): ChangeSet => ({ cursor: encodeCursor({ snapshot, at: Date.now(), runs: mark }), resync, cells, runs });
      if (since === undefined) return { changes: answer(false), news: true };

      const from = decodeCursor(since);
      const [max, nowMax] = [from?.snapshot, snapshot].map((s) => (s ? BigInt(s.split(":")[1]!) : 0n)) as [bigint, bigint];
      // A cursor from further ahead than the database is (after a restore) says nothing about what was missed.
      if (!from || from.at < Date.now() - CHANGE_RETENTION_MS || max > nowMax) return { changes: answer(true), news: true };

      const changed = (await tx.execute(sql`
        SELECT row_id, column_id FROM workbook_cell_changes
        WHERE workbook_id = ${workbookId}::uuid AND xid >= pg_snapshot_xmin(${from.snapshot}::pg_snapshot) AND NOT pg_visible_in_snapshot(xid, ${from.snapshot}::pg_snapshot)
        ORDER BY xid, row_id, column_id LIMIT ${CHANGE_LIMIT + 1}`)) as unknown as Array<{ row_id: string | number; column_id: string }>;
      if (changed.length > CHANGE_LIMIT) return { changes: answer(true), news: true };
      if (!changed.length) return { changes: answer(false), news: from.runs !== mark };

      const keys = changed.map((c) => ({ rowId: Number(c.row_id), columnId: c.column_id }));
      const stored = await tx
        .select(publicWorkbookCellColumns)
        .from(workbookCells)
        .where(and(eq(workbookCells.workbookId, workbookId), inArray(workbookCells.rowId, [...new Set(keys.map((k) => k.rowId))]), inArray(workbookCells.columnId, [...new Set(keys.map((k) => k.columnId))])));
      const byKey = new Map(stored.map((c) => [`${c.rowId}:${c.columnId}`, c]));
      const cells = keys.map((k) => {
        const found = byKey.get(`${k.rowId}:${k.columnId}`);
        return { ...k, cell: found ? toCellDto(found) : null };
      });
      return { changes: answer(false, cells), news: true };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" }
  );
}
