import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createDb, postCreditTransaction, reconcileCreditLedger, schema, workbookCleanDays } from "@skout/db";
import { availableCredits, commit as apiCommit, releaseExpiredHolds } from "./api-credits.service.js";
import { chargeWorkbookCell } from "./workbook-billing.service.js";
import { openWorkbookHolds, workbookCreditHolds } from "./workbook-credit-holds.js";
import { WORKBOOK_HOLD_TTL_MS, createSharedWorkbookCreditHolds } from "./workbook-shared-holds.js";

/**
 * WB2-030: workbook holds in the shared reservation table. What only stored holds can promise: seen by every process,
 * kept across a restart, spendable by nothing else, and swept only when nobody is working their run.
 */
const url = process.env.COPS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const maybe = url ? describe : describe.skip;
const { workspaces, users, workspaceMembers, workbooks, workbookColumns, workbookRows, workbookRuns, creditBalances, creditHolds, creditTransactions, auditLogs } = schema;

describe("which holds runs use", () => {
  it("has none in production unless shared holds are switched on", () => {
    expect(workbookCreditHolds(null as never, "production")).toBeNull();
    expect(workbookCreditHolds(null as never, "production", "shared")).not.toBeNull();
  });
});

maybe("shared workbook credit holds (Postgres)", () => {
  const { db, sql } = createDb(url as string);
  const made: string[] = [];
  const people: string[] = [];

  afterAll(async () => {
    for (const id of made) await db.delete(workspaces).where(eq(workspaces.id, id));
    for (const id of people) await db.delete(users).where(eq(users.id, id));
    await sql.end();
  });

  async function scene(balance: number, status = "running") {
    const workspaceId = randomUUID();
    const owner = randomUUID();
    await db.insert(workspaces).values({ id: workspaceId, name: "Holds", slug: `wb-holds-${workspaceId}` });
    await db.insert(users).values({ id: owner, email: `wb-holds-${owner}@test.com` });
    await db.insert(workspaceMembers).values({ workspaceId, userId: owner, role: "owner" });
    await db.insert(creditBalances).values({ workspaceId, balance });
    made.push(workspaceId);
    people.push(owner);
    const [book] = await db.insert(workbooks).values({ workspaceId, name: "Leads", createdBy: owner }).returning();
    const [column] = await db.insert(workbookColumns).values({ workbookId: book!.id, name: "Phone", type: "enrichment", operation: "find_phone", position: 0 }).returning();
    const rows = (await db.insert(workbookRows).values(Array.from({ length: 5 }, (_, i) => ({ workbookId: book!.id, position: i }))).returning()).map((r) => r.id);
    const run = async (max = 1_000) => (await db.insert(workbookRuns).values({ workbookId: book!.id, columnId: column!.id, scope: "all", status, maxCredits: max, startedBy: owner }).returning())[0]!.id;
    return { workspaceId, owner, rows, runId: await run(), run };
  }
  const found = { operation: "find_phone" as const, status: "found" as const, credits: 10 };
  const holdRow = async (id: string) => (await db.select().from(creditHolds).where(eq(creditHolds.id, id)))[0]!;
  const releasesOf = (holdId: string) => db.select({ actorType: auditLogs.actorType, actorId: auditLogs.actorId, after: auditLogs.afterState }).from(auditLogs).where(and(eq(auditLogs.entityId, holdId), eq(auditLogs.action, "workbook.credit_hold.released")));

  it("is seen by another instance, as after a restart or in another process", async () => {
    const s = await scene(100);
    const hold = await createSharedWorkbookCreditHolds(db).reserve({ workspaceId: s.workspaceId, runId: s.runId, chunk: 1, amount: 50 });
    const other = createSharedWorkbookCreditHolds(db);
    expect(await other.reserve({ workspaceId: s.workspaceId, runId: s.runId, chunk: 1, amount: 50 })).toMatchObject({ holdId: hold.holdId, existing: true });
    expect((await openWorkbookHolds(db, "production", "shared"))!.filter((h) => h.workspaceId === s.workspaceId)).toEqual([{ holdId: hold.holdId, workspaceId: s.workspaceId, runId: s.runId, remaining: 50 }]);
    expect(await other.commit(hold.holdId!, { rowId: s.rows[0]!, result: found })).toMatchObject({ charged: 10, replayed: false });
    expect(await other.commit(hold.holdId!, { rowId: s.rows[0]!, result: found })).toMatchObject({ charged: 0, replayed: true });
    expect(await availableCredits(db, s.workspaceId)).toEqual({ balance: 90, held: 40, available: 50 });
    expect(await other.release(hold.holdId!)).toEqual({ released: 40 });
    expect(await other.release(hold.holdId!)).toEqual({ released: 0 });
    expect(await holdRow(hold.holdId!)).toMatchObject({ status: "committed", amount: 50, charged: 10, source: "workbook", apiKeyId: null });
    expect(await availableCredits(db, s.workspaceId)).toEqual({ balance: 90, held: 0, available: 90 });
  });

  it("keeps what it holds from every other spender, and charges the last credits it reserved", async () => {
    const s = await scene(30);
    const holds = createSharedWorkbookCreditHolds(db);
    const hold = await holds.reserve({ workspaceId: s.workspaceId, runId: s.runId, chunk: 1, amount: 30 });
    // Another run, and any other consumer of the wallet, finds nothing to spend.
    await expect(holds.reserve({ workspaceId: s.workspaceId, runId: await s.run(), chunk: 1, amount: 1 })).rejects.toMatchObject({ code: "INSUFFICIENT_CREDITS" });
    await expect(postCreditTransaction(db, { workspaceId: s.workspaceId, amount: -1, kind: "consume", action: "test", referenceId: "x", idempotencyKey: `x-${s.runId}`, actor: { type: "system", id: null } })).rejects.toMatchObject({ code: "INSUFFICIENT_CREDITS" });
    for (const rowId of s.rows.slice(0, 3)) expect((await holds.commit(hold.holdId!, { rowId, result: found })).charged).toBe(10);
    await expect(holds.commit(hold.holdId!, { rowId: s.rows[3]!, result: found })).rejects.toMatchObject({ code: "CHARGE_OVER_HOLD" });
    expect(await availableCredits(db, s.workspaceId)).toEqual({ balance: 0, held: 0, available: 0 });
  });

  it("lets only one of two reservations of the same credits through", async () => {
    const s = await scene(10);
    const other = await s.run();
    const results = await Promise.allSettled([s.runId, other].map((runId) => createSharedWorkbookCreditHolds(db).reserve({ workspaceId: s.workspaceId, runId, chunk: 1, amount: 10 })));
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("is never settled by the public API's own functions or its sweeper", async () => {
    const s = await scene(100);
    const hold = await createSharedWorkbookCreditHolds(db).reserve({ workspaceId: s.workspaceId, runId: s.runId, chunk: 1, amount: 20 });
    await expect(apiCommit(db, hold.holdId, 5, "people.lookup")).rejects.toMatchObject({ statusCode: 404 });
    // Both sweeps run on a clock in 2000: other test files share this database, and a sweep with a later clock
    // would release their holds too.
    await db.update(creditHolds).set({ expiresAt: new Date("2000-01-01T00:00:00Z") }).where(eq(creditHolds.id, hold.holdId!));
    const swept = await releaseExpiredHolds(db, new Date("2000-01-02T00:00:00Z"));
    expect(swept.map((h) => h.id)).not.toContain(hold.holdId);
    expect((await holdRow(hold.holdId!)).status).toBe("held");
  });

  it("sweeps a hold only once it has expired and no worker holds its run; a working block keeps it", async () => {
    const s = await scene(100);
    // A clock in 2000, so that these sweeps can reach no hold but this one.
    let now = new Date("2000-01-01T00:00:00Z");
    const holds = createSharedWorkbookCreditHolds(db, { now: () => now });
    const hold = await holds.reserve({ workspaceId: s.workspaceId, runId: s.runId, chunk: 1, amount: 20 });
    const swept = async () => (await holds.releaseExpired()).filter((h) => h.runId === s.runId);
    expect(await swept()).toEqual([]);
    // Past its expiry, but a worker still holds the run.
    now = new Date(now.getTime() + WORKBOOK_HOLD_TTL_MS + 1_000);
    await db.update(workbookRuns).set({ leaseExpiresAt: new Date(now.getTime() + 60_000) }).where(eq(workbookRuns.id, s.runId));
    expect(await swept()).toEqual([]);
    // The worker's heartbeat keeps it counted against the wallet.
    await holds.extend(hold.holdId!);
    expect((await holdRow(hold.holdId!)).expiresAt.getTime()).toBe(now.getTime() + WORKBOOK_HOLD_TTL_MS);
    // The worker dies: the lease runs out, then the hold.
    now = new Date(now.getTime() + WORKBOOK_HOLD_TTL_MS + 1_000);
    expect(await swept()).toEqual([{ holdId: hold.holdId, runId: s.runId, released: 20 }]);
    await expect(holds.commit(hold.holdId!, { rowId: s.rows[0]!, result: found })).rejects.toMatchObject({ code: "HOLD_RELEASED" });
  });

  it("is really checked by the nightly reconciliation: a hold left open is a finding, and a clean night counts", async () => {
    const s = await scene(100);
    const holds = createSharedWorkbookCreditHolds(db);
    const hold = await holds.reserve({ workspaceId: s.workspaceId, runId: s.runId, chunk: 1, amount: 20 });
    await db.update(workbookRuns).set({ status: "cancelled" }).where(eq(workbookRuns.id, s.runId));
    const night = async () => reconcileCreditLedger(db, { workspaceId: s.workspaceId, openWorkbookHolds: await openWorkbookHolds(db, "production", "shared") });
    const dirty = await night();
    expect(dirty.workbookFindings.map((f) => f.problem)).toEqual(["hold_open_after_run"]);
    expect(dirty.apiMismatches).toEqual([]);
    await holds.release(hold.holdId!);
    const clean = await night();
    expect(clean.workbookSummary).toMatchObject({ open: 0, totals: { holds: "checked" } });
    const seven = Array.from({ length: 7 }, (_, i) => ({ startedAt: new Date(Date.now() - i * 86_400_000), triggeredBy: "schedule", summary: clean.workbookSummary }));
    expect(workbookCleanDays(seven)).toMatchObject({ met: true, cleanDays: 7 });
  });

  const check = async (workspaceId: string, now?: Date) => {
    const result = await reconcileCreditLedger(db, { workspaceId, now, openWorkbookHolds: await openWorkbookHolds(db, "production", "shared") });
    return result.workbookFindings.filter((f) => f.problem.startsWith("hold") || f.problem === "duplicate_hold").map((f) => ({ problem: f.problem, expected: f.expected, actual: f.actual }));
  };
  const ledgerOf = (workspaceId: string) => db.select().from(creditTransactions).where(eq(creditTransactions.workspaceId, workspaceId));

  it("finds stored holds that disagree with the ledger, double up or outlive their expiry, and changes nothing", async () => {
    const s = await scene(100);
    const holds = createSharedWorkbookCreditHolds(db);
    const hold = await holds.reserve({ workspaceId: s.workspaceId, runId: s.runId, chunk: 1, amount: 40 });
    await holds.commit(hold.holdId!, { rowId: s.rows[0]!, result: found });
    expect(await check(s.workspaceId)).toEqual([]);

    // The hold says more was charged than the ledger has, then less.
    for (const charged of [20, 0]) {
      await db.update(creditHolds).set({ charged }).where(eq(creditHolds.id, hold.holdId!));
      expect(await check(s.workspaceId)).toEqual([{ problem: "hold_charge_mismatch", expected: charged, actual: 10 }]);
    }
    await db.update(creditHolds).set({ charged: 10 }).where(eq(creditHolds.id, hold.holdId!));

    // The same block held twice.
    const [copy] = await db.insert(creditHolds).values({ ...(await holdRow(hold.holdId!)), id: randomUUID(), requestId: `workbook:${s.runId}:chunk:1:copy`, charged: 0 }).returning();
    expect(await check(s.workspaceId)).toEqual([{ problem: "duplicate_hold", expected: 1, actual: 2 }]);
    await db.delete(creditHolds).where(eq(creditHolds.id, copy!.id));

    // Nothing released it for over an hour after it expired.
    const later = new Date((await holdRow(hold.holdId!)).expiresAt.getTime() + 61 * 60_000);
    expect(await check(s.workspaceId, later)).toContainEqual({ problem: "hold_expired", expected: 0, actual: 30 });

    // A charge for a run that has no hold at all.
    const unheld = await s.run();
    await chargeWorkbookCell(db, { workspaceId: s.workspaceId, runId: unheld, rowId: s.rows[1]!, result: found });
    const before = { holds: await db.select().from(creditHolds).where(eq(creditHolds.workspaceId, s.workspaceId)), ledger: await ledgerOf(s.workspaceId) };
    expect(await check(s.workspaceId)).toEqual([{ problem: "hold_charge_mismatch", expected: 0, actual: 10 }]);
    expect({ holds: await db.select().from(creditHolds).where(eq(creditHolds.workspaceId, s.workspaceId)), ledger: await ledgerOf(s.workspaceId) }).toEqual(before);
  });

  it("frees what a run's earlier blocks still hold, keeping what they charged, and leaves the current block alone", async () => {
    const s = await scene(100);
    const holds = createSharedWorkbookCreditHolds(db);
    const dead = await holds.reserve({ workspaceId: s.workspaceId, runId: s.runId, chunk: 1, amount: 30 });
    await holds.commit(dead.holdId!, { rowId: s.rows[0]!, result: found });
    const current = await holds.reserve({ workspaceId: s.workspaceId, runId: s.runId, chunk: 2, amount: 20 });
    const other = await holds.reserve({ workspaceId: s.workspaceId, runId: await s.run(), chunk: 1, amount: 10 });
    expect(await holds.releaseEarlier(s.runId, 2)).toEqual([{ holdId: dead.holdId, released: 20 }]);
    expect(await holdRow(dead.holdId!)).toMatchObject({ status: "committed", charged: 10 });
    expect([(await holdRow(current.holdId!)).status, (await holdRow(other.holdId!)).status]).toEqual(["held", "held"]);
    // The dead worker, had it only been slow, can charge nothing more.
    await expect(holds.commit(dead.holdId!, { rowId: s.rows[1]!, result: found })).rejects.toMatchObject({ code: "HOLD_RELEASED" });
    expect(await availableCredits(db, s.workspaceId)).toEqual({ balance: 90, held: 30, available: 60 });
  });

  it("never reserves past the maximum a run was confirmed for, nor for a run that is not being worked", async () => {
    const s = await scene(1_000);
    const holds = createSharedWorkbookCreditHolds(db);
    const runId = await s.run(30);
    const first = await holds.reserve({ workspaceId: s.workspaceId, runId, chunk: 1, amount: 20 });
    await expect(holds.reserve({ workspaceId: s.workspaceId, runId, chunk: 2, amount: 11 })).rejects.toMatchObject({ code: "RESERVATION_OVER_MAXIMUM", details: { maximum: 30, room: 10 } });
    // What was charged still counts once the block is settled; what was released is free to reserve again.
    await holds.commit(first.holdId!, { rowId: s.rows[0]!, result: found });
    await holds.release(first.holdId!);
    await expect(holds.reserve({ workspaceId: s.workspaceId, runId, chunk: 2, amount: 21 })).rejects.toMatchObject({ code: "RESERVATION_OVER_MAXIMUM" });
    expect(await holds.reserve({ workspaceId: s.workspaceId, runId, chunk: 2, amount: 20 })).toMatchObject({ amount: 20 });
    for (const status of ["queued", "paused", "cancelled", "completed"]) {
      await db.update(workbookRuns).set({ status }).where(eq(workbookRuns.id, runId));
      await expect(holds.reserve({ workspaceId: s.workspaceId, runId, chunk: 3, amount: 1 }), status).rejects.toMatchObject({ code: "RUN_NOT_ACTIVE" });
    }
  });

  it("frees everything a stopped run holds, and nothing of another run", async () => {
    const s = await scene(100);
    const holds = createSharedWorkbookCreditHolds(db);
    const hold = await holds.reserve({ workspaceId: s.workspaceId, runId: s.runId, chunk: 1, amount: 30 });
    const other = await holds.reserve({ workspaceId: s.workspaceId, runId: await s.run(), chunk: 1, amount: 10 });
    const by = { cause: "cancelled" as const, userId: s.owner };
    expect(await holds.releaseRun(s.runId, by)).toEqual([{ holdId: hold.holdId, released: 30 }]);
    expect(await holds.releaseRun(s.runId, by)).toEqual([]);
    expect((await holdRow(other.holdId!)).status).toBe("held");
    expect(await availableCredits(db, s.workspaceId)).toEqual({ balance: 100, held: 10, available: 90 });
  });

  it("records who or what freed a hold that its own block did not settle, once", async () => {
    const s = await scene(100);
    const holds = createSharedWorkbookCreditHolds(db);
    const reserve = async (runId: string, chunk = 1) => (await holds.reserve({ workspaceId: s.workspaceId, runId, chunk, amount: 20 })).holdId!;

    const settled = await reserve(s.runId);
    await holds.release(settled);
    expect(await releasesOf(settled)).toEqual([]);

    const cancelled = await reserve(await s.run());
    await holds.commit(cancelled, { rowId: s.rows[0]!, result: found });
    const runId = (await holdRow(cancelled)).runId!;
    await holds.releaseRun(runId, { cause: "cancelled", userId: s.owner });
    await holds.release(cancelled);
    expect(await releasesOf(cancelled)).toEqual([{ actorType: "user", actorId: s.owner, after: { runId, chunk: 1, cause: "cancelled", reserved: 20, charged: 10, released: 10 } }]);

    const dead = await reserve(s.runId, 2);
    await holds.releaseEarlier(s.runId, 3);
    expect(await releasesOf(dead)).toMatchObject([{ actorType: "system", actorId: null, after: { cause: "taken_over", released: 20 } }]);

    // A clock in 2000, as above: this sweep must not reach other test files' holds.
    const old = await reserve(s.runId, 3);
    await db.update(creditHolds).set({ expiresAt: new Date("2000-01-01T00:00:00Z") }).where(eq(creditHolds.id, old));
    await createSharedWorkbookCreditHolds(db, { now: () => new Date("2000-01-02T00:00:00Z") }).releaseExpired();
    expect(await releasesOf(old)).toMatchObject([{ actorType: "system", actorId: null, after: { cause: "expired", released: 20 } }]);
  });

  it("gives one workspace no way to another's run, hold or balance", async () => {
    const a = await scene(100);
    const b = await scene(100);
    const holds = createSharedWorkbookCreditHolds(db);
    const hold = await holds.reserve({ workspaceId: a.workspaceId, runId: a.runId, chunk: 1, amount: 20 });
    // B's workspace with A's run id, which answers the same as a run that does not exist.
    const refusal = await holds.reserve({ workspaceId: b.workspaceId, runId: a.runId, chunk: 9, amount: 5 }).catch((e: Error) => e);
    expect(refusal).toMatchObject({ code: "NOT_FOUND", message: "Run not found" });
    await expect(holds.reserve({ workspaceId: b.workspaceId, runId: randomUUID(), chunk: 9, amount: 5 })).rejects.toMatchObject({ code: "NOT_FOUND", message: "Run not found" });
    // A row of B's on A's hold charges nobody.
    await expect(holds.commit(hold.holdId!, { rowId: b.rows[0]!, result: found })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await availableCredits(db, a.workspaceId)).toEqual({ balance: 100, held: 20, available: 80 });
    expect(await availableCredits(db, b.workspaceId)).toEqual({ balance: 100, held: 0, available: 100 });
    expect([...(await ledgerOf(a.workspaceId)), ...(await ledgerOf(b.workspaceId))]).toEqual([]);
  });

  it("finds refunds larger than their charge, and releases and commits that contradict themselves", async () => {
    const s = await scene(100);
    const holds = createSharedWorkbookCreditHolds(db);
    const hold = await holds.reserve({ workspaceId: s.workspaceId, runId: s.runId, chunk: 1, amount: 20 });
    await holds.commit(hold.holdId!, { rowId: s.rows[0]!, result: found });
    await holds.release(hold.holdId!);
    const found_ = async () => (await reconcileCreditLedger(db, { workspaceId: s.workspaceId, openWorkbookHolds: [] })).workbookFindings.map((f) => [f.problem, f.expected, f.actual]).filter(([p]) => p === "hold_state_invalid" || p === "refund_over_charge");
    expect(await found_()).toEqual([]);
    // Released although it charged, then committed although it charged nothing.
    await db.update(creditHolds).set({ status: "released" }).where(eq(creditHolds.id, hold.holdId!));
    expect(await found_()).toEqual([["hold_state_invalid", 20, 10]]);
    await db.update(creditHolds).set({ status: "committed", charged: 0 }).where(eq(creditHolds.id, hold.holdId!));
    expect(await found_()).toEqual([["hold_state_invalid", 20, 0]]);
    await db.update(creditHolds).set({ status: "committed", charged: 10 }).where(eq(creditHolds.id, hold.holdId!));
    // The database itself refuses a held hold with a settlement time, or a settled one without.
    for (const refused of [{ status: "held" }, { settledAt: null }]) await expect(db.update(creditHolds).set(refused).where(eq(creditHolds.id, hold.holdId!))).rejects.toThrow();
    const [charge] = await ledgerOf(s.workspaceId);
    for (const amount of [10, 5]) await postCreditTransaction(db, { workspaceId: s.workspaceId, amount, kind: "refund", action: "correction", reason: "test", compensatesId: charge!.id });
    const before = await ledgerOf(s.workspaceId);
    expect(await found_()).toEqual([["refund_over_charge", 10, 15]]);
    expect(await ledgerOf(s.workspaceId)).toEqual(before);
  });
});
