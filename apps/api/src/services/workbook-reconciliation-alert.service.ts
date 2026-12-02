import { schema, WORKBOOK_PROBLEMS, type Db, type WorkbookDailySummary, type WorkbookProblem } from "@skout/db";
import { createLogger } from "@skout/observability";
import type { Env } from "../config/env.js";
import { getCopsNotificationRecipients } from "./cops-notification-routing.js";
import { internalWorkspaceId } from "./ops-access.service.js";

/**
 * Tells the responsible team that the nightly reconciliation found workbook charges that don't add up (WB2-111): an
 * in-app notification for the same people as other operational alerts, once for each reconciliation run.
 */
const log = createLogger("workbook-reconciliation-alert");

export const RECONCILIATION_NOTIFICATION = "credit.reconciliation.workbook_mismatch";
export const RECONCILIATION_ALERT_ROLE_KEYS = ["admin", "owner", "engineering", "finance"] as const;

export function reconciliationAlertText(summary: WorkbookDailySummary): { title: string; body: string } {
  const lines = (Object.entries(summary.byProblem) as Array<[WorkbookProblem, { open: number; credits: number }]>)
    .filter(([, counts]) => counts.open)
    .map(([problem, counts]) => `${counts.open} × ${WORKBOOK_PROBLEMS[problem]} (${counts.credits} credits)`);
  return {
    title: `[Credits] ${summary.open} workbook mismatch${summary.open === 1 ? "" : "es"} on ${summary.day}`,
    body: `${summary.new} new, ${summary.stillOpen} still open, ${summary.resolved} resolved since the last run.\n${lines.join("\n")}\n\nNothing was changed. Investigate with the reconciliation run, and correct with compensating ledger entries.`,
  };
}

export async function alertWorkbookMismatches(db: Db, config: Env, summary: WorkbookDailySummary, reconciliationRunId: string): Promise<number> {
  const workspaceId = config.OPS_ALERT_WORKSPACE_ID ?? (await internalWorkspaceId(db, config));
  const recipients = workspaceId ? await getCopsNotificationRecipients(db, workspaceId, RECONCILIATION_ALERT_ROLE_KEYS) : [];
  if (!workspaceId || !recipients.length) {
    log.error("workbook credit mismatches found and there is nobody to alert", { reconciliationRunId, open: summary.open });
    return 0;
  }
  const { title, body } = reconciliationAlertText(summary);
  const sent = await db
    .insert(schema.notifications)
    .values(
      recipients.map((userId) => ({
        workspaceId,
        userId,
        type: RECONCILIATION_NOTIFICATION,
        title,
        body,
        entityType: "credit_reconciliation_run",
        entityId: reconciliationRunId,
        deliveredChannels: ["in_app"],
        sourceEventId: reconciliationRunId,
      }))
    )
    .onConflictDoNothing()
    .returning({ id: schema.notifications.id });
  return sent.length;
}
