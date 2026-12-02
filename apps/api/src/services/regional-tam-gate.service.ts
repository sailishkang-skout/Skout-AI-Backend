import { and, desc, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedTo } from "@skout/db";
import { HttpError } from "../utils/http.js";

/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md for the audit and rationale.
 *   - Tables touched directly: deals (owned by apps/crm) - read only
 *   - Owning service: apps/crm (apps/api has direct Postgres access via the shared instance)
 *   - Reason: the regional TAM gate counts closed (won or lost) CRM deals alongside manual
 *     win/loss entries; a single workspace-scoped count, read on the TAM and competitive pages
 *   - Review date: move to the CRM win/loss endpoint (GET /deals/win-loss) through the internal CRM API
 */
const { competitiveWinLossDeals, deals } = schema;

/** §2 / §3 — Regional TAM marketing gate clears at ≥4 closed (won or lost) CRM deals. */
export const REGIONAL_TAM_MIN_DEALS = 4;

export type RegionalTamGate = "validated" | "not_validated";

/** Deals in the CRM that were won or lost. */
export async function countClosedCrmDeals(db: Db, workspaceId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(deals)
    .where(and(scopedTo(deals, workspaceId), inArray(deals.status, ["won", "lost"]), isNull(deals.deletedAt)));
  return Number(row?.n ?? 0);
}

/** Win/loss deals typed in by hand, before the gate read the CRM. */
export async function countManualWinLossDeals(db: Db, workspaceId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(competitiveWinLossDeals)
    .where(scopedTo(competitiveWinLossDeals, workspaceId));
  return Number(row?.n ?? 0);
}

/**
 * Closed CRM deals. Hand-entered rows from before are not added on top (the same deal may be in both),
 * but a workspace that already passed with them keeps its result.
 */
export async function countWinLossDeals(db: Db, workspaceId: string): Promise<number> {
  const [crm, manual] = await Promise.all([countClosedCrmDeals(db, workspaceId), countManualWinLossDeals(db, workspaceId)]);
  return Math.max(crm, manual);
}

export async function getRegionalTamGate(db: Db, workspaceId: string): Promise<{
  gate: RegionalTamGate;
  dealsReviewed: number;
  minDeals: number;
}> {
  const dealsReviewed = await countWinLossDeals(db, workspaceId);
  return {
    gate: dealsReviewed >= REGIONAL_TAM_MIN_DEALS ? "validated" : "not_validated",
    dealsReviewed,
    minDeals: REGIONAL_TAM_MIN_DEALS,
  };
}

/**
 * §3 Global-by-model — block marketing/competitive/TAM claims until win/loss validated.
 * `onboarding` / `territory` heuristics may pass with `allowUnvalidated`.
 */
export async function assertRegionalTamValidated(
  db: Db,
  workspaceId: string,
  opts?: { purpose?: string; allowUnvalidatedPurposes?: string[] }
): Promise<{ gate: RegionalTamGate; dealsReviewed: number; minDeals: number }> {
  const status = await getRegionalTamGate(db, workspaceId);
  const allow =
    opts?.allowUnvalidatedPurposes ?? ["onboarding", "territory"];
  if (status.gate === "validated") return status;
  if (opts?.purpose && allow.includes(opts.purpose)) return status;
  throw new HttpError(
    `Regional TAM / global-by-model gate not validated — close ≥${REGIONAL_TAM_MIN_DEALS} deals as won or lost in the CRM (have ${status.dealsReviewed})`,
    422,
    { regionalTamGate: status }
  );
}

export async function seedDemoWinLossDeals(db: Db, workspaceId: string, userId?: string) {
  const existing = await countWinLossDeals(db, workspaceId);
  if (existing >= REGIONAL_TAM_MIN_DEALS) return existing;
  const needed = REGIONAL_TAM_MIN_DEALS - existing;
  const fixtures = [
    { accountName: "Acme SaaS", outcome: "won", competitors: "Outreach", differentiatorCited: "Evidence ledger" },
    { accountName: "Globex", outcome: "lost", competitors: "Apollo", differentiatorCited: "Regional TAM" },
    { accountName: "Initech", outcome: "won", competitors: "ZoomInfo", differentiatorCited: "Identity merge" },
    { accountName: "Umbrella", outcome: "lost", competitors: "Salesloft", differentiatorCited: "Policy Gateway" },
  ];
  for (let i = 0; i < needed; i++) {
    const f = fixtures[i % fixtures.length]!;
    await db.insert(competitiveWinLossDeals).values({
      workspaceId,
      accountName: `${f.accountName} #${existing + i + 1}`,
      outcome: f.outcome,
      competitors: f.competitors,
      differentiatorCited: f.differentiatorCited,
      evidenceOrRegionalMaterial: true,
      notes: "Seeded for §3 global-by-model gate (demo/test)",
      recordedBy: userId,
    });
  }
  return countWinLossDeals(db, workspaceId);
}

/** Re-export for list filters that need deal rows. */
export async function listRecentDeals(db: Db, workspaceId: string, limit = 20) {
  return db
    .select()
    .from(competitiveWinLossDeals)
    .where(scopedTo(competitiveWinLossDeals, workspaceId))
    .orderBy(desc(competitiveWinLossDeals.createdAt))
    .limit(limit);
}
