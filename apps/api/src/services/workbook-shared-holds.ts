import { randomUUID } from "node:crypto";
import { and, eq, gt, like, lt, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { activeHoldTotal, lockWallet } from "./api-credits.service.js";
import { writeCopsAudit } from "./cops-platform.service.js";
import { assertSubscriptionAllowsUse } from "./cops-subscription-access.js";
import { chargeWorkbookCell, findCellCharge } from "./workbook-billing.service.js";
import type { StoppedBy, WorkbookCreditHolds, WorkbookHold } from "./workbook-credit-holds.js";
import { assertWithinWorkbookLimits } from "./workbook-credit-limits.service.js";
import { WorkbookV2Error } from "./workbook-v2.service.js";

/**
 * Workbook credit holds in the shared reservation table (WB2-030; Workbooks PRD RUN-7), as asked for in
 * `docs/api/workbooks-v2-billing-holds-request.md`. A hold is a row of `credit_holds` with source `workbook`: no API
 * key, one for each block of a run's rows, charged a found value at a time through the shared ledger. Its remaining
 * credits (amount - charged) count against the wallet for every process, the public API included.
 *
 * Which environments may use it is decided in `workbook-credit-holds.ts`.
 *
 * A hold freed by anyone but the worker of its block is audited in the same transaction: the row itself says when it
 * was settled, not by whom or why.
 *
 * Lock order, as everywhere: the run row (where one is locked), then the wallet row, then the hold row.
 */
const { creditHolds, workbooks, workbookRuns } = schema;

export const WORKBOOK_HOLD_TTL_MS = 15 * 60_000;

const remaining = sql<number>`coalesce(sum(${creditHolds.amount} - ${creditHolds.charged}), 0)::int`;

/** What workbook holds still reserve, for the workspace and for one member, leaving one hold out. */
async function outstanding(db: Db, workspaceId: string, userId: string | null, now: Date, except?: string) {
  const live = [eq(creditHolds.workspaceId, workspaceId), eq(creditHolds.source, "workbook"), eq(creditHolds.status, "held"), gt(creditHolds.expiresAt, now), ...(except ? [sql`${creditHolds.id} <> ${except}`] : [])];
  const [workspace] = await db.select({ total: remaining }).from(creditHolds).where(and(...live));
  const [member] = userId ? await db.select({ total: remaining }).from(creditHolds).where(and(...live, eq(creditHolds.userId, userId))) : [{ total: 0 }];
  return { workspace: workspace?.total ?? 0, member: member?.total ?? 0 };
}

async function lockHold(tx: Db, holdId: string) {
  const [peek] = await tx.select({ workspaceId: creditHolds.workspaceId }).from(creditHolds).where(and(eq(creditHolds.id, holdId), eq(creditHolds.source, "workbook"))).limit(1);
  if (!peek) throw new WorkbookV2Error("NOT_FOUND", 404, "Credit hold not found");
  await lockWallet(tx, peek.workspaceId);
  const [hold] = await tx.select().from(creditHolds).where(eq(creditHolds.id, holdId)).for("update").limit(1);
  return hold!;
}

interface FreedHold {
  id: string;
  workspaceId: string;
  runId: string;
  chunk: number;
  amount: number;
  charged: number;
}

async function auditRelease(tx: Db, hold: FreedHold, by: StoppedBy | { cause: "taken_over" | "expired" }, at: Date) {
  const stopped = "userId" in by ? by : null;
  await writeCopsAudit(tx, {
    tenantId: hold.workspaceId,
    actor: !stopped ? { type: "system", id: null } : stopped.userId ? { type: "user", id: stopped.userId } : { type: "integration", id: null },
    entityType: "credit_hold",
    entityId: hold.id,
    action: "workbook.credit_hold.released",
    after: { runId: hold.runId, chunk: hold.chunk, cause: by.cause, reserved: hold.amount, charged: hold.charged, released: hold.amount - hold.charged },
    correlationId: stopped?.requestId || randomUUID(),
    sourceChannel: stopped ? "api" : "worker",
    occurredAt: at,
  });
}

export function createSharedWorkbookCreditHolds(db: Db, options: { now?: () => Date } = {}): WorkbookCreditHolds {
  const now = options.now ?? (() => new Date());
  const until = () => new Date(now().getTime() + WORKBOOK_HOLD_TTL_MS);

  async function settle(holdId: string, by?: StoppedBy | { cause: "taken_over" }) {
    return db.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Db;
      const hold = await lockHold(tx, holdId);
      if (hold.status !== "held") return null;
      const at = now();
      await tx.update(creditHolds).set({ status: hold.charged > 0 ? "committed" : "released", settledAt: at }).where(eq(creditHolds.id, hold.id));
      if (by) await auditRelease(tx, { ...hold, runId: hold.runId!, chunk: hold.chunk! }, by, at);
      return { released: hold.amount - hold.charged };
    });
  }

  /** Every unsettled hold of a run, or only those of blocks before `before`. */
  async function releaseOfRun(runId: string, by: StoppedBy | { cause: "taken_over" }, before?: number) {
    const left = await db
      .select({ holdId: creditHolds.id })
      .from(creditHolds)
      .where(and(eq(creditHolds.source, "workbook"), eq(creditHolds.runId, runId), eq(creditHolds.status, "held"), ...(before === undefined ? [] : [lt(creditHolds.chunk, before)])));
    const released: Array<{ holdId: string; released: number }> = [];
    for (const { holdId } of left) {
      const freed = await settle(holdId, by);
      if (freed) released.push({ holdId, ...freed });
    }
    return released;
  }

  return {
    async reserve(input) {
      if (!Number.isInteger(input.amount) || input.amount < 0) throw new Error("A reservation is a whole number of credits");
      return db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const [mine] = await tx
          .select({ workbookId: workbooks.id })
          .from(workbookRuns)
          .innerJoin(workbooks, eq(workbooks.id, workbookRuns.workbookId))
          .where(and(eq(workbooks.workspaceId, input.workspaceId), eq(workbookRuns.id, input.runId)))
          .limit(1);
        if (!mine) throw new WorkbookV2Error("NOT_FOUND", 404, "Run not found");
        // Held for share: a cancel waits for this reservation and then releases it, or is seen here.
        const [row] = await tx
          .select({ columnId: workbookRuns.columnId, startedBy: workbookRuns.startedBy, status: workbookRuns.status, maxCredits: workbookRuns.maxCredits })
          .from(workbookRuns)
          .where(eq(workbookRuns.id, input.runId))
          .for("share")
          .limit(1);
        if (!row) throw new WorkbookV2Error("NOT_FOUND", 404, "Run not found");
        if (row.status !== "running") throw new WorkbookV2Error("RUN_NOT_ACTIVE", 409, "This run is no longer being worked on.", { status: row.status });
        const run = { ...row, workbookId: mine.workbookId };
        const base = { source: "workbook" as const, workspaceId: input.workspaceId, workbookId: run.workbookId, runId: input.runId, columnId: run.columnId, chunk: input.chunk, amount: input.amount };

        const balance = await lockWallet(tx, input.workspaceId);
        const name = `workbook:${input.runId}:chunk:${input.chunk}`;
        const earlier = await tx
          .select()
          .from(creditHolds)
          .where(and(eq(creditHolds.workspaceId, input.workspaceId), like(creditHolds.requestId, `${name}%`)));
        const open = earlier.find((h) => h.status === "held" && (h.requestId === name || h.requestId.startsWith(`${name}:`)));
        if (open) return { ...base, amount: open.amount, holdId: open.id, existing: true } satisfies WorkbookHold;
        if (input.amount === 0) return { ...base, holdId: null, existing: false } satisfies WorkbookHold;

        // Whatever the caller works out: what a run has charged and still holds never passes the maximum it was confirmed for.
        const [taken] = await tx
          .select({ total: sql<number>`coalesce(sum(case when ${creditHolds.status} = 'held' then ${creditHolds.amount} else ${creditHolds.charged} end), 0)::int` })
          .from(creditHolds)
          .where(and(eq(creditHolds.source, "workbook"), eq(creditHolds.runId, input.runId)));
        const room = run.maxCredits - (taken?.total ?? 0);
        if (input.amount > room) {
          throw new WorkbookV2Error("RESERVATION_OVER_MAXIMUM", 409, "This reservation would pass the most this run was confirmed to cost.", { maximum: run.maxCredits, room: Math.max(0, room), required: input.amount });
        }

        await assertSubscriptionAllowsUse(tx, input.workspaceId);
        const held = await outstanding(tx, input.workspaceId, run.startedBy, now());
        await assertWithinWorkbookLimits(tx, { workspaceId: input.workspaceId, userId: run.startedBy, amount: input.amount, held }, now());
        const available = balance - (await activeHoldTotal(tx, input.workspaceId, now()));
        if (available < input.amount) {
          throw new WorkbookV2Error("INSUFFICIENT_CREDITS", 402, "Not enough Data Credits for the next rows of this run.", { available: Math.max(0, available), required: input.amount });
        }
        const settled = earlier.filter((h) => h.requestId === name || h.requestId.startsWith(`${name}:`)).length;
        const [hold] = await tx
          .insert(creditHolds)
          .values({
            workspaceId: input.workspaceId,
            source: "workbook",
            requestId: settled ? `${name}:${settled}` : name,
            runId: input.runId,
            chunk: input.chunk,
            userId: run.startedBy,
            amount: input.amount,
            status: "held",
            expiresAt: until(),
            createdAt: now(),
          })
          .returning({ id: creditHolds.id });
        return { ...base, holdId: hold!.id, existing: false } satisfies WorkbookHold;
      });
    },

    async commit(holdId, { rowId, result }, within) {
      return (within ?? db).transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const hold = await lockHold(tx, holdId);
        if (hold.status !== "held") throw new WorkbookV2Error("HOLD_RELEASED", 409, "This credit hold was already released");
        const owed = result.status === "found" ? result.credits : 0;
        if (owed > hold.amount - hold.charged) {
          // Unless this very cell was charged already, the block never reserved this much.
          const referenceId = await findCellCharge(tx, hold.workspaceId, hold.runId!, rowId);
          if (referenceId) return { charged: 0, replayed: true, referenceId };
          throw new WorkbookV2Error("CHARGE_OVER_HOLD", 409, `The charge of ${owed} is more than the ${hold.amount - hold.charged} credits still held.`);
        }
        const others = await outstanding(tx, hold.workspaceId, hold.userId, now(), hold.id);
        const charge = await chargeWorkbookCell(tx, { workspaceId: hold.workspaceId, runId: hold.runId!, rowId, result, held: others, settlesHoldId: hold.id });
        await tx.update(creditHolds).set({ charged: hold.charged + charge.charged, expiresAt: until() }).where(eq(creditHolds.id, hold.id));
        return charge;
      });
    },

    release: async (holdId) => (await settle(holdId)) ?? { released: 0 },

    releaseRun: (runId, by) => releaseOfRun(runId, by),
    releaseEarlier: (runId, chunk) => releaseOfRun(runId, { cause: "taken_over" }, chunk),

    /** A block that is still being worked keeps its hold, however long it takes and whether or not anything is found. */
    async extend(holdId) {
      await db.update(creditHolds).set({ expiresAt: until() }).where(and(eq(creditHolds.id, holdId), eq(creditHolds.source, "workbook"), eq(creditHolds.status, "held")));
    },

    /** Frees holds past their expiry, except those of a run a worker still holds the lease of. */
    async releaseExpired() {
      const at = now();
      return db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const rows = (await tx.execute(sql`
          update ${creditHolds} h
          set status = case when h.charged > 0 then 'committed' else 'released' end, settled_at = ${at.toISOString()}::timestamptz
          where h.id in (
            select c.id from ${creditHolds} c
            where c.source = 'workbook' and c.status = 'held' and c.expires_at <= ${at.toISOString()}::timestamptz
              and not exists (
                select 1 from ${workbookRuns} r
                where r.id = c.run_id and r.status = 'running' and r.lease_expires_at > ${at.toISOString()}::timestamptz
              )
            limit 500
            for update skip locked
          ) and h.status = 'held'
          returning h.id, h.workspace_id, h.run_id, h.chunk, h.amount, h.charged
        `)) as unknown as Array<{ id: string; workspace_id: string; run_id: string; chunk: number; amount: number; charged: number }>;
        const freed: Array<{ holdId: string; runId: string; released: number }> = [];
        for (const r of rows) {
          const hold = { id: r.id, workspaceId: r.workspace_id, runId: r.run_id, chunk: Number(r.chunk), amount: Number(r.amount), charged: Number(r.charged) };
          await auditRelease(tx, hold, { cause: "expired" }, at);
          freed.push({ holdId: hold.id, runId: hold.runId, released: hold.amount - hold.charged });
        }
        return freed;
      });
    },

    /** Every unsettled workbook hold, whichever process made it, for the nightly reconciliation (WB2-111). */
    async openHolds() {
      const rows = await db
        .select({ holdId: creditHolds.id, workspaceId: creditHolds.workspaceId, runId: creditHolds.runId, remaining: sql<number>`${creditHolds.amount} - ${creditHolds.charged}` })
        .from(creditHolds)
        .where(and(eq(creditHolds.source, "workbook"), eq(creditHolds.status, "held"), sql`${creditHolds.amount} > ${creditHolds.charged}`));
      return rows.map((r) => ({ ...r, runId: r.runId!, remaining: Number(r.remaining) }));
    },
  };
}
