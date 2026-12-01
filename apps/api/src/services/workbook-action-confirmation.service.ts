import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { schema, scopedTo, type Db } from "@skout/db";
import type { ActionOperation } from "./workbook-v2-column-config.js";
import { WorkbookV2Error } from "./workbook-v2.service.js";

/**
 * Confirming an action on more than 100 rows (WB2-066; Workbooks PRD ACT-6). A preview says exactly what would happen
 * and gives a token; the start must send it back. The token works once, for a quarter of an hour, for the person who
 * was shown it, on that workbook and column, and only while the plan it describes is still the plan: the rows chosen,
 * what each holds, the column's settings, what it acts on and which rows would be skipped. Only a hash of the token is
 * stored.
 */
const { workbookActionConfirmations: confirmations } = schema;

/** Actions on more rows than this need confirming. */
export const CONFIRM_ABOVE = 100;
export const CONFIRMATION_MS = 15 * 60_000;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const count = (n: number) => n.toLocaleString("en-US");
const quoted = (name: string) => `"${name}"`;

/** One sentence saying what a run would do. `exact` is false when more rows may yet be skipped. */
export function actionSummary(operation: ActionOperation, rows: number, exact: boolean, target: string, object?: "contact" | "company"): string {
  const n = `${exact ? "" : "up to "}${count(rows)}`;
  const one = rows === 1;
  if (operation === "add_to_sequence") return `Enrol ${n} ${one ? "person" : "people"} in ${quoted(target)}.`;
  if (operation === "add_to_list") return `Add ${n} ${one ? "prospect" : "prospects"} to ${quoted(target)}.`;
  if (operation === "push_to_crm") {
    const what = object === "company" ? (one ? "company" : "companies") : one ? "contact" : "contacts";
    return `Push ${n} ${what} to HubSpot.`;
  }
  return `Send ${n} ${one ? "row" : "rows"} to the configured webhook.`;
}

export interface ConfirmationSubject {
  workspaceId: string;
  workbookId: string;
  columnId: string;
  userId: string;
}

const mine = (subject: ConfirmationSubject) =>
  scopedTo(
    confirmations,
    subject.workspaceId,
    and(eq(confirmations.workbookId, subject.workbookId), eq(confirmations.columnId, subject.columnId), eq(confirmations.userId, subject.userId))
  );

/** A token for this plan. Any the person had for the column stops working: only the latest preview can be confirmed. */
export async function issueConfirmation(db: Db, subject: ConfirmationSubject, plan: { token: string; summary: string; rows: number }): Promise<{ token: string; expiresAt: string }> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + CONFIRMATION_MS);
  await db.update(confirmations).set({ expiresAt: new Date() }).where(and(mine(subject), isNull(confirmations.usedAt), sql`${confirmations.expiresAt} > now()`));
  await db.insert(confirmations).values({ ...subject, tokenHash: hash(token), planToken: plan.token, summary: plan.summary, rowCount: plan.rows, expiresAt });
  return { token, expiresAt: expiresAt.toISOString() };
}

const used = (runId: string | null) => new WorkbookV2Error("CONFIRMATION_USED", 409, "This confirmation has already started a run.", { runId });

/**
 * Refuses a request repeating a start that already happened, before anything else is looked at: the run it started has
 * since changed the rows, which would otherwise read as a stale preview.
 */
export async function refuseSpentConfirmation(tx: Db, subject: ConfirmationSubject, token: string): Promise<void> {
  const [found] = await tx.select({ usedAt: confirmations.usedAt, runId: confirmations.runId }).from(confirmations).where(and(mine(subject), eq(confirmations.tokenHash, hash(token))));
  if (found?.usedAt) throw used(found.runId);
}

/**
 * Spends a confirmation on the run being started, in the transaction that starts it: if the start fails, it is not
 * spent. Throws unless the token is this person's, for this column, unused, unexpired and for this very plan.
 */
export async function useConfirmation(tx: Db, subject: ConfirmationSubject, token: string, planToken: string, runId: string): Promise<{ summary: string; rows: number }> {
  const [found] = await tx.select().from(confirmations).where(and(mine(subject), eq(confirmations.tokenHash, hash(token)))).for("update");
  if (!found) throw new WorkbookV2Error("CONFIRMATION_INVALID", 422, "This confirmation isn't valid here. Preview the run again and confirm what it shows.");
  if (found.usedAt) throw used(found.runId);
  if (found.expiresAt <= new Date()) throw new WorkbookV2Error("CONFIRMATION_EXPIRED", 422, "This confirmation has expired. Preview the run again and confirm what it shows.");
  if (found.planToken !== planToken) throw new WorkbookV2Error("CONFIRMATION_STALE", 409, "What the run would do has changed since it was confirmed. Preview it again.");
  await tx.update(confirmations).set({ usedAt: new Date(), runId }).where(eq(confirmations.id, found.id));
  return { summary: found.summary, rows: found.rowCount };
}

/** Forgets confirmations that were never used. Used ones stay: they say who confirmed what. */
export async function pruneConfirmations(db: Db): Promise<void> {
  await db.delete(confirmations).where(and(isNull(confirmations.usedAt), lt(confirmations.expiresAt, new Date(Date.now() - 24 * 60 * 60_000))));
}
