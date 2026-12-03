import { afterAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { createDb, postCreditTransaction, reconcileCreditLedger, reconcileWorkbookCredits, schema, summariseWorkbooks, STALLED_RUN_MS, type WorkbookFinding } from "@skout/db";
import { grantSystemMemberRole } from "@skout/auth";
import { loadEnv } from "../config/env.js";
import { runCreditReconciliation } from "../workers/credit-reconciliation.worker.js";
import { RECONCILIATION_NOTIFICATION } from "./workbook-reconciliation-alert.service.js";
import { createSharedWorkbookCreditHolds } from "./workbook-shared-holds.js";

// Each mismatch logged at error level is an alert.
const logged = vi.hoisted(() => ({ errors: [] as Array<{ msg: string; fields: Record<string, unknown> }> }));
vi.mock("@skout/observability", async (original) => {
  const real = await original<typeof import("@skout/observability")>();
  return {
    ...real,
    createLogger: (module: string) => Object.assign(Object.create(real.createLogger(module)), { error: (msg: string, fields: Record<string, unknown>) => logged.errors.push({ msg, fields }) }),
  };
});

/** WB2-111: workbook runs, charges and holds checked against the ledger, without ever changing it. */
const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);
const { workspaces, users, workspaceMembers, workbooks, workbookColumns, workbookRows, workbookCells, workbookRuns, workbookRunRows, creditTransactions, creditBalances, creditReconciliationRuns, auditLogs, notifications } = schema;

describe.skipIf(!hasDatabase)("Workbook credit reconciliation", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const made: string[] = [];
  afterAll(async () => {
    for (const id of made) await db.delete(workspaces).where(eq(workspaces.id, id));
    await sql.end();
  });

  const PRICE = { operation: "contacts.phone_find", platform: 10, workspace: 8 };

  /** A workbook with one phone column and a completed run over `outcomes`, charged exactly as the engine would. */
  async function scenario() {
    const workspaceId = randomUUID();
    await db.insert(workspaces).values({ id: workspaceId, name: "Recon", slug: `wb-recon-${workspaceId}` });
    made.push(workspaceId);
    await postCreditTransaction(db, { workspaceId, amount: 10_000, kind: "grant", action: "provision" });
    const [book] = await db.insert(workbooks).values({ workspaceId, name: "Recon" }).returning();
    const [column] = await db.insert(workbookColumns).values({ workbookId: book!.id, name: "Phone", type: "enrichment", operation: "find_phone", position: 0 }).returning();
    const run = async (more: Partial<typeof workbookRuns.$inferInsert> = {}) =>
      (await db.insert(workbookRuns).values({ workbookId: book!.id, columnId: column!.id, scope: "all", status: "completed", maxCredits: 1_000, settings: { kind: "enrichment", operation: "find_phone", price: PRICE }, finishedAt: new Date(), ...more }).returning())[0]!.id;
    let position = 0;
    const row = async () => (await db.insert(workbookRows).values({ workbookId: book!.id, position: position++ }).returning())[0]!.id;
    const reference = (runId: string, rowId: number) => `workbook:${book!.id}:run:${runId}:row:${rowId}:column:${column!.id}`;
    const charge = (runId: string, rowId: number, credits: number, more: Partial<Parameters<typeof postCreditTransaction>[1]> = {}) =>
      postCreditTransaction(db, { workspaceId, amount: -credits, kind: "consume", category: "data", action: "workbook.find_phone", referenceId: reference(runId, rowId), idempotencyKey: reference(runId, rowId), ...more });
    /** One row of a run, as the engine leaves it. */
    async function worked(runId: string, o: { outcome?: string; charged?: number; plannedAs?: string; foundVia?: "skout" | "cache" | "own_key:lusha"; ledger?: number | null; cell?: number }) {
      const rowId = await row();
      const charged = o.charged ?? 0;
      await db.insert(workbookRunRows).values({ runId, rowId, seq: position, plannedAs: o.plannedAs ?? "run", status: "done", outcome: o.outcome ?? "found", chargedCredits: charged });
      await db.insert(workbookCells).values({ workbookId: book!.id, rowId, columnId: column!.id, state: (o.outcome ?? "found") as "found", value: "+1", foundVia: o.foundVia ?? null, creditsCharged: o.cell ?? charged });
      const owed = o.ledger === undefined ? charged : o.ledger;
      const entry = owed ? await charge(runId, rowId, owed) : null;
      await sql`update workbook_runs set credits_used = credits_used + ${charged} where id = ${runId}`;
      return { rowId, transactionId: entry?.transaction.id };
    }
    return { workspaceId, workbookId: book!.id, columnId: column!.id, run, row, charge, worked, reference };
  }
  const check = (workspaceId: string, opts: Parameters<typeof reconcileWorkbookCredits>[1] = {}) => reconcileWorkbookCredits(db, { workspaceId, ...opts });
  const problems = (findings: WorkbookFinding[]) => findings.map((f) => [f.problem, f.status]).sort();
  const ledger = (workspaceId: string) => db.select().from(creditTransactions).where(eq(creditTransactions.workspaceId, workspaceId)).orderBy(asc(creditTransactions.seq));
  const everything = async (workspaceId: string) => JSON.stringify([await ledger(workspaceId), await db.select().from(creditBalances).where(eq(creditBalances.workspaceId, workspaceId)), await sql`select * from workbook_runs r join workbooks b on b.id = r.workbook_id where b.workspace_id = ${workspaceId} order by r.id`]);

  it("passes found, missed, failed, skipped, reused and own-key rows charged as they should be", async () => {
    const s = await scenario();
    const run = await s.run();
    await s.worked(run, { charged: 10, foundVia: "skout" });
    await s.worked(run, { charged: 8, foundVia: "own_key:lusha" });
    for (const outcome of ["not_found", "error", "skipped"]) await s.worked(run, { outcome });
    await s.worked(run, { plannedAs: "reuse", foundVia: "cache" });
    const cancelled = await s.run({ status: "cancelled" });
    await s.worked(cancelled, { charged: 10, foundVia: "skout" });
    await db.insert(workbookRunRows).values({ runId: cancelled, rowId: await s.row(), seq: 99, plannedAs: "run", status: "pending" });
    const result = await check(s.workspaceId, { openHolds: [] });
    expect(result.findings).toEqual([]);
    expect(result.totals).toMatchObject({ runs: 2, charges: 3, creditsCharged: 28, creditsCorrected: 0, holds: "checked", openHolds: 0 });
    expect((await check(s.workspaceId)).totals.holds).toBe("not_available");
  });

  const cases: Array<[string, string[], (s: Awaited<ReturnType<typeof scenario>>, run: string) => Promise<unknown>]> = [
    ["a charge for a miss", ["charge_for_unbillable_outcome"], (s, run) => s.worked(run, { outcome: "not_found", charged: 10 })],
    ["a charge for an error", ["charge_for_unbillable_outcome"], (s, run) => s.worked(run, { outcome: "error", charged: 10 })],
    ["a charge for a skipped row", ["charge_for_unbillable_outcome"], (s, run) => s.worked(run, { outcome: "skipped", charged: 10 })],
    ["a charge for a reused value", ["charge_for_cached_value"], (s, run) => s.worked(run, { plannedAs: "reuse", charged: 10 })],
    ["an own-key value charged at the full price", ["wrong_price"], (s, run) => s.worked(run, { charged: 10, foundVia: "own_key:lusha" })],
    ["a platform value charged at the own-key price", ["wrong_price"], (s, run) => s.worked(run, { charged: 8, foundVia: "skout" })],
    ["an amount that is no price", ["wrong_price"], (s, run) => s.worked(run, { charged: 7, foundVia: "skout" })],
    ["a row and cell charged with nothing in the ledger", ["missing_ledger_entry", "missing_ledger_entry", "run_total_mismatch"], (s, run) => s.worked(run, { charged: 10, ledger: null, foundVia: "skout" })],
    ["a ledger charge the row doesn't record", ["row_charge_mismatch", "run_total_mismatch"], (s, run) => s.worked(run, { charged: 0, ledger: 10 })],
    [
      "a cell charged twice",
      ["duplicate_charge", "row_charge_mismatch", "run_total_mismatch"],
      async (s, run) => {
        const { rowId } = await s.worked(run, { charged: 10, foundVia: "skout" });
        await s.charge(run, rowId, 10, { idempotencyKey: `${s.reference(run, rowId)}:again` });
      },
    ],
    ["a run total that differs from its rows", ["run_total_mismatch"], async (s, run) => (await s.worked(run, { charged: 10, foundVia: "skout" }), sql`update workbook_runs set credits_used = 30 where id = ${run}`)],
    ["a run past its maximum", ["charge_over_run_maximum"], async (s, run) => (await s.worked(run, { charged: 10, foundVia: "skout" }), sql`update workbook_runs set max_credits = 5 where id = ${run}`)],
    ["a charge for a run that doesn't exist", ["charge_without_operation"], async (s) => s.charge(randomUUID(), await s.row(), 10)],
    ["a charge for a row the run never had", ["charge_without_operation", "run_total_mismatch"], async (s, run) => s.charge(run, await s.row(), 10)],
    ["a charge labelled with another operation", ["action_mismatch"], async (s, run) => {
      const { rowId } = await s.worked(run, { charged: 10, ledger: null, foundVia: "skout" });
      await s.charge(run, rowId, 10, { action: "workbook.find_email" });
    }],
    ["a workbook charge with no usable reference", ["malformed_reference"], (s) => postCreditTransaction(db, { workspaceId: s.workspaceId, amount: -3, kind: "consume", action: "workbook.find_phone", referenceId: "workbook:lost" })],
    ["a charge on a free column", ["charge_for_free_column"], async (s) => {
      const run = await s.run({ settings: { kind: "ai", operation: "ai" } });
      await s.worked(run, { charged: 10 });
    }],
    ["a running run nothing has worked on", ["stalled_run"], async (s) => s.run({ status: "running", updatedAt: new Date(Date.now() - STALLED_RUN_MS - 60_000) })],
  ];

  it.each(cases)("finds %s, and changes nothing", async (_name, expected, plant) => {
    const s = await scenario();
    await plant(s, await s.run());
    const before = await everything(s.workspaceId);
    const result = await check(s.workspaceId);
    expect(result.findings.filter((f) => f.status === "open").map((f) => f.problem).sort()).toEqual(expected);
    for (const finding of result.findings) expect(finding).toMatchObject({ source: "workbook", workspace_id: s.workspaceId });
    await check(s.workspaceId);
    expect(await everything(s.workspaceId)).toBe(before);
  });

  it("finds holds left open after a run completed, failed or was cancelled, but not a working run's", async () => {
    const s = await scenario();
    const runs = await Promise.all(["completed", "failed", "cancelled", "running", "queued"].map(async (status) => [status, await s.run({ status })] as const));
    const openHolds = runs.map(([status, runId]) => ({ holdId: `hold-${status}`, workspaceId: s.workspaceId, runId, remaining: 40 }));
    openHolds.push({ holdId: "hold-gone", workspaceId: s.workspaceId, runId: randomUUID(), remaining: 5 }, { holdId: "hold-spent", workspaceId: s.workspaceId, runId: runs[0]![1], remaining: 0 });
    const result = await check(s.workspaceId, { openHolds });
    expect(result.findings.map((f) => [f.problem, f.hold_id, f.actual]).sort()).toEqual([
      ["hold_open_after_run", "hold-cancelled", 40],
      ["hold_open_after_run", "hold-completed", 40],
      ["hold_open_after_run", "hold-failed", 40],
      ["hold_open_after_run", "hold-gone", 5],
    ]);
  });

  it("lists the stored holds that are unsettled, and none once released", async () => {
    const s = await scenario();
    const run = await s.run({ status: "running" });
    await db.update(workbookRuns).set({ startedBy: null }).where(eq(workbookRuns.id, run));
    const holds = createSharedWorkbookCreditHolds(db);
    await db.update(workbookRuns).set({ maxCredits: 100 }).where(eq(workbookRuns.id, run));
    const mine = async () => (await holds.openHolds()).filter((h) => h.workspaceId === s.workspaceId);
    const hold = await holds.reserve({ workspaceId: s.workspaceId, runId: run, chunk: 1, amount: 20 });
    await sql`update workbook_runs set status = 'cancelled' where id = ${run}`;
    expect((await check(s.workspaceId, { openHolds: await mine() })).findings.map((f) => f.problem)).toEqual(["hold_open_after_run"]);
    await holds.release(hold.holdId!);
    expect(await mine()).toEqual([]);
  });

  it("counts a difference put right by a compensating entry as corrected, and explains charges of a deleted column", async () => {
    const s = await scenario();
    const run = await s.run();
    const { transactionId } = await s.worked(run, { outcome: "not_found", charged: 10 });
    expect(problems((await check(s.workspaceId)).findings)).toEqual([["charge_for_unbillable_outcome", "open"]]);
    // The shared convention: a new entry pointing at the one it corrects.
    await postCreditTransaction(db, { workspaceId: s.workspaceId, amount: 10, kind: "refund", action: "correction", reason: "charged a miss", compensatesId: transactionId });
    const corrected = await check(s.workspaceId);
    expect(problems(corrected.findings)).toEqual([["charge_for_unbillable_outcome", "corrected"]]);
    expect(corrected.totals).toMatchObject({ creditsCharged: 10, creditsCorrected: 10 });

    await db.delete(workbookColumns).where(eq(workbookColumns.id, s.columnId));
    await db.insert(auditLogs).values({ workspaceId: s.workspaceId, action: "workbook.column.delete", entityType: "workbook", entityId: s.workbookId, beforeState: { columnId: s.columnId } });
    const after = await check(s.workspaceId);
    expect(after.findings).toEqual([]);
    expect(after.totals.chargesForDeletedColumns).toBe(1);
  });

  it("summarises each day: new, still open and resolved", async () => {
    const s = await scenario();
    const run = await s.run();
    const first = await s.worked(run, { outcome: "error", charged: 10 });
    const day1 = await check(s.workspaceId);
    expect(summariseWorkbooks(day1, [], new Date("2027-01-01T03:15:00Z"))).toMatchObject({ day: "2027-01-01", open: 1, new: 1, stillOpen: 0, resolved: 0, byProblem: { charge_for_unbillable_outcome: { open: 1, credits: 10 } } });
    await s.worked(run, { outcome: "skipped", charged: 10 });
    const day2 = await check(s.workspaceId);
    expect(summariseWorkbooks(day2, day1.findings)).toMatchObject({ open: 2, new: 1, stillOpen: 1, resolved: 0 });
    await postCreditTransaction(db, { workspaceId: s.workspaceId, amount: 10, kind: "refund", action: "correction", reason: "fix", compensatesId: first.transactionId });
    expect(summariseWorkbooks(await check(s.workspaceId), day2.findings)).toMatchObject({ open: 1, corrected: 1, new: 0, stillOpen: 1, resolved: 1 });
  });

  it("runs nightly: records the findings and summary, logs and alerts, adds no charge however often", async () => {
    const s = await scenario();
    const run = await s.run();
    await s.worked(run, { outcome: "not_found", charged: 10 });
    // The responsible team: an admin of the ops workspace.
    const [admin] = await db.insert(users).values({ email: `recon-ops-${s.workspaceId}@test.com`, fullName: "Ops", status: "active" }).returning();
    await db.insert(workspaceMembers).values({ workspaceId: s.workspaceId, userId: admin!.id, role: "admin" });
    await grantSystemMemberRole(db, s.workspaceId, admin!.id, "admin");
    const config = { ...base, NODE_ENV: "test" as const, OPS_ALERT_WORKSPACE_ID: s.workspaceId };
    const before = await ledger(s.workspaceId);
    logged.errors = [];
    const first = await runCreditReconciliation(db, "test", config);
    const second = await runCreditReconciliation(db, "test", config);
    expect(await ledger(s.workspaceId)).toEqual(before);
    for (const report of [first, second]) expect(report.workbookFindings.filter((f) => f.workspace_id === s.workspaceId)).toHaveLength(1);
    const alert = logged.errors.find((e) => e.msg === "workbook credit mismatch" && e.fields.workspace_id === s.workspaceId)!;
    expect(alert.fields).toMatchObject({ problem: "charge_for_unbillable_outcome", workbook_id: s.workbookId, run_id: run, operation: "find_phone" });
    const [record] = await db.select().from(creditReconciliationRuns).where(eq(creditReconciliationRuns.id, second.runId!));
    expect(record!.summary).toMatchObject({ day: expect.any(String), open: expect.any(Number), totals: { holds: "checked" } });
    expect(JSON.stringify(record!.mismatches)).toContain(s.workbookId);
    expect(record!.mismatchCount).toBeGreaterThanOrEqual(1);
    const sent = await db.select().from(notifications).where(and(eq(notifications.userId, admin!.id), eq(notifications.type, RECONCILIATION_NOTIFICATION)));
    expect(sent.map((n) => n.entityId).sort()).toEqual([first.runId, second.runId].sort());
    expect(sent[0]!.body).toContain("Nothing was changed");
    // The finding the second night is the same one, still open.
    const own = (await reconcileCreditLedger(db, { workspaceId: s.workspaceId })).workbookSummary;
    expect(own).toMatchObject({ open: 1, new: 0, stillOpen: 1 });
  });
});
