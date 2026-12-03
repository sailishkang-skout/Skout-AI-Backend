import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import type { ColumnResult } from "@skout/pal";
import { activeHoldTotal } from "./api-credits.service.js";
import { assertSubscriptionAllowsUse } from "./cops-subscription-access.js";
import { chargeWorkbookCell, findCellCharge, type CellCharge } from "./workbook-billing.service.js";
import { createSharedWorkbookCreditHolds } from "./workbook-shared-holds.js";
import { assertWithinWorkbookLimits } from "./workbook-credit-limits.service.js";
import { WorkbookV2Error } from "./workbook-v2.service.js";

/**
 * Reserving credits for a run (WB2-030; Workbooks PRD RUN-7): what the run engine needs from a credit reservation
 * system, and which one it gets.
 *
 * Two answer it. `workbook-shared-holds.ts` keeps holds in the shared reservation table beside the public API's; it is
 * used only where `WORKBOOK_CREDIT_HOLDS=shared`, which waits for the billing owner's approval. Without that setting,
 * non-production environments use the in-memory stand-in below, and production has none, so runs cannot start there.
 */
export interface WorkbookCreditHolds {
  /**
   * Holds `amount`, the most one chunk of a run's rows can cost, after checking the workspace's and the member's
   * monthly limits and that the wallet covers it. Asking again for a chunk that still has its hold returns that hold.
   * Refuses with CREDIT_LIMIT_REACHED or INSUFFICIENT_CREDITS, holding nothing: the run pauses.
   */
  reserve(input: ReserveInput): Promise<WorkbookHold>;
  /**
   * Charges one found cell against the hold. Called once for each; a repeat charges nothing. With `tx`, the charge is
   * part of the caller's transaction, so a cell is never charged without being stored, or stored without being charged.
   */
  commit(holdId: string, input: { rowId: number; result: Pick<ColumnResult, "operation" | "status" | "credits"> }, tx?: Db): Promise<CellCharge>;
  /** Releases what is left of a hold: the chunk is done, or the run was paused or cancelled. Safe to repeat. */
  release(holdId: string): Promise<{ released: number }>;
  /** Releases holds past their expiry, except those of runs still in progress. */
  releaseExpired(): Promise<Array<{ holdId: string; runId: string; released: number }>>;
  /** Keeps a hold alive while its block of rows is still being worked, whether or not anything is found. */
  extend?(holdId: string): Promise<void>;
  /**
   * Releases what earlier blocks of a run still hold. For the worker that has just taken the run's lease: whoever took
   * those blocks has died or lost the run, and can deliver nothing more. Only needed where holds outlive the process.
   */
  releaseEarlier?(runId: string, chunk: number): Promise<Array<{ holdId: string; released: number }>>;
  /** Holds not yet settled, for the nightly reconciliation (WB2-111). A system that can't list them leaves this out. */
  openHolds?(): OpenHold[] | Promise<OpenHold[]>;
}

export interface OpenHold {
  holdId: string;
  workspaceId: string;
  runId: string;
  remaining: number;
}

/** The stand-in lists its holds at once. */
export type StubWorkbookCreditHolds = Omit<WorkbookCreditHolds, "openHolds"> & { openHolds(): OpenHold[] };

export interface ReserveInput {
  workspaceId: string;
  /** The run says which workbook and column; the member who started it is the one whose limit applies. */
  runId: string;
  /** Which chunk of the run. */
  chunk: number;
  amount: number;
}

export interface WorkbookHold {
  /** Null when nothing needed holding (a free operation). */
  holdId: string | null;
  source: "workbook";
  workspaceId: string;
  workbookId: string;
  runId: string;
  columnId: string;
  chunk: number;
  amount: number;
  /** True when the chunk already had this hold. */
  existing: boolean;
}

export const STUB_HOLD_TTL_MS = 15 * 60_000;
/** A run in one of these states still owns its holds, however old. The run engine (WB2-050) sets them. */
export const RUN_IN_PROGRESS = ["queued", "running"] as const;

interface Held extends WorkbookHold {
  holdId: string;
  userId: string | null;
  remaining: number;
  settled: boolean;
  expiresAt: number;
}

/**
 * The stand-in. Its holds live in this object's memory: they are lost on restart, other processes and the public API
 * do not see them, and so it refuses to run in production. Charges are real ledger entries, and monthly limits are
 * enforced on them in the database.
 */
export function createStubWorkbookCreditHolds(db: Db, options: { nodeEnv: string; now?: () => Date }): StubWorkbookCreditHolds {
  if (options.nodeEnv === "production") {
    throw new Error("The workbook credit holds stub must not run in production: the shared reservation system has to support workbooks first (WB2-030).");
  }
  const now = options.now ?? (() => new Date());
  const holds = new Map<string, Held>();

  const outstanding = (workspaceId: string, userId: string | null, except?: string) => {
    let workspace = 0;
    let member = 0;
    for (const hold of holds.values()) {
      if (hold.settled || hold.workspaceId !== workspaceId || hold.holdId === except) continue;
      workspace += hold.remaining;
      if (userId && hold.userId === userId) member += hold.remaining;
    }
    return { workspace, member };
  };
  const view = ({ userId: _u, remaining: _r, settled: _s, expiresAt: _e, ...hold }: Held, existing: boolean): WorkbookHold => ({ ...hold, existing });
  const find = (holdId: string) => {
    const hold = holds.get(holdId);
    if (!hold) throw new WorkbookV2Error("NOT_FOUND", 404, "Credit hold not found");
    return hold;
  };

  const stub: StubWorkbookCreditHolds = {
    openHolds() {
      return [...holds.values()].filter((h) => !h.settled).map((h) => ({ holdId: h.holdId, workspaceId: h.workspaceId, runId: h.runId, remaining: h.remaining }));
    },

    async reserve(input) {
      if (!Number.isInteger(input.amount) || input.amount < 0) throw new Error("A reservation is a whole number of credits");
      return db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const [run] = await tx
          .select({ workbookId: schema.workbooks.id, columnId: schema.workbookRuns.columnId, startedBy: schema.workbookRuns.startedBy })
          .from(schema.workbookRuns)
          .innerJoin(schema.workbooks, eq(schema.workbooks.id, schema.workbookRuns.workbookId))
          .where(and(eq(schema.workbooks.workspaceId, input.workspaceId), eq(schema.workbookRuns.id, input.runId)))
          .limit(1);
        if (!run) throw new WorkbookV2Error("NOT_FOUND", 404, "Run not found");
        const base = { source: "workbook" as const, workspaceId: input.workspaceId, workbookId: run.workbookId, runId: input.runId, columnId: run.columnId, chunk: input.chunk, amount: input.amount };

        // The wallet lock: reservations and charges of one workspace happen one at a time.
        await tx.insert(schema.creditBalances).values({ workspaceId: input.workspaceId, balance: 0 }).onConflictDoNothing();
        const [wallet] = await tx.select({ balance: schema.creditBalances.balance }).from(schema.creditBalances).where(eq(schema.creditBalances.workspaceId, input.workspaceId)).for("update");
        const prior = [...holds.values()].find((h) => !h.settled && h.runId === input.runId && h.chunk === input.chunk);
        if (prior) return view(prior, true);
        if (input.amount === 0) return { ...base, holdId: null, existing: false };

        await assertSubscriptionAllowsUse(tx, input.workspaceId);
        const held = outstanding(input.workspaceId, run.startedBy);
        await assertWithinWorkbookLimits(tx, { workspaceId: input.workspaceId, userId: run.startedBy, amount: input.amount, held }, now());
        const available = (wallet?.balance ?? 0) - (await activeHoldTotal(tx, input.workspaceId, now())) - held.workspace;
        if (available < input.amount) {
          throw new WorkbookV2Error("INSUFFICIENT_CREDITS", 402, "Not enough Data Credits for the next rows of this run.", { available: Math.max(0, available), required: input.amount });
        }
        const hold: Held = { ...base, holdId: randomUUID(), existing: false, userId: run.startedBy, remaining: input.amount, settled: false, expiresAt: now().getTime() + STUB_HOLD_TTL_MS };
        // Recorded before the lock is let go, so the next reservation counts it.
        holds.set(hold.holdId, hold);
        return view(hold, false);
      });
    },

    async commit(holdId, { rowId, result }, tx) {
      const at = tx ?? db;
      const hold = find(holdId);
      if (hold.settled) throw new WorkbookV2Error("HOLD_RELEASED", 409, "This credit hold was already released");
      const owed = result.status === "found" ? result.credits : 0;
      if (owed > hold.remaining) {
        // Unless this very cell was charged already, the chunk never reserved this much.
        const referenceId = await findCellCharge(at, hold.workspaceId, hold.runId, rowId);
        if (referenceId) return { charged: 0, replayed: true, referenceId };
        throw new WorkbookV2Error("CHARGE_OVER_HOLD", 409, `The charge of ${owed} is more than the ${hold.remaining} credits still held.`);
      }
      // Taken from the hold first, so commits running side by side can't use the same credits.
      hold.remaining -= owed;
      try {
        const others = outstanding(hold.workspaceId, hold.userId, hold.holdId);
        const charge = await chargeWorkbookCell(at, { workspaceId: hold.workspaceId, runId: hold.runId, rowId, result, held: others });
        hold.remaining += owed - charge.charged;
        return charge;
      } catch (error) {
        hold.remaining += owed;
        throw error;
      }
    },

    async release(holdId) {
      const hold = find(holdId);
      if (hold.settled) return { released: 0 };
      const released = hold.remaining;
      hold.settled = true;
      hold.remaining = 0;
      return { released };
    },

    async releaseExpired() {
      const out: Array<{ holdId: string; runId: string; released: number }> = [];
      for (const hold of holds.values()) {
        if (hold.settled || hold.expiresAt > now().getTime()) continue;
        const [run] = await db.select({ status: schema.workbookRuns.status }).from(schema.workbookRuns).where(eq(schema.workbookRuns.id, hold.runId)).limit(1);
        if (run && (RUN_IN_PROGRESS as readonly string[]).includes(run.status)) continue;
        out.push({ holdId: hold.holdId, runId: hold.runId, released: hold.remaining });
        hold.settled = true;
        hold.remaining = 0;
      }
      return out;
    },
  };
  return stub;
}

const shared = new WeakMap<Db, WorkbookCreditHolds>();
/** The stand-ins `workbookCreditHolds` has made in this process. */
const inUse = new Set<WorkbookCreditHolds>();

/** What `WORKBOOK_CREDIT_HOLDS` may say. */
export type HoldsSetting = "shared" | undefined;

/**
 * The open holds, or null where nothing could list them. Shared holds are read from the database, whichever process
 * made them; the stand-in's exist only in the process that made them.
 */
export async function openWorkbookHolds(db: Db, nodeEnv: string, setting?: HoldsSetting): Promise<OpenHold[] | null> {
  if (setting === "shared") return createSharedWorkbookCreditHolds(db).openHolds!();
  if (nodeEnv === "production") return null;
  return (await Promise.all([...inUse].map(async (holds) => (await holds.openHolds?.()) ?? []))).flat();
}

/**
 * The reservations runs use, or null where there are none: in production unless the shared holds are switched on. Runs
 * can't start there.
 */
export function workbookCreditHolds(db: Db, nodeEnv: string, setting?: HoldsSetting): WorkbookCreditHolds | null {
  if (setting === "shared") return createSharedWorkbookCreditHolds(db);
  if (nodeEnv === "production") return null;
  let holds = shared.get(db);
  if (!holds) {
    shared.set(db, (holds = createStubWorkbookCreditHolds(db, { nodeEnv })));
    inUse.add(holds);
  }
  return holds;
}
