import { randomUUID } from "node:crypto";
import { and, count, desc, eq, isNull, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import type { Env } from "../config/env.js";
import { writeCopsAudit } from "./cops-platform.service.js";
import { internalWorkspaceId } from "./ops-access.service.js";

/**
 * The gate in front of removing the old workbooks (WB2-102; Workbooks PRD MIG-4). Nothing here removes anything. The
 * old routes and tables may be removed only after Workbooks V2 is generally available and either every old workbook has
 * been converted or six months have passed, and then only with a recorded approval. Whatever removes them must call
 * `assertRetirementApproved` first.
 */
const { enrichmentWorkbooks, workbookLegacyConversions, workbooks, auditLogs, entitlements } = schema;

export const RETIREMENT_MONTHS = 6;
export const RETIREMENT_ENTITY = "legacy_workbook_retirement";
export const RETIREMENT_APPROVED = "legacy_workbooks.retirement_approved";

/** What may be removed once the gate is passed. Tables the old workbooks share with enrichment are not on this list. */
export const RETIREMENT_TARGETS = {
  routes: [
    "POST /api/v1/workbooks",
    "GET /api/v1/workbooks",
    "GET /api/v1/workbooks/:id",
    "PATCH /api/v1/workbooks/:id",
    "POST /api/v1/workbooks/:id/activate",
    "POST /api/v1/workbooks/:id/runs",
    "GET /api/v1/workbooks/:id/runs",
    "GET /api/v1/workbooks/:id/runs/:runId",
    "GET /api/v1/workbooks/:id/runs/:runId/rows",
    "POST /api/v1/workbooks/:id/runs/:runId/pause",
    "POST /api/v1/workbooks/:id/runs/:runId/resume",
    "POST /api/v1/workbooks/:id/runs/:runId/rerun-failed",
    "POST /api/v1/workbooks/:id/columns",
    "GET /api/v1/workbooks/:id/columns",
    "DELETE /api/v1/workbooks/:id/columns/:columnId",
    "GET /api/v1/workbooks/:id/runs/:runId/columns",
  ],
  /** In the order they can be dropped. */
  tables: ["workbook_column_values", "workbook_column_definitions", "enrichment_workbook_runs", "enrichment_workbooks"],
} as const;

/** The same day six months later, in UTC; the month's last day where there is no such day (31 August → 28 February). */
export function sixMonthsAfter(gaDate: string): Date {
  const [year, month, day] = gaDate.split("-").map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(year, month - 1 + RETIREMENT_MONTHS + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + RETIREMENT_MONTHS, Math.min(day, lastDay)));
}

export interface RetirementStatus {
  eligible: boolean;
  /** Why, or why not. */
  reason: "ga_date_not_set" | "before_ga" | "unconverted_workbooks_remain" | "all_converted" | "six_months_passed";
  gaDate: string | null;
  sixMonthsOn: string | null;
  /** Across every workspace. */
  legacyWorkbooks: number;
  unconverted: number;
  checkedAt: string;
}

export async function retirementStatus(db: Db, config: Pick<Env, "WORKBOOKS_V2_GA_DATE">, now = new Date()): Promise<RetirementStatus> {
  const gaDate = config.WORKBOOKS_V2_GA_DATE || null;
  const [total] = await db.select({ n: count() }).from(enrichmentWorkbooks);
  // Converted means the new workbook is there now and holds what the old one does: not one deleted again, not one of
  // a workspace whose old workbooks are in use again, and not one the old workbook has been run or changed since.
  const [unconverted] = await db
    .select({ n: count() })
    .from(enrichmentWorkbooks)
    .where(
      sql`NOT EXISTS (${db
        .select({ one: sql`1` })
        .from(workbookLegacyConversions)
        .innerJoin(workbooks, eq(workbooks.id, workbookLegacyConversions.workbookId))
        .where(
          and(
            eq(workbookLegacyConversions.legacyWorkbookId, enrichmentWorkbooks.id),
            eq(workbookLegacyConversions.workspaceId, enrichmentWorkbooks.workspaceId),
            eq(workbookLegacyConversions.status, "completed"),
            isNull(workbooks.deletedAt),
            sql`${enrichmentWorkbooks.updatedAt} <= ${workbookLegacyConversions.finishedAt}`,
            sql`NOT EXISTS (SELECT 1 FROM enrichment_workbook_runs r WHERE r.workbook_id = ${enrichmentWorkbooks.id} AND r.queued_at > ${workbookLegacyConversions.finishedAt})`,
            sql`EXISTS (SELECT 1 FROM ${entitlements} e WHERE e.workspace_id = ${enrichmentWorkbooks.workspaceId} AND e.key = 'feature.workbooks_v2' AND e.value = 'true'::jsonb)`
          )
        )})`
    );
  const sixMonthsOn = gaDate ? sixMonthsAfter(gaDate) : null;
  const reason: RetirementStatus["reason"] = !gaDate
    ? "ga_date_not_set"
    : now < new Date(`${gaDate}T00:00:00Z`)
      ? "before_ga"
      : now >= sixMonthsOn!
        ? "six_months_passed"
        : unconverted!.n === 0
          ? "all_converted"
          : "unconverted_workbooks_remain";
  return {
    eligible: reason === "six_months_passed" || reason === "all_converted",
    reason,
    gaDate,
    sixMonthsOn: sixMonthsOn?.toISOString().slice(0, 10) ?? null,
    legacyWorkbooks: total!.n,
    unconverted: unconverted!.n,
    checkedAt: now.toISOString(),
  };
}

export class RetirementRefused extends Error {}

const record = async (db: Db, workspaceId: string, action: string, after: Record<string, unknown>) =>
  writeCopsAudit(db, { tenantId: workspaceId, actor: { type: "integration", id: null }, entityType: RETIREMENT_ENTITY, entityId: workspaceId, action, after, correlationId: randomUUID(), sourceChannel: "worker" });

async function auditHome(db: Db, config: Env): Promise<string> {
  const workspaceId = await internalWorkspaceId(db, config);
  if (!workspaceId) throw new RetirementRefused("No internal workspace is configured, so the decision could not be recorded.");
  return workspaceId;
}

/** Records who approved removal. Refused, and the refusal recorded, unless the gate is passed. */
export async function approveRetirement(db: Db, config: Env, approver: string, now = new Date()): Promise<RetirementStatus> {
  if (!approver.trim()) throw new RetirementRefused("Say who is approving the removal.");
  const home = await auditHome(db, config);
  const status = await retirementStatus(db, config, now);
  if (!status.eligible) {
    await record(db, home, "legacy_workbooks.retirement_refused", { approver, status });
    throw new RetirementRefused(`The old workbooks can't be removed yet: ${status.reason}.`);
  }
  await record(db, home, RETIREMENT_APPROVED, { approver, status });
  return status;
}

/** For whatever removes the old routes or tables: throws, and records why, unless the gate is passed now and an approval is on record. */
export async function assertRetirementApproved(db: Db, config: Env, now = new Date()): Promise<void> {
  const home = await auditHome(db, config);
  const status = await retirementStatus(db, config, now);
  const blocked = async (reason: string, message: string): Promise<never> => {
    await record(db, home, "legacy_workbooks.removal_blocked", { reason, status });
    throw new RetirementRefused(message);
  };
  if (!status.eligible) await blocked(status.reason, `The old workbooks can't be removed yet: ${status.reason}.`);
  const [approval] = await db
    .select({ after: auditLogs.afterState })
    .from(auditLogs)
    .where(and(eq(auditLogs.workspaceId, home), eq(auditLogs.entityType, RETIREMENT_ENTITY), eq(auditLogs.action, RETIREMENT_APPROVED)))
    .orderBy(desc(auditLogs.createdAt))
    .limit(1);
  // An approval given for another GA date was given for another gate.
  if ((approval?.after as { status?: RetirementStatus } | undefined)?.status?.gaDate !== status.gaDate) await blocked("no_approval", "No approval is on record.");
}
