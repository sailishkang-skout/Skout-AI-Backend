import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { evaluateRow, formulaReads, type FormulaCell, type FormulaResult } from "@skout/shared";
import { trackingCellChanges } from "./workbook-cell-changes.js";

/**
 * Keeps formula cells stored for every row (WB2-061; Workbooks PRD FX-2), so that sorting, filtering, conditions, runs
 * and exports read them like any other cell. Everything that writes cells calls this in the same transaction, with the
 * rows it touched; adding or changing a formula column works through them all. It calls nothing and costs nothing.
 */
const { workbookColumns, workbookCells, workbookRows } = schema;

export const FORMULA_BATCH = 2_000;
/** Formula work done without a break, after which other requests get their turn. */
export const FORMULA_SLICE_MS = 25;
/**
 * How long one change may spend on pattern formulas altogether. A pattern can be written to take its whole step limit
 * on every row; past this, its remaining cells say it takes too long. Mutable for tests.
 */
export const formulaLimits = { patternBudgetMs: 20_000 };

interface Wanted {
  r: number;
  c: string;
  v: unknown;
  s: "found" | "error";
  e: string | null;
}

/** The stored form of a result, or null where the cell holds nothing. */
const stored = (rowId: number, columnId: string, result: FormulaResult): Wanted | null =>
  !result.ok ? { r: rowId, c: columnId, v: null, s: "error", e: `formula_${result.error}` } : result.value === null ? null : { r: rowId, c: columnId, v: result.value, s: "found", e: null };

export async function refreshFormulas(tx: Db, workbookId: string, rows: number[] | "all"): Promise<void> {
  if (rows !== "all" && !rows.length) return;
  const columns = await tx.select({ id: workbookColumns.id, type: workbookColumns.type, config: workbookColumns.config }).from(workbookColumns).where(eq(workbookColumns.workbookId, workbookId));
  // A formula column not set up yet holds nothing.
  const formulas = columns.filter((c) => c.type === "formula" && typeof c.config.fn === "string");
  if (!formulas.length) return;
  // Writers of one row take turns, so that whoever comes second reads what the first wrote.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`workbook-formulas:${workbookId}`}, 0))`);

  const exists = new Set(columns.map((c) => c.id));
  const wantedColumns = [...new Set([...formulas.map((f) => f.id), ...formulas.flatMap((f) => formulaReads(f.config))])].filter((id) => exists.has(id));
  const formulaIds = new Set(formulas.map((f) => f.id));
  const wantedRows = rows === "all" ? null : [...new Set(rows)].sort((a, b) => a - b);
  const patterns = formulas.filter((f) => f.config.fn === "regex_extract");
  const others = formulas.filter((f) => f.config.fn !== "regex_extract");
  let patternMs = 0;
  let sliceStarted = performance.now();
  let after = 0;
  for (let offset = 0; ; offset += FORMULA_BATCH) {
    let batch: number[];
    if (wantedRows) batch = wantedRows.slice(offset, offset + FORMULA_BATCH);
    else {
      const found = await tx
        .select({ id: workbookRows.id })
        .from(workbookRows)
        .where(and(eq(workbookRows.workbookId, workbookId), gt(workbookRows.id, after)))
        .orderBy(asc(workbookRows.id))
        .limit(FORMULA_BATCH);
      batch = found.map((r) => r.id);
    }
    if (!batch.length) return;
    after = batch[batch.length - 1]!;
    // A row that has gone gets no cells.
    const present = wantedRows ? (await tx.select({ id: workbookRows.id }).from(workbookRows).where(and(eq(workbookRows.workbookId, workbookId), inArray(workbookRows.id, batch)))).map((r) => r.id) : batch;
    const cells = present.length
      ? await tx
          .select({ rowId: workbookCells.rowId, columnId: workbookCells.columnId, value: workbookCells.value, state: workbookCells.state, errorCode: workbookCells.errorCode })
          .from(workbookCells)
          .where(and(eq(workbookCells.workbookId, workbookId), inArray(workbookCells.rowId, present), inArray(workbookCells.columnId, wantedColumns)))
      : [];
    const byRow = new Map<number, Map<string, (typeof cells)[number]>>(present.map((id) => [id, new Map()]));
    for (const cell of cells) byRow.get(cell.rowId)?.set(cell.columnId, cell);

    const write: Wanted[] = [];
    const clear: Array<{ r: number; c: string }> = [];
    for (const [rowId, own] of byRow) {
      const inputs = new Map<string, FormulaCell>([...own].filter(([id]) => !formulaIds.has(id)));
      // Pattern work is what can be made slow, so it is timed, and stops once it has had its share.
      const spent = patterns.length > 0 && patternMs >= formulaLimits.patternBudgetMs;
      const started = performance.now();
      const results = evaluateRow(spent ? others : formulas, inputs, exists);
      const took = performance.now() - started;
      if (patterns.length) patternMs += took;
      if (spent) for (const pattern of patterns) results.set(pattern.id, { ok: false, error: "pattern_too_complex" });
      if (performance.now() - sliceStarted >= FORMULA_SLICE_MS) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        sliceStarted = performance.now();
      }
      for (const [columnId, result] of results) {
        const next = stored(rowId, columnId, result);
        const held = own.get(columnId);
        if (!next) {
          if (held) clear.push({ r: rowId, c: columnId });
        } else if (!held || held.state !== next.s || held.errorCode !== next.e || JSON.stringify(held.value) !== JSON.stringify(next.v)) write.push(next);
      }
    }
    if (write.length) {
      await tx.execute(
        trackingCellChanges(sql`
          INSERT INTO workbook_cells (workbook_id, row_id, column_id, value, state, error_code)
          SELECT ${workbookId}::uuid, x.r, x.c, x.v, x.s, x.e
          FROM jsonb_to_recordset(${JSON.stringify(write)}::text::jsonb) AS x (r bigint, c uuid, v jsonb, s text, e text)
          ON CONFLICT (workbook_id, row_id, column_id) DO UPDATE
          SET value = excluded.value, state = excluded.state, error_code = excluded.error_code, confidence = NULL, credits_charged = 0, found_via = NULL,
              verification = NULL, internal_provenance = NULL, updated_at = now()`)
      );
    }
    if (clear.length) {
      await tx.execute(
        trackingCellChanges(sql`
          DELETE FROM workbook_cells USING jsonb_to_recordset(${JSON.stringify(clear)}::text::jsonb) AS x (r bigint, c uuid)
          WHERE workbook_cells.workbook_id = ${workbookId}::uuid AND workbook_cells.row_id = x.r AND workbook_cells.column_id = x.c`)
      );
    }
    if (wantedRows ? offset + FORMULA_BATCH >= wantedRows.length : batch.length < FORMULA_BATCH) return;
  }
}

/**
 * The columns a column's run really waits for: those it reads, and through any formula among them, those the formula
 * reads (WB2-054).
 */
export function throughFormulas(columnIds: string[], columns: ReadonlyArray<{ id: string; type: string; config: Record<string, unknown> }>, self: string): string[] {
  const byId = new Map(columns.map((c) => [c.id, c]));
  const found = new Set<string>();
  const queue = [...columnIds];
  while (queue.length) {
    const id = queue.pop()!;
    if (found.has(id) || id === self) continue;
    found.add(id);
    const column = byId.get(id);
    if (column?.type === "formula") queue.push(...formulaReads(column.config));
  }
  return [...found];
}
