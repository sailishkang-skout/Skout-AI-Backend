import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@skout/db";

/**
 * Which cells runs have changed, so that open browsers can be told (WB2-055). One record per cell, holding the
 * transaction that last changed it: written in the same transaction as the cell, so a change is never announced before
 * it can be read, and none is missed.
 */
const upsert = sql`ON CONFLICT (workbook_id, row_id, column_id) DO UPDATE SET xid = pg_current_xact_id(), changed_at = now()`;

/** `write` (an insert, update or delete on workbook_cells) together with a record of every cell it touched. */
export function trackingCellChanges(write: SQL): SQL {
  return sql`WITH changed AS (${write} RETURNING workbook_cells.workbook_id, workbook_cells.row_id, workbook_cells.column_id)
    INSERT INTO workbook_cell_changes (workbook_id, row_id, column_id) SELECT workbook_id, row_id, column_id FROM changed ${upsert}`;
}

/** Records changes to a column's cells; call it in the transaction that writes them. */
export async function recordCellChanges(tx: Db, workbookId: string, columnId: string, rowIds: number[]): Promise<void> {
  if (!rowIds.length) return;
  await tx.execute(sql`
    INSERT INTO workbook_cell_changes (workbook_id, row_id, column_id)
    SELECT ${workbookId}::uuid, x::bigint, ${columnId}::uuid FROM jsonb_array_elements_text(${JSON.stringify(rowIds)}::text::jsonb) AS x
    ${upsert}`);
}

/** Where a browser has read up to: the database snapshot it saw, when, and a mark of the runs it was last told about. */
export interface ChangeCursor {
  snapshot: string;
  at: number;
  runs: string;
}

export const encodeCursor = (cursor: ChangeCursor) => Buffer.from(JSON.stringify([cursor.snapshot, cursor.at, cursor.runs])).toString("base64url");

/** Null for anything this server didn't write, which the reader answers by starting afresh. */
export function decodeCursor(text: string): ChangeCursor | null {
  try {
    const [snapshot, at, runs] = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as unknown[];
    if (typeof snapshot !== "string" || typeof at !== "number" || typeof runs !== "string" || !isSnapshot(snapshot)) return null;
    return { snapshot, at, runs };
  } catch {
    return null;
  }
}

/** The shape Postgres accepts as a snapshot, checked here so that a made-up one never reaches the database. */
function isSnapshot(text: string): boolean {
  const parts = /^([1-9]\d{0,18}):([1-9]\d{0,18}):((?:[1-9]\d{0,18}(?:,[1-9]\d{0,18})*)?)$/.exec(text);
  if (!parts) return false;
  const [min, max] = [BigInt(parts[1]!), BigInt(parts[2]!)];
  let last = min - 1n;
  return min <= max && max < 2n ** 62n && (parts[3] ? parts[3].split(",") : []).every((x) => {
    const id = BigInt(x);
    const ok = id > last && id < max;
    last = id;
    return ok;
  });
}

/** A browser further behind than this reloads instead of replaying. */
export const CHANGE_RETENTION_MS = 24 * 60 * 60_000;

export async function pruneCellChanges(db: Db): Promise<void> {
  // An hour longer than a cursor is honoured for, so one that is accepted never finds its changes gone.
  await db.execute(sql`DELETE FROM workbook_cell_changes WHERE changed_at < now() - make_interval(secs => ${CHANGE_RETENTION_MS / 1000 + 3600})`);
}

/** The transaction's snapshot; take it in the same repeatable-read transaction as what is read alongside it. */
export async function currentSnapshot(tx: Db): Promise<string> {
  const [row] = (await tx.execute(sql`SELECT pg_current_snapshot()::text AS snapshot`)) as unknown as Array<{ snapshot: string }>;
  return row!.snapshot;
}
