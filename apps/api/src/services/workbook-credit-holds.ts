import type { Db } from "@skout/db";
import type { ColumnResult } from "@skout/pal";
import type { CellCharge } from "./workbook-billing.service.js";
import { createSharedWorkbookCreditHolds } from "./workbook-shared-holds.js";

/**
 * Reserving credits for a run (WB2-030; Workbooks PRD RUN-7): what the run engine needs from the credit reservation
 * system, and whether it may use it.
 *
 * Holds are rows of the shared `credit_holds` table beside the public API's (`workbook-shared-holds.ts`): there is no
 * other implementation and nothing is kept in a process's memory. Outside production runs always use them. In
 * production they are used only where `WORKBOOK_CREDIT_HOLDS=shared`, which waits for the billing owner's approval;
 * without it runs cannot start there.
 */
export interface WorkbookCreditHolds {
  /**
   * Holds `amount`, the most one chunk of a run's rows can cost, after checking that the run is being worked, that the
   * run's reservations stay within the maximum it was confirmed for, the workspace's and the member's monthly limits,
   * and that the wallet covers it. Asking again for a chunk that still has its hold returns that hold. Refuses with
   * CREDIT_LIMIT_REACHED or INSUFFICIENT_CREDITS (the run pauses), RUN_NOT_ACTIVE (it stops) or
   * RESERVATION_OVER_MAXIMUM, holding nothing.
   */
  reserve(input: ReserveInput): Promise<WorkbookHold>;
  /**
   * Charges one found cell against the hold. Called once for each; a repeat charges nothing. With `tx`, the charge is
   * part of the caller's transaction, so a cell is never charged without being stored, or stored without being charged.
   */
  commit(holdId: string, input: { rowId: number; result: Pick<ColumnResult, "operation" | "status" | "credits"> }, tx?: Db): Promise<CellCharge>;
  /** Releases what is left of a hold: the chunk is done, or the run was paused or cancelled. Safe to repeat. */
  release(holdId: string): Promise<{ released: number }>;
  /**
   * Releases everything a run still holds. Only for a run that can deliver nothing more with those holds: it was
   * cancelled, or it was paused while no worker held it. Each release is audited, naming who stopped the run.
   */
  releaseRun(runId: string, by: StoppedBy): Promise<Array<{ holdId: string; released: number }>>;
  /**
   * Releases what earlier blocks of a run still hold. For the worker that has just taken the run's lease: whoever took
   * those blocks has died or lost the run, and can deliver nothing more. Each release is audited.
   */
  releaseEarlier(runId: string, chunk: number): Promise<Array<{ holdId: string; released: number }>>;
  /** Releases holds past their expiry, except those of a run a worker still holds the lease of. Each release is audited. */
  releaseExpired(): Promise<Array<{ holdId: string; runId: string; released: number }>>;
  /** Keeps a hold alive while its block of rows is still being worked, whether or not anything is found. */
  extend(holdId: string): Promise<void>;
  /** Holds not yet settled, whichever process made them, for the nightly reconciliation (WB2-111). */
  openHolds(): Promise<OpenHold[]>;
}

/** The cancel or pause that freed a run's holds. */
export interface StoppedBy {
  cause: "cancelled" | "paused";
  /** Null for a caller that is not a user. */
  userId: string | null;
  requestId?: string;
}

export interface OpenHold {
  holdId: string;
  workspaceId: string;
  runId: string;
  remaining: number;
}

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

/** What `WORKBOOK_CREDIT_HOLDS` may say. */
export type HoldsSetting = "shared" | undefined;

/** Whether runs may reserve and spend here: everywhere but production, and there only once switched on. */
const mayHold = (nodeEnv: string, setting?: HoldsSetting) => nodeEnv !== "production" || setting === "shared";

/** The reservations runs use, or null where they may not: runs can't start there. */
export function workbookCreditHolds(db: Db, nodeEnv: string, setting?: HoldsSetting): WorkbookCreditHolds | null {
  return mayHold(nodeEnv, setting) ? createSharedWorkbookCreditHolds(db) : null;
}

/**
 * The open holds, or null where runs may not hold credits: reconciliation then records that it checked none, so such a
 * night never counts towards the seven clean days.
 */
export async function openWorkbookHolds(db: Db, nodeEnv: string, setting?: HoldsSetting): Promise<OpenHold[] | null> {
  return mayHold(nodeEnv, setting) ? createSharedWorkbookCreditHolds(db).openHolds() : null;
}
