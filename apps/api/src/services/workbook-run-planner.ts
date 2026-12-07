import { createHash } from "node:crypto";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { createLogger } from "@skout/observability";
import type { CredentialSource } from "@skout/pal";
import type { Env } from "../config/env.js";
import { availableCredits } from "./api-credits.service.js";
import { ApiPricingService } from "./api-pricing.service.js";
import { maxCreditsForCell, workbookCellPrice, type CellPrice } from "./workbook-billing.service.js";
import { conditionHolds } from "./workbook-conditions.js";
import { MISSING_INPUT_REASONS, cellReason, resolveInputs, type InputMapping, type MissingInputCode, type ReadCell } from "./workbook-inputs.js";
import { aiConfigured, promptReads, renderPrompt } from "./workbook-ai.service.js";
import { actionInputs, actionReads, buildAction, rowMark, type ActionInputs, type ActionRow } from "./workbook-actions.service.js";
import { CONFIRM_ABOVE, actionSummary, issueConfirmation } from "./workbook-action-confirmation.service.js";
import { throughFormulas } from "./workbook-formulas.service.js";
import { aiAllowance } from "./cops-usage.service.js";
import { earlierCells, findReusable, type Reused, type ReuseRule, type ReuseRow } from "./workbook-reuse.service.js";
import { optedOutRows } from "./workbook-suppression.service.js";
import { hasReferenceCycle, parseColumnConfig, type ActionOperation, type ColumnShape, type ColumnType, type Condition, type EnrichmentOperation } from "./workbook-v2-column-config.js";
import { findRunTarget } from "./workbook-v2-runs.service.js";
import { WorkbookV2Error } from "./workbook-v2.service.js";
import { assembleProviderPlan, type ProviderPlan } from "./workbook-waterfall.service.js";

/**
 * What a run would do, row by row, and what it could cost (WB2-051; Workbooks PRD RUN-2, RUN-3). The preview and the
 * start of a run are the same walk over the rows, so what is confirmed is what runs. Writes nothing, reserves nothing
 * and calls no provider. Rows are read in windows, never the whole workbook at once.
 *
 * A row is decided in this order: missing input, condition not met, suppressed person, a stored value to reuse, then
 * whether any source fits the column's maximum credits.
 *
 * A row whose inputs or condition come from a column with an unfinished run is "waiting" (WB2-054): what it holds now
 * says nothing about what it will hold, so it is decided when that row of the other run is done.
 */
const { workbookColumns, workbookCells } = schema;
const log = createLogger("workbook-run-planner");
export const PLAN_WINDOW = 500;
/** Fewer attempts than this in the last 30 days say too little about how often a value is found. */
const MIN_HISTORY = 20;

export type RunScope = (typeof schema.WORKBOOK_RUN_SCOPES)[number];
export type PlannedAs = "run" | "waiting" | "reuse" | "missing_input" | "condition" | "suppressed" | "max_credits" | "ineligible";

export interface PlannedRow {
  rowId: number;
  plannedAs: PlannedAs;
  /** The most this row may cost. Only a "run" or "waiting" row can cost anything. */
  maxCredits: number;
  /** Why it won't run. */
  code?: string;
  reuse?: Reused;
  /** It already holds a value in this column, which a run replaces only with a found one. */
  rerun: boolean;
  /** An action row that will run: a mark of what it held, so that a confirmed run does nothing else with it. */
  expect?: string;
}

/** SERVER ONLY (the provider order names Skout's providers). */
export interface RunContext {
  config: Env;
  /** Who is asking. */
  userId: string;
  /** For actions: what is acted on, and what else a confirmation stays tied to. Set by `readiness`. */
  target?: string;
  binding?: string;
  workspaceId: string;
  workbookId: string;
  column: { id: string; type: string; operation: string | null };
  kind: "enrichment" | "ai" | "action";
  /** Enrichment only. */
  operation: EnrichmentOperation | null;
  mapping: InputMapping;
  condition?: Condition;
  rule: ReuseRule;
  plan: ProviderPlan | null;
  price: CellPrice | null;
  /** The column's settings as parsed, and every column of the workbook. */
  settings: Record<string, unknown>;
  columns: ColumnShape[];
  /** The other columns whose cells decide a row, through any formula among them (WB2-054). */
  reads: string[];
}

export async function loadRunContext(db: Db, config: Env, workspaceId: string, workbookId: string, columnId: string, rowIds?: number[]): Promise<RunContext> {
  const column = await findRunTarget(db, workspaceId, workbookId, columnId, "run", rowIds);
  const all = await db
    .select({ id: workbookColumns.id, name: workbookColumns.name, type: workbookColumns.type, operation: workbookColumns.operation, config: workbookColumns.config })
    .from(workbookColumns)
    .where(eq(workbookColumns.workbookId, workbookId));
  const stored = all.find((c) => c.id === column.id);
  // The settings as saved were checked then; a column whose settings no longer parse is not run.
  const parsed = parseColumnConfig(column.type as ColumnType, column.operation, stored!.config);
  if (!parsed.ok) throw new WorkbookV2Error("INVALID_COLUMN_CONFIG", 422, "This column's settings need fixing before it can run.", { problems: parsed.problems });
  // Saving refuses these; settings written before that check must not leave runs waiting on each other for ever.
  if (hasReferenceCycle(column.id, new Map(all.map((c) => [c.id, c])))) {
    throw new WorkbookV2Error("DEPENDENCY_CYCLE", 422, `"${stored!.name}" depends on its own result through its inputs or conditions. Change them before running it.`, { columnId: column.id });
  }
  const settings = parsed.config as { inputs?: InputMapping; condition?: Condition; quality?: Record<string, unknown>; fields?: string[]; prompt?: string };
  const kind = column.type as RunContext["kind"];
  const used =
    kind === "ai" ? promptReads(settings.prompt!)
    : kind === "action" ? actionReads(column.operation as ActionOperation, parsed.config, all)
    : Object.values(settings.inputs ?? {}).map((r) => r.columnId);
  const base = {
    config,
    userId: "",
    workspaceId,
    workbookId,
    column,
    kind,
    condition: settings.condition,
    settings: parsed.config,
    columns: all,
    reads: throughFormulas([...used, ...conditionColumns(settings.condition)], all, column.id),
  };
  if (kind !== "enrichment") return { ...base, operation: null, mapping: {}, rule: {}, plan: null, price: null };
  const operation = column.operation as EnrichmentOperation;
  const plan = await assembleProviderPlan(db, config, workspaceId, { operation, config: parsed.config });
  const pricing = new ApiPricingService(db, { INTERNAL_WORKSPACE_ID: config.INTERNAL_WORKSPACE_ID, searchCreditCost: config.SEARCH_CREDIT_COST });
  return {
    ...base,
    operation,
    mapping: settings.inputs ?? {},
    rule: { ...(settings.quality as ReuseRule | undefined), ...(settings.fields ? { fields: settings.fields } : {}) },
    plan,
    price: await workbookCellPrice(pricing, workspaceId, operation),
  };
}

export function conditionColumns(condition?: Condition): string[] {
  const named = (node: unknown): string[] => {
    const n = node as { columnId?: string; rules?: unknown[] };
    return n.rules ? n.rules.flatMap(named) : n.columnId ? [n.columnId] : [];
  };
  return condition ? named(condition) : [];
}

/** What a row gives a column to work from, or why it can't be worked on. */
export function rowInputs(
  context: Pick<RunContext, "kind" | "operation" | "mapping" | "settings" | "columns" | "column">,
  cells: ReadonlyMap<string, ReadCell>,
  row: ActionRow
): { ok: true; inputs: unknown } | { ok: false; code: string } {
  if (context.kind === "enrichment") {
    const resolved = resolveInputs(context.operation!, context.mapping, cells);
    return resolved.ok ? { ok: true, inputs: resolved.inputs } : resolved;
  }
  if (context.kind === "ai") {
    const prompt = renderPrompt((context.settings as { prompt: string }).prompt, cells);
    return prompt === null ? { ok: false, code: "needs_prompt_value" } : { ok: true, inputs: prompt };
  }
  return actionInputs(context.column.operation as ActionOperation, context.settings, context.columns, cells, row);
}

export async function readCells(db: Db, workbookId: string, rowIds: number[], columnIds: string[]): Promise<Map<number, Map<string, ReadCell>>> {
  const out = new Map<number, Map<string, ReadCell>>(rowIds.map((id) => [id, new Map()]));
  if (!rowIds.length) return out;
  const cells = await db
    .select({ rowId: workbookCells.rowId, columnId: workbookCells.columnId, value: workbookCells.value, state: workbookCells.state, errorCode: workbookCells.errorCode })
    .from(workbookCells)
    .where(and(eq(workbookCells.workbookId, workbookId), inArray(workbookCells.rowId, rowIds), inArray(workbookCells.columnId, columnIds)));
  for (const c of cells) out.get(c.rowId)?.set(c.columnId, c);
  return out;
}

export const hasValue = (cell: ReadCell | undefined) => cell !== undefined && cell.value !== null && cell.value !== "";

/**
 * Of `rowIds`, those in an unfinished run of one of `columnIds`. A row stays in the list until that whole run ends, so
 * a preview doesn't change with each row the other run finishes; the worker looks at the row itself (WB2-054).
 */
async function rowsAwaiting(db: Db, workbookId: string, columnIds: string[], rowIds: number[]): Promise<Set<number>> {
  if (!columnIds.length || !rowIds.length) return new Set();
  const found = (await db.execute(sql`
    SELECT DISTINCT x.row_id FROM workbook_run_rows x JOIN workbook_runs u ON u.id = x.run_id
    WHERE u.workbook_id = ${workbookId}::uuid AND u.status IN ('queued', 'running', 'paused')
      AND u.column_id IN (SELECT c::uuid FROM jsonb_array_elements_text(${JSON.stringify(columnIds)}::text::jsonb) AS c)
      AND x.row_id IN (SELECT r::bigint FROM jsonb_array_elements_text(${JSON.stringify(rowIds)}::text::jsonb) AS r)`)) as unknown as Array<{ row_id: string | number }>;
  return new Set(found.map((r) => Number(r.row_id)));
}

interface WindowRow {
  id: number;
  prospectId: string | null;
  crmRef: Record<string, unknown> | null;
}

const filled = (columnId: string) =>
  sql`EXISTS (SELECT 1 FROM workbook_cells c WHERE c.workbook_id = r.workbook_id AND c.row_id = r.id AND c.column_id = ${columnId}::uuid AND c.value IS NOT NULL AND c.value <> 'null'::jsonb AND c.value <> '""'::jsonb)`;
const failed = (columnId: string) =>
  sql`EXISTS (SELECT 1 FROM workbook_cells c WHERE c.workbook_id = r.workbook_id AND c.row_id = r.id AND c.column_id = ${columnId}::uuid AND c.state = 'error')`;

/** Narrows a page of rows to the ones named; the other scopes are decided by each row's own cell, in `scopeRows`. */
const namedRows = (scope: RunScope, rowIds?: number[]): SQL =>
  scope === "selected" ? sql`AND r.id IN (SELECT x::bigint FROM jsonb_array_elements_text(${JSON.stringify(rowIds ?? [])}::text::jsonb) AS x)` : sql``;

/** What a row's cell in the column has to be for the scope; null where the cell doesn't decide it. */
const cellScope = (scope: RunScope): { condition: SQL; wanted: boolean } | null => {
  if (scope === "empty") return { condition: sql`c.value IS NOT NULL AND c.value <> 'null'::jsonb AND c.value <> '""'::jsonb`, wanted: false };
  if (scope === "failed") return { condition: sql`c.state = 'error'`, wanted: true };
  return null;
};

/**
 * The scope's rows in workbook order, a window at a time.
 *
 * Rows are read a page at a time in workbook order, and each row's cell is then looked up by its key. Asked as one
 * anti-join, the planner sometimes read the column's cells from the whole workbook once for every page (120–180 ms
 * instead of about 2 ms), which made starting a run on 100,000 rows take minutes (WB2-110). The page is materialized and
 * the lookup is a lateral join with a limit so that neither can be turned back into that.
 */
async function* scopeRows(db: Db, workbookId: string, columnId: string, scope: RunScope, rowIds?: number[]): AsyncGenerator<WindowRow[]> {
  let after = { position: -1, id: 0 };
  let left = scope === "first10" ? 10 : Number.POSITIVE_INFINITY;
  const cell = cellScope(scope);
  const lookup = cell
    ? sql`LEFT JOIN LATERAL (SELECT 1 AS yes FROM workbook_cells c WHERE c.workbook_id = ${workbookId}::uuid AND c.row_id = p.id AND c.column_id = ${columnId}::uuid AND ${cell.condition} LIMIT 1) f ON true`
    : sql``;
  let window: WindowRow[] = [];
  while (left > 0) {
    const found = (await db.execute(sql`
      WITH page AS MATERIALIZED (
        SELECT r.id, r.position, r.prospect_id, r.crm_ref FROM workbook_rows r
        WHERE r.workbook_id = ${workbookId}::uuid AND (r.position, r.id) > (${after.position}, ${after.id}) ${namedRows(scope, rowIds)}
        ORDER BY r.position, r.id LIMIT ${PLAN_WINDOW}
      )
      SELECT p.id, p.position, p.prospect_id, p.crm_ref, ${cell ? sql`f.yes IS NOT NULL` : sql`false`} AS matches FROM page p ${lookup}
      ORDER BY p.position, p.id`)) as unknown as Array<{ id: string | number; position: number; prospect_id: string | null; crm_ref: Record<string, unknown> | null; matches: boolean }>;
    const last = found[found.length - 1];
    if (last) after = { position: Number(last.position), id: Number(last.id) };
    for (const r of found) {
      if (left <= 0 || (cell && r.matches !== cell.wanted)) continue;
      window.push({ id: Number(r.id), prospectId: r.prospect_id, crmRef: r.crm_ref });
      left -= 1;
    }
    const more = found.length === PLAN_WINDOW && left > 0;
    // Full windows, as the rows' neighbours are looked up a window at a time.
    while (window.length >= PLAN_WINDOW) {
      yield window.slice(0, PLAN_WINDOW);
      window = window.slice(PLAN_WINDOW);
    }
    if (!more) break;
  }
  if (window.length) yield window;
}

/** Rows the scope leaves out because they already hold a value. */
async function countFilledOutside(db: Db, workbookId: string, columnId: string, scope: RunScope): Promise<number> {
  if (scope !== "empty" && scope !== "failed") return 0;
  const except = scope === "failed" ? sql`AND NOT ${failed(columnId)}` : sql``;
  const [found] = (await db.execute(sql`SELECT count(*)::int AS n FROM workbook_rows r WHERE r.workbook_id = ${workbookId}::uuid AND ${filled(columnId)} ${except}`)) as unknown as Array<{ n: number }>;
  return Number(found!.n);
}

export interface PlanTotals {
  selected: number;
  toRun: number;
  /** Rows that run once the columns they read have finished for them. */
  waiting: number;
  fromCache: number;
  rerun: number;
  skipped: { missingInput: number; condition: number; suppressed: number; maxCredits: number; alreadyFilled: number; ineligible: number };
  /** Every reason an action's rows would be skipped, by how many. */
  skipReasons: Array<{ code: string; reason: string; rows: number }>;
  missingInputs: Array<{ reason: string; rows: number }>;
  maxCredits: number;
  /** Changes when anything that decides what runs or what it can cost changes. */
  token: string;
}

/** Walks the scope, handing each window's decisions to `each`, and adds them up. */
export async function planRows(db: Db, context: RunContext, scope: RunScope, rowIds: number[] | undefined, each?: (rows: PlannedRow[]) => Promise<void>): Promise<PlanTotals> {
  // One instance for the whole walk: it remembers who earlier rows will act on.
  const action =
    context.kind === "action"
      ? buildAction(context.column.operation as ActionOperation, { config: context.config, workspaceId: context.workspaceId, workbookId: context.workbookId, columnId: context.column.id, runId: "", userId: context.userId }, context.settings, context.columns)
      : null;
  const reasons = new Map<string, number>();
  const { workspaceId, workbookId, column, operation, condition, plan, price } = context;
  const cap = plan?.maxCredits ?? null;
  const sources: CredentialSource[] = [...new Set((plan?.steps ?? []).map((s) => s.source))];
  const affordable = !price || !sources.length || sources.some((s) => cap === null || price[s] <= cap);
  const rowMax = price ? maxCreditsForCell(price, sources, cap ?? undefined) : 0;

  const hash = createHash("sha256");
  hash.update(JSON.stringify([workspaceId, workbookId, column.id, column.operation, scope, context.settings, condition ?? null, context.rule, cap, price, plan?.steps ?? null, plan?.verifiers ?? null, context.target ?? null, context.binding ?? null]));
  const totals: Omit<PlanTotals, "token" | "missingInputs" | "skipReasons"> = {
    selected: 0,
    toRun: 0,
    waiting: 0,
    fromCache: 0,
    rerun: 0,
    skipped: { missingInput: 0, condition: 0, suppressed: 0, maxCredits: 0, alreadyFilled: await countFilledOutside(db, workbookId, column.id, scope), ineligible: 0 },
    maxCredits: 0,
  };
  const missing = new Map<MissingInputCode, number>();
  const columns = [column.id, ...context.reads];

  // Read once for the whole plan, however many windows of rows ask it.
  const earlier = operation ? earlierCells(workspaceId, operation) : undefined;

  for await (const window of scopeRows(db, workbookId, column.id, scope, rowIds)) {
    const ids = window.map((r) => r.id);
    const cells = await readCells(db, workbookId, ids, columns);
    const awaiting = await rowsAwaiting(db, workbookId, context.reads, ids);
    const decided = window.map((row) => {
      const own = cells.get(row.id)!;
      const planned: PlannedRow = { rowId: row.id, plannedAs: "run", maxCredits: 0, rerun: hasValue(own.get(column.id)) };
      if (awaiting.has(row.id)) {
        planned.plannedAs = "waiting";
        return { row, planned, inputs: undefined };
      }
      const resolved = rowInputs(context, own, { rowId: row.id, prospectId: row.prospectId, crmRef: row.crmRef });
      if (!resolved.ok) Object.assign(planned, { plannedAs: "missing_input", code: resolved.code });
      else if (!conditionHolds(condition, own)) Object.assign(planned, { plannedAs: "condition", code: "condition" });
      return { row, planned, inputs: resolved.ok ? resolved.inputs : undefined };
    });
    const out = await optedOutRows(db, workspaceId, workbookId, ids);
    for (const { planned } of decided) {
      if ((planned.plannedAs === "run" || planned.plannedAs === "waiting") && out.has(planned.rowId)) Object.assign(planned, { plannedAs: "suppressed", code: "suppressed" });
    }
    if (action) {
      // The action's own rules (already enrolled, already a member, and so on), asked now so the counts are true.
      const asked = decided.flatMap(({ row, planned, inputs }) =>
        planned.plannedAs === "run" ? [{ row: { rowId: row.id, prospectId: row.prospectId, crmRef: row.crmRef }, inputs: inputs as ActionInputs }] : []
      );
      const skipped = await action.assess(db, asked);
      for (const { row, planned, inputs } of decided) {
        const code = skipped.get(planned.rowId);
        if (code) Object.assign(planned, { plannedAs: "ineligible", code });
        else if (planned.plannedAs === "run") planned.expect = rowMark({ rowId: row.id, prospectId: row.prospectId, crmRef: row.crmRef }, inputs as ActionInputs);
      }
    }
    if (operation) {
      const lookups: ReuseRow[] = decided.flatMap(({ row, planned, inputs }) =>
        planned.plannedAs === "run" && inputs ? [{ rowId: row.id, prospectId: row.prospectId ?? null, inputs: inputs as ReuseRow["inputs"] }] : []
      );
      let reused = new Map<number, Reused>();
      if (lookups.length) {
        try {
          // Its own savepoint: a failed lookup must not spoil the caller's transaction.
          reused = await db.transaction((tx) => findReusable(tx as unknown as Db, { workspaceId, operation, rule: context.rule, rows: lookups, earlier }));
        } catch (error) {
          log.warn("reuse lookup failed; the rows run as usual", { workbookId, error: error instanceof Error ? error.name : "unknown" });
        }
      }
      for (const { planned } of decided) {
        const found = reused.get(planned.rowId);
        if (found) Object.assign(planned, { plannedAs: "reuse", reuse: found });
        else if (planned.plannedAs === "run" || planned.plannedAs === "waiting") {
          if (affordable) planned.maxCredits = rowMax;
          else Object.assign(planned, { plannedAs: "max_credits", code: "max_credits" });
        }
      }
    }
    for (const { planned, inputs } of decided) {
      totals.selected += 1;
      totals.maxCredits += planned.maxCredits;
      if (planned.plannedAs === "run") totals.toRun += 1;
      else if (planned.plannedAs === "waiting") totals.waiting += 1;
      else if (planned.plannedAs === "reuse") totals.fromCache += 1;
      else if (planned.plannedAs === "missing_input") {
        totals.skipped.missingInput += 1;
        missing.set(planned.code as MissingInputCode, (missing.get(planned.code as MissingInputCode) ?? 0) + 1);
      } else if (planned.plannedAs === "condition") totals.skipped.condition += 1;
      else if (planned.plannedAs === "suppressed") totals.skipped.suppressed += 1;
      else if (planned.plannedAs === "ineligible") totals.skipped.ineligible += 1;
      else totals.skipped.maxCredits += 1;
      if (planned.code) reasons.set(planned.code, (reasons.get(planned.code) ?? 0) + 1);
      // An action's cell only says what was last done, so running it again replaces nothing a person would miss.
      if (planned.rerun && context.kind !== "action" && (planned.plannedAs === "run" || planned.plannedAs === "waiting" || planned.plannedAs === "reuse")) totals.rerun += 1;
      hash.update(JSON.stringify([planned.rowId, planned.plannedAs, planned.maxCredits, planned.rerun, planned.code ?? null, inputs ?? null, planned.reuse?.value ?? null, planned.expect ?? null, action ? (window.find((w) => w.id === planned.rowId)?.prospectId ?? null) : null]));
    }
    if (each) await each(decided.map((d) => d.planned));
  }
  hash.update(JSON.stringify(totals));
  return {
    ...totals,
    missingInputs: [...missing].map(([code, rows]) => ({ reason: MISSING_INPUT_REASONS[code], rows })),
    skipReasons: [...reasons].map(([code, rows]) => ({ code, reason: cellReason(code).reason ?? "Skipped", rows })),
    token: hash.digest("hex"),
  };
}

/** How often the workspace's last 30 days of this operation found a value, or null with too little to go on. */
export async function recentHitRate(db: Db, workspaceId: string, operation: string): Promise<number | null> {
  const [found] = (await db.execute(sql`
    SELECT count(*)::int AS tried, (count(*) FILTER (WHERE x.outcome = 'found'))::int AS found
    FROM workbook_run_rows x
    JOIN workbook_runs u ON u.id = x.run_id
    JOIN workbooks w ON w.id = u.workbook_id
    WHERE w.workspace_id = ${workspaceId}::uuid AND u.settings ->> 'operation' = ${operation}
      AND x.planned_as IN ('run', 'waiting') AND x.outcome IN ('found', 'not_found', 'error') AND x.updated_at >= now() - interval '30 days'`)) as unknown as Array<{ tried: number; found: number }>;
  const tried = Number(found!.tried);
  return tried >= MIN_HISTORY ? Number(found!.found) / tried : null;
}

export interface RunPreview {
  columnId: string;
  scope: RunScope;
  rows: Omit<PlanTotals, "token" | "missingInputs" | "maxCredits" | "skipReasons">;
  missingInputs: PlanTotals["missingInputs"];
  /** Data Credits, from the wallet. Charged only for values found by a provider. */
  dataCredits: {
    max: number;
    /** An estimate from recent results; null when there is too little history to make one. */
    typical: number | null;
    hitRate: number | null;
    perValue: { skout: number; ownKey: number } | null;
    available: number;
  };
  /** AI actions come from the plan's allowance, not Data Credits. One for each row asked, plus a premium one with web research. */
  aiActions: { expected: number; available: number; premium: { expected: number; available: number } };
  /** What an action column would act on, e.g. the sequence's or list's name; a webhook's origin. */
  actionTarget?: string;
  /** Action columns only: what starting would do, and whether it has to be confirmed (WB2-066). */
  confirmation?: {
    /** True for more than 100 rows: send `token` as `confirmationToken` with the start. */
    required: boolean;
    summary: string;
    /** Rows the action would be performed on. */
    rows: number;
    /** False when some may still be skipped: rows waiting on another column, or checks made only as each is sent. */
    exact: boolean;
    skipped: PlanTotals["skipReasons"];
    token?: string;
    expiresAt?: string;
  };
  /** True when filled cells would run again: send `confirmOverwrite` with the start. */
  requiresConfirmation: boolean;
  /** False when no source is set up for this column, so nothing could be looked up. */
  sourcesAvailable: boolean;
  /** Send this to start exactly this run. */
  previewToken: string;
}

export async function describePlan(db: Db, context: RunContext, scope: RunScope, totals: PlanTotals, ready: Readiness): Promise<RunPreview> {
  const { token, missingInputs, maxCredits, skipReasons, ...rows } = totals;
  const hitRate = context.operation ? await recentHitRate(db, context.workspaceId, context.operation) : null;
  const asked = context.kind === "ai" ? rows.toRun + rows.waiting : 0;
  const allowance = context.kind === "ai" ? await aiAllowance(db, context.workspaceId) : { actions: 0, premium: 0 };
  return {
    columnId: context.column.id,
    scope,
    rows,
    missingInputs,
    dataCredits: {
      max: maxCredits,
      typical: maxCredits === 0 ? 0 : hitRate === null ? null : Math.min(maxCredits, Math.round(maxCredits * hitRate)),
      hitRate,
      perValue: context.price ? { skout: context.price.platform, ownKey: context.price.workspace } : null,
      available: Math.max(0, (await availableCredits(db, context.workspaceId)).available),
    },
    aiActions: { expected: asked, available: allowance.actions, premium: { expected: ready.webResearch ? asked : 0, available: allowance.premium } },
    ...(ready.target ? { actionTarget: ready.target } : {}),
    ...(context.kind === "action" ? { confirmation: describeAction(context, totals) } : {}),
    requiresConfirmation: rows.rerun > 0,
    sourcesAvailable: ready.sources,
    previewToken: token,
  };
}

function describeAction(context: RunContext, totals: PlanTotals): NonNullable<RunPreview["confirmation"]> {
  const operation = context.column.operation as ActionOperation;
  const rows = totals.toRun + totals.waiting;
  // The send-eligibility service is asked about each address only as a preview or run reaches it, and can change its answer.
  const exact = totals.waiting === 0 && !(operation === "add_to_sequence" && context.config.EMAIL_INTEL_SERVICE_URL);
  return {
    required: totals.selected > CONFIRM_ABOVE,
    summary: actionSummary(operation, rows, exact, context.target ?? "", (context.settings as { object?: "contact" | "company" }).object),
    rows,
    exact,
    skipped: totals.skipReasons,
  };
}

export interface Readiness {
  /** False when nothing could be looked up or asked. */
  sources: boolean;
  webResearch: boolean;
  target?: string;
  binding?: string;
}

/** Puts what readiness found onto a context, for planning. */
export const prepared = (context: RunContext, ready: Readiness, userId: string): RunContext => ({ ...context, userId, target: ready.target, binding: ready.binding });

/** What a column needs outside the workbook, checked before a preview or start. Throws when an action can't be done. */
export async function readiness(db: Db, config: Env, context: RunContext, userId: string): Promise<Readiness> {
  if (context.kind === "enrichment") return { sources: Boolean(context.plan?.steps.length), webResearch: false };
  if (context.kind === "ai") return { sources: aiConfigured(config), webResearch: (context.settings as { webResearch?: boolean }).webResearch === true };
  const operation = context.column.operation as ActionOperation;
  const action = buildAction(operation, { config, workspaceId: context.workspaceId, workbookId: context.workbookId, columnId: context.column.id, runId: "", userId }, context.settings, context.columns);
  const { target, binding } = await action.check(db);
  return { sources: true, webResearch: false, target, binding };
}

export async function previewRun(db: Db, config: Env, workspaceId: string, userId: string, workbookId: string, input: { columnId: string; scope: RunScope; rowIds?: number[] }): Promise<RunPreview> {
  const loaded = await loadRunContext(db, config, workspaceId, workbookId, input.columnId, input.rowIds);
  const ready = await readiness(db, config, loaded, userId);
  const context = prepared(loaded, ready, userId);
  // One snapshot, so that the counts, the rows and the token describe the same moment.
  const totals = await db.transaction((tx) => planRows(tx as unknown as Db, context, input.scope, input.rowIds), { isolationLevel: "repeatable read" });
  const preview = await describePlan(db, context, input.scope, totals, ready);
  if (preview.confirmation?.required && preview.confirmation.rows + totals.skipped.ineligible > 0 && userId) {
    Object.assign(preview.confirmation, await issueConfirmation(db, { workspaceId, workbookId, columnId: context.column.id, userId }, { token: totals.token, summary: preview.confirmation.summary, rows: preview.confirmation.rows }));
  }
  return preview;
}
