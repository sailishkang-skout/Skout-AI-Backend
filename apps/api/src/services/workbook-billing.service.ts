import { and, eq, isNull } from "drizzle-orm";
import { CreditLedgerError, postCreditTransaction, schema, type Db } from "@skout/db";
import type { ColumnOperation, ColumnResult, CredentialSource } from "@skout/pal";
import type { PriceOperation } from "@skout/shared";
import type { ApiPricingService } from "./api-pricing.service.js";
import { assertSubscriptionAllowsUse } from "./cops-subscription-access.js";
import { workbookCellLedgerReference } from "./workbook-activity.service.js";
import { assertWithinWorkbookLimits } from "./workbook-credit-limits.service.js";
import { WorkbookV2Error } from "./workbook-v2.service.js";

/**
 * What a workbook cell costs and how it is charged (WB2-031, WB2-032; Workbooks PRD BILL-1 to BILL-4). Prices come
 * from the shared price resolver and charges go through the shared credit ledger.
 */
const { workbooks, workbookRuns, workbookColumns, workbookRows, creditBalances, creditTransactions } = schema;

/** The price-config operation each column operation is billed as. */
export const WORKBOOK_PRICE_OPERATION: Record<ColumnOperation, PriceOperation> = {
  find_email: "contacts.email_find",
  verify_email: "emails.verify",
  find_phone: "contacts.phone_find",
  company_data: "companies.lookup",
  linkedin_profile: "people.linkedin_profile",
  company_domain: "companies.domain_from_name",
};

export interface CellPrice {
  operation: PriceOperation;
  /** A value from Skout's providers. */
  platform: number;
  /** A value from the customer's own provider key. */
  workspace: number;
}

/**
 * A column operation's current prices for a workspace. A run reads them once per chunk, reserves from them and passes
 * `creditsFor(price)` to the waterfall, so what is charged is what was reserved even if a price changes meanwhile.
 */
export async function workbookCellPrice(pricing: ApiPricingService, workspaceId: string, operation: ColumnOperation): Promise<CellPrice> {
  const priced = WORKBOOK_PRICE_OPERATION[operation];
  const [platform, workspace] = await Promise.all([pricing.priceFor(workspaceId, priced), pricing.ownKeyPriceFor(workspaceId, priced)]);
  return { operation: priced, platform: platform.credits, workspace: workspace.credits };
}

export const creditsFor = (price: CellPrice) => (source: CredentialSource) => price[source];

/**
 * The most one cell can cost: the dearest of the sources the column uses that its own maximum allows (WF-6). A chunk
 * reserves this for each row it will run.
 */
export function maxCreditsForCell(price: CellPrice, sources: readonly CredentialSource[], columnMax?: number): number {
  return Math.max(0, ...sources.map((s) => price[s]).filter((credits) => columnMax === undefined || credits <= columnMax));
}

export interface CellCharge {
  charged: number;
  /** True when this cell of this run was charged before: nothing new was written. */
  replayed: boolean;
  /** Null when nothing was owed. */
  referenceId: string | null;
}

/** The ledger reference of a cell this run was already charged for, or null. */
export async function findCellCharge(db: Db, workspaceId: string, runId: string, rowId: number): Promise<string | null> {
  const [run] = await db
    .select({ workbookId: workbookRuns.workbookId, columnId: workbookRuns.columnId })
    .from(workbookRuns)
    .innerJoin(workbooks, eq(workbooks.id, workbookRuns.workbookId))
    .where(and(eq(workbooks.workspaceId, workspaceId), eq(workbookRuns.id, runId)))
    .limit(1);
  if (!run) return null;
  const referenceId = workbookCellLedgerReference(run.workbookId, runId, rowId, run.columnId);
  const [made] = await db
    .select({ id: creditTransactions.id })
    .from(creditTransactions)
    .where(and(eq(creditTransactions.workspaceId, workspaceId), eq(creditTransactions.idempotencyKey, referenceId)))
    .limit(1);
  return made ? referenceId : null;
}

export interface ChargeInput {
  workspaceId: string;
  runId: string;
  rowId: number;
  /** The waterfall's answer for the cell. */
  result: Pick<ColumnResult, "operation" | "status" | "credits">;
  /** What other reservations still hold against the limits; the caller's own reservation is left out. */
  held?: { workspace: number; member: number };
  /** The stored hold this charge draws on, so that the ledger doesn't count it against itself. */
  settlesHoldId?: string;
}

/**
 * Charges one cell of a run. Only a found value costs anything: misses, errors, skipped and suppressed rows and cells
 * missing inputs write nothing. A cell is charged once per run however often a retry or a resumed job reports it.
 *
 * The workbook, column and the member who pays against their limit are read from the stored run, never taken from the
 * caller, so the ledger entry always names the cell that was really run. The limits are checked again here, under the
 * wallet lock: no charge ever takes workbook spend past them.
 */
export async function chargeWorkbookCell(db: Db, input: ChargeInput): Promise<CellCharge> {
  const { result, rowId, workspaceId } = input;
  if (result.status !== "found" || result.credits === 0) return { charged: 0, replayed: false, referenceId: null };
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const [run] = await tx
      .select({ id: workbookRuns.id, workbookId: workbooks.id, columnId: workbookColumns.id, operation: workbookColumns.operation, startedBy: workbookRuns.startedBy, deletedAt: workbooks.deletedAt })
      .from(workbookRuns)
      .innerJoin(workbooks, eq(workbooks.id, workbookRuns.workbookId))
      .innerJoin(workbookColumns, and(eq(workbookColumns.workbookId, workbookRuns.workbookId), eq(workbookColumns.id, workbookRuns.columnId)))
      .where(and(eq(workbooks.workspaceId, workspaceId), eq(workbookRuns.id, input.runId)))
      .limit(1);
    if (!run) throw new WorkbookV2Error("NOT_FOUND", 404, "Run not found");
    if (run.operation !== result.operation) throw new WorkbookV2Error("CHARGE_MISMATCH", 409, "The result is not from this run's column.");
    const referenceId = workbookCellLedgerReference(run.workbookId, run.id, rowId, run.columnId);

    await tx.insert(creditBalances).values({ workspaceId, balance: 0 }).onConflictDoNothing();
    await tx.select({ id: creditBalances.workspaceId }).from(creditBalances).where(eq(creditBalances.workspaceId, workspaceId)).for("update");
    // Before anything that could now refuse it: a retry of a charge already made succeeds.
    const [made] = await tx
      .select({ id: creditTransactions.id })
      .from(creditTransactions)
      .where(and(eq(creditTransactions.workspaceId, workspaceId), eq(creditTransactions.idempotencyKey, referenceId)))
      .limit(1);
    if (made) return { charged: 0, replayed: true, referenceId };

    const [row] = await tx
      .select({ id: workbookRows.id })
      .from(workbookRows)
      .innerJoin(workbooks, eq(workbooks.id, workbookRows.workbookId))
      .where(and(eq(workbookRows.workbookId, run.workbookId), eq(workbookRows.id, rowId), isNull(workbooks.deletedAt)))
      .limit(1);
    // A row or workbook deleted mid-run keeps no value, so nothing is owed for it.
    if (!row) throw new WorkbookV2Error("NOT_FOUND", 404, "Row not found; nothing was charged");

    await assertSubscriptionAllowsUse(tx, workspaceId);
    await assertWithinWorkbookLimits(tx, { workspaceId, userId: run.startedBy, amount: result.credits, held: input.held });
    try {
      await postCreditTransaction(tx, {
        workspaceId,
        ...(input.settlesHoldId ? { settlesHoldId: input.settlesHoldId } : {}),
        amount: -result.credits,
        kind: "consume",
        category: "data",
        action: `workbook.${result.operation}`,
        referenceId,
        idempotencyKey: referenceId,
        actor: run.startedBy ? { type: "user", id: run.startedBy } : { type: "system", id: null },
      });
    } catch (error) {
      if (error instanceof CreditLedgerError && error.code === "INSUFFICIENT_CREDITS") {
        throw new WorkbookV2Error("INSUFFICIENT_CREDITS", 402, "Not enough Data Credits to charge for this value.", { required: result.credits });
      }
      throw error;
    }
    return { charged: result.credits, replayed: false, referenceId };
  });
}
