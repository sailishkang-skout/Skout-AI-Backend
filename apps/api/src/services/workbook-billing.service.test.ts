/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: none owned by apps/crm. The check matches the price operation names "companies.*" and
 *     "contacts.*" (price keys, not tables); the test writes workspaces, users, workbooks and credit tables.
 *   - Owning service: apps/api
 *   - Reason: WB2-030 to WB2-033 and WB2-040 billing tests.
 *   - Review date: 2026-11-30
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { createDb, postCreditTransaction, schema } from "@skout/db";
import { runColumnWaterfall, type ColumnOperation, type ColumnResult, type CredentialSource } from "@skout/pal";
import { reserve as reserveApiCredits } from "./api-credits.service.js";
import { ApiPricingService } from "./api-pricing.service.js";
import { chargedCredits } from "./workbook-activity.service.js";
import { chargeWorkbookCell, creditsFor, maxCreditsForCell, workbookCellPrice } from "./workbook-billing.service.js";
import { STUB_HOLD_TTL_MS, createStubWorkbookCreditHolds } from "./workbook-credit-holds.js";
import { readWorkbookCreditLimits, setWorkbookCreditLimit, workbookSpend } from "./workbook-credit-limits.service.js";

const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
const { workspaces, users, workspaceMembers, workbooks, workbookColumns, workbookRows, workbookRuns, creditBalances, creditTransactions } = schema;

describe("workbook credit holds stub", () => {
  it("refuses to run in production", () => {
    expect(() => createStubWorkbookCreditHolds(null as never, { nodeEnv: "production" })).toThrow("must not run in production");
  });
});

maybe("workbook billing (WB2-030, WB2-032, WB2-033, Postgres)", () => {
  const { db, sql } = createDb(url as string);
  const made: string[] = [];
  const people: string[] = [];

  afterAll(async () => {
    for (const id of made) await db.delete(workspaces).where(eq(workspaces.id, id));
    for (const id of people) await db.delete(users).where(eq(users.id, id));
    await sql.end();
  });

  async function person(workspaceId: string) {
    const id = randomUUID();
    await db.insert(users).values({ id, email: `wb2-bill-${id}@test.com` });
    await db.insert(workspaceMembers).values({ workspaceId, userId: id, role: "member" });
    people.push(id);
    return id;
  }

  async function workspace(balance = 1_000) {
    const id = randomUUID();
    await db.insert(workspaces).values({ id, name: "Billing", slug: `wb2-bill-${id}` });
    made.push(id);
    await db.insert(creditBalances).values({ workspaceId: id, balance });
    return { id, owner: await person(id) };
  }

  /** A workbook with one column of `operation`, `rows` rows and a run of the column started by `by`. */
  async function run(workspaceId: string, by: string, opts: { operation?: ColumnOperation; rows?: number; status?: string } = {}) {
    const operation = opts.operation ?? "find_phone";
    const [book] = await db.insert(workbooks).values({ workspaceId, name: "Leads", createdBy: by }).returning();
    const [column] = await db.insert(workbookColumns).values({ workbookId: book!.id, name: "Col", type: "enrichment", operation, position: 0 }).returning();
    const rows = await db.insert(workbookRows).values(Array.from({ length: opts.rows ?? 5 }, (_, i) => ({ workbookId: book!.id, position: i }))).returning();
    const [made] = await db.insert(workbookRuns).values({ workbookId: book!.id, columnId: column!.id, scope: "all", status: opts.status ?? "running", startedBy: by }).returning();
    return { workbookId: book!.id, columnId: column!.id, runId: made!.id, rows: rows.map((r) => r.id), operation };
  }

  const found = (operation: ColumnOperation = "find_phone", credits = 10) => ({ operation, status: "found" as const, credits });
  const ledger = (workspaceId: string) => db.select().from(creditTransactions).where(eq(creditTransactions.workspaceId, workspaceId)).orderBy(asc(creditTransactions.seq));
  const balance = async (workspaceId: string) => (await db.select().from(creditBalances).where(eq(creditBalances.workspaceId, workspaceId)))[0]!.balance;
  const holds = (clock?: () => Date) => createStubWorkbookCreditHolds(db, { nodeEnv: "test", now: clock });
  const actorOf = (workspaceId: string, userId: string) => ({ workspaceId, userId });

  describe("ledger entries (WB2-032)", () => {
    it("name the category, action, workbook, run, row, column and the member", async () => {
      const ws = await workspace();
      const r = await run(ws.id, ws.owner);
      const charge = await chargeWorkbookCell(db, { workspaceId: ws.id, runId: r.runId, rowId: r.rows[0]!, result: found() });
      const reference = `workbook:${r.workbookId}:run:${r.runId}:row:${r.rows[0]}:column:${r.columnId}`;
      expect(charge).toEqual({ charged: 10, replayed: false, referenceId: reference });
      expect(await ledger(ws.id)).toEqual([
        expect.objectContaining({ amount: -10, kind: "consume", category: "data", action: "workbook.find_phone", referenceId: reference, idempotencyKey: reference, actorType: "user", actorId: ws.owner, apiKeyId: null, balanceAfter: 990 }),
      ]);
      expect((await chargedCredits(db, ws.id, r.workbookId, [r.runId])).get(r.runId)).toBe(10);
    });

    it("charge a cell once per run, however often and however concurrently it is reported", async () => {
      const ws = await workspace();
      const r = await run(ws.id, ws.owner);
      const input = { workspaceId: ws.id, runId: r.runId, rowId: r.rows[0]!, result: found() };
      const all = await Promise.all(Array.from({ length: 8 }, () => chargeWorkbookCell(db, input)));
      expect(all.filter((c) => c.charged === 10)).toHaveLength(1);
      expect(all.filter((c) => c.replayed)).toHaveLength(7);
      // Also with another price by the time of the retry, and after the limit has been used up.
      await setWorkbookCreditLimit(db, actorOf(ws.id, ws.owner), null, 0);
      expect(await chargeWorkbookCell(db, { ...input, result: found("find_phone", 12) })).toMatchObject({ charged: 0, replayed: true });
      expect(await balance(ws.id)).toBe(990);
      expect(await ledger(ws.id)).toHaveLength(1);
    });

    it("charge another run of the same cell again", async () => {
      const ws = await workspace();
      const r = await run(ws.id, ws.owner);
      const [again] = await db.insert(workbookRuns).values({ workbookId: r.workbookId, columnId: r.columnId, scope: "all", status: "running", startedBy: ws.owner }).returning();
      for (const runId of [r.runId, again!.id]) await chargeWorkbookCell(db, { workspaceId: ws.id, runId, rowId: r.rows[0]!, result: found() });
      expect(await balance(ws.id)).toBe(980);
    });

    it.each(["not_found", "error", "skipped", "needs_input"] as const)("write nothing for a cell that is %s", async (status) => {
      const ws = await workspace();
      const r = await run(ws.id, ws.owner);
      const charge = await chargeWorkbookCell(db, { workspaceId: ws.id, runId: r.runId, rowId: r.rows[0]!, result: { operation: "find_phone", status, credits: 10 } });
      expect(charge).toEqual({ charged: 0, replayed: false, referenceId: null });
      expect(await ledger(ws.id)).toEqual([]);
      expect(await balance(ws.id)).toBe(1_000);
    });

    it("write nothing for a free value", async () => {
      const ws = await workspace();
      const r = await run(ws.id, ws.owner, { operation: "verify_email" });
      expect(await chargeWorkbookCell(db, { workspaceId: ws.id, runId: r.runId, rowId: r.rows[0]!, result: found("verify_email", 0) })).toMatchObject({ charged: 0 });
      expect(await ledger(ws.id)).toEqual([]);
    });

    it("refuse a run, row or column that is not that cell's, charging nothing", async () => {
      const ws = await workspace();
      const other = await workspace();
      const r = await run(ws.id, ws.owner);
      const sibling = await run(ws.id, ws.owner);
      const charge = (input: Partial<Parameters<typeof chargeWorkbookCell>[1]>) => chargeWorkbookCell(db, { workspaceId: ws.id, runId: r.runId, rowId: r.rows[0]!, result: found(), ...input });
      await expect(charge({ workspaceId: other.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(charge({ runId: randomUUID() })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(charge({ rowId: sibling.rows[0]! })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(charge({ result: found("find_email", 1) })).rejects.toMatchObject({ code: "CHARGE_MISMATCH" });
      await db.delete(workbookRows).where(eq(workbookRows.id, r.rows[0]!));
      await expect(charge({})).rejects.toMatchObject({ code: "NOT_FOUND" });
      await db.update(workbooks).set({ deletedAt: new Date() }).where(eq(workbooks.id, r.workbookId));
      await expect(charge({ rowId: r.rows[1]! })).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await ledger(ws.id)).toEqual([]);
      expect(await ledger(other.id)).toEqual([]);
    });

    it("refuse when the wallet can't pay, also when the public API holds what is left", async () => {
      const ws = await workspace(15);
      const r = await run(ws.id, ws.owner);
      const [key] = await db
        .insert(schema.apiKeys)
        .values({ workspaceId: ws.id, name: "k", type: "live", prefix: randomUUID().replace(/-/g, "").slice(0, 12), keyHmac: randomUUID(), expiresAt: new Date(Date.now() + 86_400_000), createdBy: ws.owner })
        .returning();
      await reserveApiCredits(db, { workspaceId: ws.id, apiKeyId: key!.id, requestId: randomUUID(), max: 10 });
      await expect(chargeWorkbookCell(db, { workspaceId: ws.id, runId: r.runId, rowId: r.rows[0]!, result: found() })).rejects.toMatchObject({ code: "INSUFFICIENT_CREDITS", statusCode: 402 });
      await expect(holds().reserve({ workspaceId: ws.id, runId: r.runId, chunk: 0, amount: 6 })).rejects.toMatchObject({ code: "INSUFFICIENT_CREDITS" });
      expect(await balance(ws.id)).toBe(15);
    });

    it("refuse a workspace whose subscription is restricted", async () => {
      const ws = await workspace();
      const r = await run(ws.id, ws.owner);
      await db.insert(schema.entitlements).values({ workspaceId: ws.id, key: "subscription", value: { status: "restricted" }, source: "test" });
      await expect(chargeWorkbookCell(db, { workspaceId: ws.id, runId: r.runId, rowId: r.rows[0]!, result: found() })).rejects.toThrow();
      await expect(holds().reserve({ workspaceId: ws.id, runId: r.runId, chunk: 0, amount: 10 })).rejects.toThrow();
      expect(await ledger(ws.id)).toEqual([]);
    });
  });

  describe("monthly limits (WB2-033)", () => {
    const reached = (scope: "workspace" | "member", extra: Record<string, unknown> = {}) => ({ code: "CREDIT_LIMIT_REACHED", statusCode: 409, details: expect.objectContaining({ scope, ...extra }) });

    it("refuses the chunk that would pass the workspace limit, and says why", async () => {
      const ws = await workspace();
      const r = await run(ws.id, ws.owner);
      const h = holds();
      await setWorkbookCreditLimit(db, actorOf(ws.id, ws.owner), null, 25);
      const first = await h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 0, amount: 20 });
      await expect(h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 1, amount: 6 })).rejects.toMatchObject(reached("workspace", { limit: 25, spent: 0, held: 20, requested: 6, remaining: 5 }));
      await h.commit(first.holdId!, { rowId: r.rows[0]!, result: found() });
      await h.release(first.holdId!);
      const refusal = h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 1, amount: 16 });
      await expect(refusal).rejects.toThrow(/workspace's monthly workbook limit of 25 Data Credits.*10 used/);
      await expect(h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 1, amount: 15 })).resolves.toMatchObject({ amount: 15 });
      expect(await balance(ws.id)).toBe(990);
    });

    it("limits one member without limiting another", async () => {
      const ws = await workspace();
      const colleague = await person(ws.id);
      const mine = await run(ws.id, ws.owner);
      const theirs = await run(ws.id, colleague);
      await setWorkbookCreditLimit(db, actorOf(ws.id, ws.owner), colleague, 10);
      const h = holds();
      await expect(h.reserve({ workspaceId: ws.id, runId: theirs.runId, chunk: 0, amount: 11 })).rejects.toMatchObject(reached("member", { limit: 10 }));
      await expect(h.reserve({ workspaceId: ws.id, runId: mine.runId, chunk: 0, amount: 100 })).resolves.toMatchObject({ amount: 100 });
      await chargeWorkbookCell(db, { workspaceId: ws.id, runId: theirs.runId, rowId: theirs.rows[0]!, result: found() });
      await expect(chargeWorkbookCell(db, { workspaceId: ws.id, runId: theirs.runId, rowId: theirs.rows[1]!, result: found() })).rejects.toMatchObject(reached("member", { spent: 10 }));
    });

    it("lets no number of concurrent chunks or charges past a limit", async () => {
      const ws = await workspace();
      const r = await run(ws.id, ws.owner, { rows: 12 });
      await setWorkbookCreditLimit(db, actorOf(ws.id, ws.owner), null, 35);
      const h = holds();
      const reserved = await Promise.allSettled(Array.from({ length: 10 }, (_, chunk) => h.reserve({ workspaceId: ws.id, runId: r.runId, chunk, amount: 10 })));
      expect(reserved.filter((x) => x.status === "fulfilled")).toHaveLength(3);
      // Charges made without any reservation, as separate workers might: the database check alone holds the line.
      const charged = await Promise.allSettled(r.rows.map((rowId) => chargeWorkbookCell(db, { workspaceId: ws.id, runId: r.runId, rowId, result: found() })));
      expect(charged.filter((x) => x.status === "fulfilled")).toHaveLength(3);
      expect(await balance(ws.id)).toBe(970);
    });

    it("applies a changed or removed limit to the next chunk", async () => {
      const ws = await workspace();
      const r = await run(ws.id, ws.owner);
      const h = holds();
      const admin = actorOf(ws.id, ws.owner);
      await setWorkbookCreditLimit(db, admin, null, 10);
      const held = await h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 0, amount: 10 });
      await setWorkbookCreditLimit(db, admin, null, 5);
      // Lowered below what the chunk holds: it is not charged past the new limit.
      await expect(h.commit(held.holdId!, { rowId: r.rows[0]!, result: found() })).rejects.toMatchObject(reached("workspace", { limit: 5 }));
      await h.release(held.holdId!);
      await expect(h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 1, amount: 6 })).rejects.toMatchObject(reached("workspace"));
      await setWorkbookCreditLimit(db, admin, null, 50);
      await expect(h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 1, amount: 50 })).resolves.toBeTruthy();
      await setWorkbookCreditLimit(db, admin, null, null);
      await expect(h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 2, amount: 500 })).resolves.toBeTruthy();
    });

    it("counts this month's workbook charges only, less their refunds", async () => {
      const ws = await workspace();
      const r = await run(ws.id, ws.owner);
      const post = (action: string, amount: number, extra: Record<string, unknown> = {}) => postCreditTransaction(db, { workspaceId: ws.id, amount, kind: "consume", action, ...extra });
      await post("search", -100);
      await post("api.contacts.phone_find", -100);
      await chargeWorkbookCell(db, { workspaceId: ws.id, runId: r.runId, rowId: r.rows[0]!, result: found() });
      await chargeWorkbookCell(db, { workspaceId: ws.id, runId: r.runId, rowId: r.rows[1]!, result: found() });
      const entries = await ledger(ws.id);
      await postCreditTransaction(db, { workspaceId: ws.id, amount: 4, kind: "refund", action: "refund", compensatesId: entries.at(-1)!.id });
      const month = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
      expect(await workbookSpend(db, ws.id, month)).toBe(16);
      expect(await workbookSpend(db, ws.id, month, ws.owner)).toBe(16);
      expect(await workbookSpend(db, ws.id, month, await person(ws.id))).toBe(0);
      // From next month nothing of it counts.
      expect(await workbookSpend(db, ws.id, new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1)))).toBe(0);
    });

    it("keeps limits per workspace, audits changes, and takes only members", async () => {
      const ws = await workspace();
      const other = await workspace();
      const admin = actorOf(ws.id, ws.owner);
      await setWorkbookCreditLimit(db, admin, null, 100);
      await setWorkbookCreditLimit(db, admin, null, 100); // nothing changes, nothing is recorded
      await setWorkbookCreditLimit(db, admin, ws.owner, 40);
      await expect(setWorkbookCreditLimit(db, admin, other.owner, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await readWorkbookCreditLimits(db, ws.id)).toMatchObject({ workspace: { monthlyLimit: 100, spent: 0 }, members: [{ userId: ws.owner, monthlyLimit: 40, spent: 0 }] });
      expect(await readWorkbookCreditLimits(db, other.id)).toMatchObject({ workspace: { monthlyLimit: null }, members: [] });
      const audits = await db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.workspaceId, ws.id), eq(schema.auditLogs.action, "workbook.credit_limit.set")));
      expect(audits.map((a) => [a.actorId, a.afterState])).toEqual(
        expect.arrayContaining([[ws.owner, { scope: "workspace", monthlyLimit: 100 }], [ws.owner, { scope: "member", monthlyLimit: 40 }]])
      );
      expect(audits).toHaveLength(2);
      await db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, ws.id), eq(workspaceMembers.userId, ws.owner)));
      expect((await readWorkbookCreditLimits(db, ws.id)).members).toEqual([]);
    });
  });

  describe("holds (WB2-030 stub)", () => {
    it("takes many commits against one chunk's hold and releases the rest", async () => {
      const ws = await workspace(100);
      const r = await run(ws.id, ws.owner);
      const h = holds();
      const hold = await h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 0, amount: 50 });
      expect(hold).toMatchObject({ source: "workbook", workbookId: r.workbookId, runId: r.runId, columnId: r.columnId, existing: false });
      expect(await h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 0, amount: 50 })).toMatchObject({ holdId: hold.holdId, existing: true });
      for (const rowId of r.rows.slice(0, 3)) await h.commit(hold.holdId!, { rowId, result: found() });
      await h.commit(hold.holdId!, { rowId: r.rows[3]!, result: { operation: "find_phone", status: "not_found", credits: 0 } });
      expect(await h.commit(hold.holdId!, { rowId: r.rows[0]!, result: found() })).toMatchObject({ charged: 0, replayed: true });
      expect(await h.release(hold.holdId!)).toEqual({ released: 20 });
      expect(await h.release(hold.holdId!)).toEqual({ released: 0 });
      await expect(h.commit(hold.holdId!, { rowId: r.rows[4]!, result: found() })).rejects.toMatchObject({ code: "HOLD_RELEASED" });
      expect(await balance(ws.id)).toBe(70);
      expect(await ledger(ws.id)).toHaveLength(3);
    });

    it("never commits more than it holds, and recognises a cell charged before a restart", async () => {
      const ws = await workspace(100);
      const r = await run(ws.id, ws.owner);
      const before = holds();
      const first = await before.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 0, amount: 10 });
      const both = await Promise.allSettled([r.rows[0]!, r.rows[1]!].map((rowId) => before.commit(first.holdId!, { rowId, result: found() })));
      expect(both.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
      const [entry] = await ledger(ws.id);
      const charged = Number(entry!.referenceId!.split(":")[5]);
      // The worker dies; the new one reserves for what is left and reports the charged row again.
      const after = holds();
      const resumed = await after.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 0, amount: 0 });
      expect(resumed.holdId).toBeNull();
      const again = await after.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 1, amount: 5 });
      expect(await after.commit(again.holdId!, { rowId: charged, result: found() })).toMatchObject({ charged: 0, replayed: true });
      expect(await balance(ws.id)).toBe(90);
    });

    it("counts what other chunks hold against the wallet", async () => {
      const ws = await workspace(25);
      const r = await run(ws.id, ws.owner);
      const h = holds();
      await h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 0, amount: 20 });
      await expect(h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 1, amount: 6 })).rejects.toMatchObject({ code: "INSUFFICIENT_CREDITS", details: { available: 5, required: 6 } });
    });

    it("keeps an expired hold while its run is in progress, and releases it once the run stops", async () => {
      const ws = await workspace();
      const r = await run(ws.id, ws.owner);
      let now = new Date();
      const h = holds(() => now);
      const hold = await h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 0, amount: 30 });
      now = new Date(now.getTime() + STUB_HOLD_TTL_MS * 10);
      for (const status of ["running", "queued"]) {
        await db.update(workbookRuns).set({ status }).where(eq(workbookRuns.id, r.runId));
        expect(await h.releaseExpired(), status).toEqual([]);
      }
      await db.update(workbookRuns).set({ status: "paused" }).where(eq(workbookRuns.id, r.runId));
      expect(await h.releaseExpired()).toEqual([{ holdId: hold.holdId, runId: r.runId, released: 30 }]);
    });

    it("holds nothing for a free operation, and nothing for another workspace's run", async () => {
      const ws = await workspace(0);
      const other = await workspace();
      const r = await run(ws.id, ws.owner);
      expect(await holds().reserve({ workspaceId: ws.id, runId: r.runId, chunk: 0, amount: 0 })).toMatchObject({ holdId: null });
      await expect(holds().reserve({ workspaceId: other.id, runId: r.runId, chunk: 0, amount: 1 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
  });

  describe("a chunk from end to end", () => {
    it("prices, reserves, runs the waterfall and charges found cells only, at the own-key price for own keys", async () => {
      const ws = await workspace(100);
      const r = await run(ws.id, ws.owner, { rows: 5 });
      const pricing = new ApiPricingService(db, { INTERNAL_WORKSPACE_ID: ws.id, searchCreditCost: 1 });
      const price = await workbookCellPrice(pricing, ws.id, "find_phone");
      const source: CredentialSource[] = ["workspace", "platform"];
      const h = holds();
      const hold = await h.reserve({ workspaceId: ws.id, runId: r.runId, chunk: 0, amount: r.rows.length * maxCreditsForCell(price, source) });
      expect(hold.amount).toBe(50);

      // Row 0: own key. Row 1: managed. Row 2: miss. Row 3: error. Row 4: no inputs.
      const mine = { name: "mine", credentialSource: "workspace" as const, fetchPhone: async (name: string) => (name === "p0" ? { mobile: "+1" } : null) };
      const managed = {
        name: "managed",
        fetchPhone: async (name: string) => {
          if (name === "p3") throw new Error("down");
          return name === "p1" ? { mobile: "+2" } : null;
        },
      };
      const results: ColumnResult[] = [];
      for (const [i, rowId] of r.rows.entries()) {
        const result = await runColumnWaterfall({
          operation: "find_phone",
          inputs: i === 4 ? {} : { fullName: `p${i}`, companyDomain: "acme.com" },
          providers: i === 3 ? [managed] : [mine, managed],
          creditsFor: creditsFor(price),
        });
        results.push(result);
        await h.commit(hold.holdId!, { rowId, result });
      }
      expect(results.map((x) => [x.status, x.credits])).toEqual([["found", 8], ["found", 10], ["not_found", 0], ["error", 0], ["needs_input", 0]]);
      expect((await ledger(ws.id)).map((e) => [e.amount, e.action])).toEqual([[-8, "workbook.find_phone"], [-10, "workbook.find_phone"]]);
      expect(await h.release(hold.holdId!)).toEqual({ released: 32 });
      expect(await balance(ws.id)).toBe(82);
    });
  });
});
