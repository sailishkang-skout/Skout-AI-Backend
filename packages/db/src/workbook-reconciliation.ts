import { sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { STALE_HOLD_GRACE_MS } from "./credit-ledger.js";

/**
 * WB2-111: Workbooks V2 charges checked against the runs they were for (Workbooks PRD BILL-1 to BILL-4, §10). Part of
 * the nightly credit reconciliation (`reconcileCreditLedger`). It only reads: nothing is charged, refunded, released
 * or edited. A difference is a finding for a person to correct with a compensating entry, as for every other mismatch.
 *
 * Sources compared: the ledger (entries referencing `workbook:<id>:run:<id>:row:<id>:column:<id>`, and entries that
 * compensate them), `workbook_runs`, `workbook_run_rows`, `workbook_cells`, workbook holds stored in `credit_holds`, and
 * any open holds the reservation system can list.
 */
export const WORKBOOK_PROBLEMS = {
  malformed_reference: "A workbook charge whose reference doesn't name a workbook, run, row and column",
  charge_without_operation: "A charge for a run, row or column that has no record",
  duplicate_charge: "A cell charged more than once in one run",
  charge_for_unbillable_outcome: "A charge for a miss, error or skipped row",
  charge_for_cached_value: "A charge for a value copied from stored data",
  charge_for_free_column: "A charge on a column that is free",
  row_charge_mismatch: "A row's recorded charge differs from the ledger",
  missing_ledger_entry: "A cell or row says it was charged and the ledger has no entry",
  run_total_mismatch: "A run's total differs from its rows or its ledger entries",
  charge_over_run_maximum: "A run charged more than the maximum it was confirmed for",
  wrong_price: "A charge that is not the price the run was started with",
  action_mismatch: "A charge labelled with another operation",
  hold_open_after_run: "A hold still open for a run that is not working",
  stalled_run: "A run marked running that nothing has worked on",
  hold_charge_mismatch: "What a run's stored holds say was charged differs from the ledger, or a charge was made with no hold",
  duplicate_hold: "Two unsettled holds for the same block of a run",
  hold_expired: "A stored hold long past its expiry that nothing released",
  hold_state_invalid: "A stored hold released although something was charged on it, or committed with nothing charged",
  refund_over_charge: "Compensating entries returned more than a charge took",
} as const;
export type WorkbookProblem = keyof typeof WORKBOOK_PROBLEMS;

export interface WorkbookFinding {
  source: "workbook";
  problem: WorkbookProblem;
  workspace_id: string;
  workbook_id: string | null;
  run_id: string | null;
  row_id: number | null;
  column_id: string | null;
  operation: string | null;
  transaction_id: string | null;
  hold_id: string | null;
  expected: number | null;
  actual: number | null;
  /** `corrected`: compensating entries have returned the difference. It stays listed, and is not alerted. */
  status: "open" | "corrected";
}

/** A reservation the credit system still holds. */
export interface OpenWorkbookHold {
  holdId: string;
  workspaceId: string;
  runId: string;
  remaining: number;
}

export interface WorkbookReconciliation {
  findings: WorkbookFinding[];
  totals: {
    runs: number;
    charges: number;
    creditsCharged: number;
    creditsCorrected: number;
    /**
     * `not_available`: the reservation system could not list its holds, so none were checked. `stand_in` is only in
     * records from before holds were stored, when a night saw at most one process's memory: not a check of holds.
     */
    holds: "checked" | "stand_in" | "not_available";
    openHolds: number;
    /** Charges whose run went with a deleted column: explained by the audit log. */
    chargesForDeletedColumns: number;
  };
}

/** A running run untouched for this long, with no worker's lease, has stopped. */
export const STALLED_RUN_MS = 60 * 60_000;
const REFERENCE = "^workbook:([0-9a-f-]{36}):run:([0-9a-f-]{36}):row:([0-9]{1,18}):column:([0-9a-f-]{36})$";

type Row = Record<string, unknown>;

export async function reconcileWorkbookCredits(db: Db, opts: ReconcileOptions = {}): Promise<WorkbookReconciliation> {
  // One snapshot for every check. All it creates are temporary tables that go when the transaction ends.
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`SET LOCAL work_mem = '128MB'`);
      await collectCharges(tx as unknown as Db, opts.workspaceId);
      return compare(tx as unknown as Db, opts);
    },
    { isolationLevel: "repeatable read" }
  );
}

type ReconcileOptions = { workspaceId?: string; now?: Date; openHolds?: OpenWorkbookHold[] | null };

const TEMPORARY = ["wb_recon_entry", "wb_recon_back", "wb_recon_charge", "wb_recon_cell"];

/**
 * The ledger's workbook charges, worked out once for all the checks: `wb_recon_charge` has a line for each charge with
 * what was taken and what compensating entries left of it, `wb_recon_cell` one for each charged cell of a run. Kept in
 * temporary tables, with statistics, because every check reads them and at a million charges working them out again for
 * each did not finish in the time a nightly job has.
 */
async function collectCharges(db: Db, workspaceId?: string) {
  const ws = workspaceId ? sql`and t.workspace_id = ${workspaceId}::uuid` : sql``;
  // A caller's own transaction may run the checks more than once.
  await db.execute(sql`SET LOCAL client_min_messages = warning`);
  for (const table of TEMPORARY) await db.execute(sql.raw(`DROP TABLE IF EXISTS pg_temp.${table}`));
  // A statement that creates a table takes no bound values, so each is created from a query and then filled.
  await db.execute(sql`CREATE TEMPORARY TABLE wb_recon_entry (id uuid, workspace_id uuid, reference_id text, action text, kind text, amount int) ON COMMIT DROP`);
  await db.execute(sql`
    INSERT INTO wb_recon_entry SELECT t.id, t.workspace_id, t.reference_id, t.action, t.kind, t.amount FROM credit_transactions t
    WHERE (t.reference_id LIKE 'workbook:%' OR t.action LIKE 'workbook.%') AND t.compensates_id IS NULL ${ws}`);
  await db.execute(sql`ANALYZE wb_recon_entry`);
  await db.execute(sql`CREATE TEMPORARY TABLE wb_recon_back (root uuid, amount bigint) ON COMMIT DROP`);
  // What compensating entries, and entries compensating those, gave back or took again.
  await db.execute(sql`
    INSERT INTO wb_recon_back
    WITH RECURSIVE chain (root, id, amount) AS (
      SELECT c.compensates_id, c.id, c.amount FROM credit_transactions c JOIN wb_recon_entry e ON e.id = c.compensates_id
      UNION
      SELECT chain.root, c.id, c.amount FROM chain JOIN credit_transactions c ON c.compensates_id = chain.id
    )
    SELECT root, sum(amount) FROM chain GROUP BY root`);
  await db.execute(sql`ANALYZE wb_recon_back`);
  await db.execute(sql`CREATE TEMPORARY TABLE wb_recon_charge (id uuid, workspace_id uuid, reference_id text, action text, kind text, gross int, net int, parts text[]) ON COMMIT DROP`);
  await db.execute(sql`
    INSERT INTO wb_recon_charge
    SELECT e.id, e.workspace_id, e.reference_id, e.action, e.kind, -e.amount, -(e.amount + coalesce(b.amount, 0))::int, regexp_match(e.reference_id, ${REFERENCE})
    FROM wb_recon_entry e LEFT JOIN wb_recon_back b ON b.root = e.id`);
  await db.execute(sql`
    CREATE TEMPORARY TABLE wb_recon_cell ON COMMIT DROP AS
    SELECT workspace_id, parts[1]::uuid AS workbook_id, parts[2]::uuid AS run_id, parts[3]::bigint AS row_id, parts[4]::uuid AS column_id,
           count(*)::int AS entries, sum(gross)::int AS gross, sum(net)::int AS net, min(id::text) AS transaction_id, min(action) AS action, max(action) AS other_action
    FROM wb_recon_charge WHERE parts IS NOT NULL GROUP BY 1, 2, 3, 4, 5`);
  await db.execute(sql`ANALYZE wb_recon_charge`);
  await db.execute(sql`ANALYZE wb_recon_cell`);
}

async function compare(db: Db, opts: ReconcileOptions): Promise<WorkbookReconciliation> {
  const now = opts.now ?? new Date();
  const ws = (column: string) => (opts.workspaceId ? sql`and ${sql.raw(column)} = ${opts.workspaceId}::uuid` : sql``);
  const q = async (query: ReturnType<typeof sql>) => (await db.execute(query)) as unknown as Row[];
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
  const findings: WorkbookFinding[] = [];
  const add = (problem: WorkbookProblem, r: Row, more: Partial<WorkbookFinding> = {}) =>
    findings.push({
      source: "workbook",
      problem,
      workspace_id: String(r.workspace_id),
      workbook_id: str(r.workbook_id),
      run_id: str(r.run_id),
      row_id: num(r.row_id),
      column_id: str(r.column_id),
      operation: str(r.operation),
      transaction_id: str(r.transaction_id),
      hold_id: str(r.hold_id),
      expected: num(r.expected),
      actual: num(r.actual),
      status: r.corrected ? "corrected" : "open",
      ...more,
    });

  const charges = sql`with charge as (select * from wb_recon_charge), cells as (select * from wb_recon_cell)`;

  for (const r of await q(sql`${charges}
    select workspace_id, id as transaction_id, gross as actual, action as operation, net = 0 as corrected from charge where parts is null`)) add("malformed_reference", r);

  // Charges whose run, workspace, workbook or column don't agree with the record.
  const unknown = await q(sql`${charges}
    select c.*, c.gross as actual, c.action as operation, c.net = 0 as corrected, (r.id is not null) as has_run,
      exists (select 1 from audit_logs a where a.workspace_id = c.workspace_id and a.entity_id::text = c.workbook_id::text and a.action = 'workbook.column.delete' and a.before_state ->> 'columnId' = c.column_id::text) as column_deleted
    from cells c
    left join workbooks b on b.id = c.workbook_id and b.workspace_id = c.workspace_id
    left join workbook_runs r on r.id = c.run_id and r.workbook_id = b.id and r.column_id = c.column_id
    left join workbook_run_rows x on x.run_id = r.id and x.row_id = c.row_id
    where r.id is null or x.run_id is null`);
  let chargesForDeletedColumns = 0;
  for (const r of unknown) {
    if (!r.has_run && r.column_deleted) chargesForDeletedColumns += 1;
    else add("charge_without_operation", r);
  }

  for (const r of await q(sql`${charges}
    select *, 1 as expected, entries as actual, action as operation, net * entries <= gross as corrected from cells where entries > 1`)) add("duplicate_charge", r);

  // `expected` is what the charge took, `actual` what compensating entries gave back.
  for (const r of await q(sql`${charges}
    select workspace_id, parts[1]::uuid as workbook_id, parts[2]::uuid as run_id, parts[3]::bigint as row_id, parts[4]::uuid as column_id,
           id as transaction_id, action as operation, gross as expected, gross - net as actual
    from charge where net < 0`)) add("refund_over_charge", r);

  // Charges set against what happened to the row.
  const rows = await q(sql`${charges}
    select c.workspace_id, c.workbook_id, c.run_id, c.row_id, c.column_id, c.transaction_id, c.entries, c.gross, c.net, c.action, c.other_action,
           r.settings ->> 'operation' as operation, coalesce(r.settings ->> 'kind', 'enrichment') as kind, r.settings -> 'price' as price,
           x.status, x.outcome, x.planned_as, x.charged_credits
    from cells c
    join workbooks b on b.id = c.workbook_id and b.workspace_id = c.workspace_id
    join workbook_runs r on r.id = c.run_id and r.workbook_id = b.id and r.column_id = c.column_id
    join workbook_run_rows x on x.run_id = r.id and x.row_id = c.row_id
    -- Only rows that some check below can say something about: reading every charged row would not fit in memory.
    where coalesce(r.settings ->> 'kind', 'enrichment') <> 'enrichment'
      or x.planned_as = 'reuse' or x.status <> 'done' or x.outcome is distinct from 'found'
      or x.charged_credits <> c.gross
      or c.action <> 'workbook.' || (r.settings ->> 'operation') or c.other_action <> 'workbook.' || (r.settings ->> 'operation')
      or r.settings ->> 'operation' is null
      or (c.entries = 1 and jsonb_typeof(r.settings -> 'price') = 'object'
          and c.gross is distinct from (r.settings -> 'price' ->> 'platform')::int and c.gross is distinct from (r.settings -> 'price' ->> 'workspace')::int)`);
  for (const r of rows) {
    const gross = Number(r.gross);
    const corrected = Number(r.net) === 0;
    const base = { ...r, corrected };
    if (r.kind !== "enrichment") add("charge_for_free_column", { ...base, expected: 0, actual: gross });
    else if (r.planned_as === "reuse") add("charge_for_cached_value", { ...base, expected: 0, actual: gross });
    else if (r.status !== "done" || r.outcome !== "found") add("charge_for_unbillable_outcome", { ...base, expected: 0, actual: gross });
    if (Number(r.charged_credits) !== gross) add("row_charge_mismatch", { ...base, expected: Number(r.charged_credits), actual: gross, corrected: Number(r.net) === Number(r.charged_credits) });
    if (r.kind === "enrichment") {
      const label = `workbook.${String(r.operation)}`;
      if (r.action !== label || r.other_action !== label) add("action_mismatch", { ...base, expected: null, actual: gross });
      const price = r.price as { platform?: number; workspace?: number } | null;
      // A cell charged twice is reported as that.
      if (price && Number(r.entries) === 1 && gross !== price.platform && gross !== price.workspace) add("wrong_price", { ...base, expected: price.platform ?? null, actual: gross });
    }
  }

  // Which key found a value is on the cell, so the price for it is checked for the cell's latest charge.
  for (const r of await q(sql`${charges}, latest as (
      select distinct on (c.workbook_id, c.row_id, c.column_id) c.*, r.settings -> 'price' as price, r.settings ->> 'operation' as operation
      from cells c join workbook_runs r on r.id = c.run_id join credit_transactions t on t.id = c.transaction_id::uuid
      order by c.workbook_id, c.row_id, c.column_id, t.seq desc
    )
    select l.workspace_id, l.workbook_id, l.run_id, l.row_id, l.column_id, l.transaction_id, l.operation, l.gross as actual,
           (l.price ->> case when x.found_via like 'own_key:%' then 'workspace' else 'platform' end)::int as expected,
           l.net = (l.price ->> case when x.found_via like 'own_key:%' then 'workspace' else 'platform' end)::int as corrected
    from latest l join workbook_cells x on x.workbook_id = l.workbook_id and x.row_id = l.row_id and x.column_id = l.column_id
    where x.credits_charged = l.gross and l.price is not null and (x.found_via = 'skout' or x.found_via like 'own_key:%')
      and l.gross <> (l.price ->> case when x.found_via like 'own_key:%' then 'workspace' else 'platform' end)::int`)) {
    // Already reported when the amount matches neither price.
    if (!findings.some((f) => f.problem === "wrong_price" && f.transaction_id === r.transaction_id)) add("wrong_price", r);
  }

  // Records that say something was charged, with nothing in the ledger.
  for (const r of await q(sql`
    select b.workspace_id, b.id as workbook_id, r.id as run_id, x.row_id, r.column_id, r.settings ->> 'operation' as operation, x.charged_credits as expected, 0 as actual
    from workbook_run_rows x
    join workbook_runs r on r.id = x.run_id
    join workbooks b on b.id = r.workbook_id
    where x.charged_credits > 0 ${ws("b.workspace_id")}
      and not exists (select 1 from credit_transactions t where t.workspace_id = b.workspace_id
        and t.idempotency_key = 'workbook:' || b.id || ':run:' || r.id || ':row:' || x.row_id || ':column:' || r.column_id)`)) add("missing_ledger_entry", r);
  // The cells the ledger names, taken out of the references once, so cells are matched by equality. Matching each cell
  // against each reference by pattern takes the square of the ledger: it did not finish at a million charges.
  for (const r of await q(sql`
    with named as (
      select workspace_id, split_part(reference_id, ':', 2) as workbook_id, split_part(reference_id, ':', 6) as row_id, split_part(reference_id, ':', 8) as column_id
      from credit_transactions t
      where reference_id like 'workbook:%:run:%:row:%:column:%' ${ws("t.workspace_id")}
        and split_part(reference_id, ':', 5) = 'row' and split_part(reference_id, ':', 7) = 'column'
    )
    select b.workspace_id, b.id as workbook_id, x.row_id, x.column_id, x.credits_charged as expected, 0 as actual
    from workbook_cells x join workbooks b on b.id = x.workbook_id
    where x.credits_charged > 0 ${ws("b.workspace_id")}
      and not exists (select 1 from named n where n.workspace_id = b.workspace_id and n.workbook_id = b.id::text and n.row_id = x.row_id::text and n.column_id = x.column_id::text)`)) add("missing_ledger_entry", r);

  // Each run's total, against its rows and against the ledger.
  for (const r of await q(sql`${charges}, ledger as (
      select run_id, sum(gross)::int as gross, sum(net)::int as net from cells group by run_id
    ), of_rows as (
      select run_id, sum(charged_credits)::int as total from workbook_run_rows group by run_id
    )
    select b.workspace_id, b.id as workbook_id, r.id as run_id, r.column_id, r.settings ->> 'operation' as operation, r.credits_used, r.max_credits,
           coalesce(o.total, 0) as row_total, coalesce(l.gross, 0) as ledger_total, coalesce(l.net, 0) as ledger_net
    from workbook_runs r join workbooks b on b.id = r.workbook_id
    left join of_rows o on o.run_id = r.id left join ledger l on l.run_id = r.id
    where true ${ws("b.workspace_id")}
      and (r.credits_used <> coalesce(o.total, 0) or r.credits_used <> coalesce(l.gross, 0) or coalesce(l.gross, 0) > r.max_credits)`)) {
    const [used, rowTotal, gross, net, max] = [r.credits_used, r.row_total, r.ledger_total, r.ledger_net, r.max_credits].map(Number) as [number, number, number, number, number];
    if (used !== rowTotal || used !== gross) add("run_total_mismatch", { ...r, expected: used, actual: gross, corrected: net === used && used === rowTotal });
    if (gross > max) add("charge_over_run_maximum", { ...r, expected: max, actual: gross, corrected: net <= max });
  }

  const stalledBefore = new Date(now.getTime() - STALLED_RUN_MS).toISOString();
  for (const r of await q(sql`
    select b.workspace_id, b.id as workbook_id, r.id as run_id, r.column_id, r.settings ->> 'operation' as operation
    from workbook_runs r join workbooks b on b.id = r.workbook_id
    where r.status = 'running' and b.deleted_at is null ${ws("b.workspace_id")}
      and r.updated_at < ${stalledBefore}::timestamptz and (r.lease_expires_at is null or r.lease_expires_at < ${now.toISOString()}::timestamptz)`)) add("stalled_run", r);

  const holds = opts.openHolds ?? null;
  const open = (holds ?? []).filter((h) => h.remaining > 0 && (!opts.workspaceId || h.workspaceId === opts.workspaceId));
  for (const hold of open) {
    const [run] = await q(sql`select r.status, r.workbook_id, r.column_id, r.lease_expires_at from workbook_runs r join workbooks b on b.id = r.workbook_id where r.id = ${hold.runId}::uuid and b.workspace_id = ${hold.workspaceId}::uuid`);
    const working = run && (run.status === "queued" || run.status === "running" || (run.lease_expires_at !== null && new Date(String(run.lease_expires_at)) > now));
    if (!working) add("hold_open_after_run", { workspace_id: hold.workspaceId, workbook_id: run?.workbook_id, run_id: hold.runId, column_id: run?.column_id, hold_id: hold.holdId, expected: 0, actual: hold.remaining });
  }

  await compareStoredHolds(q, add, { workspaceId: opts.workspaceId, now, inUse: holds !== null });

  const [totals] = await q(sql`${charges}
    select coalesce(sum(entries), 0)::int as charges, coalesce(sum(gross), 0)::int as charged, coalesce(sum(gross - net), 0)::int as corrected from cells`);
  const [runs] = await q(sql`select count(*)::int as n from workbook_runs r join workbooks b on b.id = r.workbook_id where true ${ws("b.workspace_id")}`);
  return {
    findings,
    totals: {
      runs: Number(runs!.n),
      charges: Number(totals!.charges),
      creditsCharged: Number(totals!.charged),
      creditsCorrected: Number(totals!.corrected),
      holds: holds === null ? "not_available" : "checked",
      openHolds: open.length,
      chargesForDeletedColumns,
    },
  };
}

/**
 * Workbook holds stored in `credit_holds` (WB2-030), against the ledger. A hold's `charged` total and its ledger entries
 * are written in one transaction, so on the one snapshot these run on they agree unless something is wrong. Where there
 * are no stored holds there is nothing to compare.
 */
async function compareStoredHolds(
  q: (query: ReturnType<typeof sql>) => Promise<Row[]>,
  add: (problem: WorkbookProblem, r: Row, more?: Partial<WorkbookFinding>) => void,
  opts: { workspaceId?: string; now: Date; inUse: boolean }
) {
  const ws = (column: string) => (opts.workspaceId ? sql`and ${sql.raw(column)} = ${opts.workspaceId}::uuid` : sql``);
  const stored = sql`with stored as (
      select h.workspace_id, h.run_id, sum(h.charged)::int as charged from credit_holds h where h.source = 'workbook' ${ws("h.workspace_id")} group by 1, 2
    ), ledger as (
      select workspace_id, run_id, sum(gross)::int as gross, sum(net)::int as net from wb_recon_cell group by 1, 2
    )`;
  for (const r of await q(sql`${stored}
    select s.workspace_id, r.workbook_id, s.run_id, r.column_id, s.charged as expected, coalesce(l.gross, 0) as actual, coalesce(l.net, 0) = s.charged as corrected
    from stored s left join ledger l on l.workspace_id = s.workspace_id and l.run_id = s.run_id left join workbook_runs r on r.id = s.run_id
    where s.charged <> coalesce(l.gross, 0)`)) add("hold_charge_mismatch", r);
  // A charged run with no hold at all. Only where runs may hold credits, and only for runs newer than the workspace's
  // first stored hold: charges from before holds were stored never had any.
  if (opts.inUse) {
    for (const r of await q(sql`${stored}
      select l.workspace_id, r.workbook_id, l.run_id, r.column_id, 0 as expected, l.gross as actual, l.net = 0 as corrected
      from ledger l join workbook_runs r on r.id = l.run_id
      where not exists (select 1 from stored s where s.workspace_id = l.workspace_id and s.run_id = l.run_id)
        and r.created_at >= (select min(h.created_at) from credit_holds h where h.source = 'workbook' and h.workspace_id = l.workspace_id)`)) add("hold_charge_mismatch", r);
  }

  for (const r of await q(sql`
    select h.workspace_id, r.workbook_id, h.run_id, r.column_id, min(h.id::text) as hold_id, 1 as expected, count(*)::int as actual
    from credit_holds h left join workbook_runs r on r.id = h.run_id
    where h.source = 'workbook' and h.status = 'held' ${ws("h.workspace_id")}
    group by h.workspace_id, r.workbook_id, h.run_id, r.column_id, h.chunk having count(*) > 1`)) add("duplicate_hold", r);

  // Releases and commits that don't add up: a hold is committed when something was charged on it and released when
  // nothing was. (That it is settled exactly when no longer held is a database constraint.)
  for (const r of await q(sql`
    select h.workspace_id, r.workbook_id, h.run_id, r.column_id, h.id as hold_id, h.amount as expected, h.charged as actual
    from credit_holds h left join workbook_runs r on r.id = h.run_id
    where h.source = 'workbook' ${ws("h.workspace_id")}
      and ((h.status = 'released' and h.charged > 0) or (h.status = 'committed' and h.charged = 0))`)) add("hold_state_invalid", r);

  // The same grace as the public API's holds: this long past expiry, the sweeper is not doing its work.
  const staleBefore = new Date(opts.now.getTime() - STALE_HOLD_GRACE_MS).toISOString();
  for (const r of await q(sql`
    select h.workspace_id, r.workbook_id, h.run_id, r.column_id, h.id as hold_id, 0 as expected, h.amount - h.charged as actual
    from credit_holds h left join workbook_runs r on r.id = h.run_id
    where h.source = 'workbook' and h.status = 'held' and h.expires_at < ${staleBefore}::timestamptz ${ws("h.workspace_id")}`)) add("hold_expired", r);
}

/** What names one finding from one day to the next. */
export const workbookFindingKey = (f: Pick<WorkbookFinding, "problem" | "workspace_id" | "run_id" | "row_id" | "column_id" | "transaction_id" | "hold_id">) =>
  [f.problem, f.workspace_id, f.run_id, f.row_id, f.column_id, f.run_id ? null : f.transaction_id, f.hold_id].join("|");

export interface WorkbookDailySummary extends Record<string, unknown> {
  day: string;
  totals: WorkbookReconciliation["totals"];
  open: number;
  corrected: number;
  new: number;
  stillOpen: number;
  /** Open last time and not now: put right, or no longer there. */
  resolved: number;
  byProblem: Partial<Record<WorkbookProblem, { open: number; corrected: number; credits: number }>>;
}

export function summariseWorkbooks(result: WorkbookReconciliation, previous: WorkbookFinding[], now = new Date()): WorkbookDailySummary {
  const open = result.findings.filter((f) => f.status === "open");
  const before = new Set(previous.filter((f) => f.status === "open").map(workbookFindingKey));
  const present = new Set(open.map(workbookFindingKey));
  const byProblem: WorkbookDailySummary["byProblem"] = {};
  for (const f of result.findings) {
    const entry = (byProblem[f.problem] ??= { open: 0, corrected: 0, credits: 0 });
    entry[f.status] += 1;
    if (f.status === "open") entry.credits += Math.abs((f.actual ?? 0) - (f.expected ?? 0));
  }
  return {
    day: now.toISOString().slice(0, 10),
    totals: result.totals,
    open: open.length,
    corrected: result.findings.length - open.length,
    new: open.filter((f) => !before.has(workbookFindingKey(f))).length,
    stillOpen: open.filter((f) => before.has(workbookFindingKey(f))).length,
    resolved: [...before].filter((key) => !present.has(key)).length,
    byProblem,
  };
}

/** PRD release gate: "Reconciliation is clean for 7 consecutive days in beta" (WB2-111). */
export const CLEAN_DAYS_REQUIRED = 7;

/** What starts a nightly run: the scheduler, or the worker making up a run the scheduler missed while it was down. */
export const NIGHTLY_TRIGGERS = ["schedule", "catch_up"];

export interface RecordedReconciliation {
  startedAt: Date;
  triggeredBy: string;
  summary: Partial<WorkbookDailySummary> | null;
}

export interface WorkbookCleanDays {
  met: boolean;
  /** Consecutive clean days up to the latest nightly run. */
  cleanDays: number;
  /** Why counting stopped, when the gate is not met. */
  reason: "no_recent_run" | "open_findings" | "holds_not_checked" | "day_missing" | "too_few_days" | null;
  /** The day that stopped the count, YYYY-MM-DD. */
  stoppedAt: string | null;
}

/**
 * Counts clean days from the nightly runs on record. A day counts only if its latest nightly run (scheduled, or made up
 * the same day) found nothing open and checked the reservation system's holds: a day when holds could not be checked, or
 * only the stand-in's were, is not clean however few findings it has. Runs by hand don't count. It reads only what it is
 * given.
 */
export function workbookCleanDays(runs: RecordedReconciliation[], now = new Date()): WorkbookCleanDays {
  const day = (date: Date) => date.toISOString().slice(0, 10);
  const nightly = new Map<string, RecordedReconciliation>();
  for (const run of [...runs].sort((a, z) => a.startedAt.getTime() - z.startedAt.getTime())) if (NIGHTLY_TRIGGERS.includes(run.triggeredBy) && run.summary) nightly.set(day(run.startedAt), run);
  const back = (date: Date, days: number) => new Date(date.getTime() - days * 86_400_000);
  // Today's run may not have happened yet.
  let at = nightly.has(day(now)) ? now : back(now, 1);
  let cleanDays = 0;
  const stop = (reason: NonNullable<WorkbookCleanDays["reason"]>): WorkbookCleanDays => ({ met: false, cleanDays, reason, stoppedAt: day(at) });
  while (cleanDays < CLEAN_DAYS_REQUIRED) {
    const run = nightly.get(day(at));
    if (!run) return stop(cleanDays ? ([...nightly.keys()].some((d) => d < day(at)) ? "day_missing" : "too_few_days") : "no_recent_run");
    if (run.summary!.open !== 0) return stop("open_findings");
    if (run.summary!.totals?.holds !== "checked") return stop("holds_not_checked");
    cleanDays += 1;
    at = back(at, 1);
  }
  return { met: true, cleanDays, reason: null, stoppedAt: null };
}
