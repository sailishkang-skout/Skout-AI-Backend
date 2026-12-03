/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: deals, activities, contacts, companies (read only: open deals, their
 *     latest activity, and the contacts and account they involve)
 *   - Owning service: apps/crm
 *   - Reason: Phase E / N9 deal risk: a daily sweep over open deals in the same process as the
 *     attention queue; a per-deal call through apps/crm would multiply requests with no change in
 *     ownership of the rows' shape.
 *   - Review date: 2027-03-03
 */
import { desc, eq, isNull } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedById, scopedTo } from "@skout/db";
import { raiseAttention } from "./attention.service.js";
import { listSignalsForEntities } from "./signal.service.js";

const { activities, companies, contacts, deals } = schema;

/** Signals on a deal's people that mean the deal is at risk. */
const RISK_SIGNALS = ["budget_freeze", "negative_sentiment", "engagement_decay"] as const;
export const DEAL_RISK_ATTENTION_MIN = 50;
const DAY = 24 * 60 * 60 * 1000;

export interface RiskDriver {
  code: "no_recent_activity" | "close_date_passed" | "closing_soon_quiet" | "risk_signal" | "never_engaged";
  weight: number;
  /** Plain-language reason a rep can act on. */
  text: string;
  /** Rows the driver rests on. */
  sources: string[];
}

export interface DealRisk {
  dealId: string;
  dealName: string;
  /** 0-100, sum of driver weights. Rules, not a prediction: every point is explained by a driver. */
  score: number;
  level: "low" | "medium" | "high";
  drivers: RiskDriver[];
  assessedAt: string;
}

export interface DealRiskInput {
  deal: { id: string; name: string; closeDate: string | null; createdAt: Date };
  lastActivityAt: Date | null;
  lastActivityId: string | null;
  riskSignals: Array<{ id: string; signalType: string; who: string }>;
  now: Date;
}

/**
 * Phase E / N9 (review §14) — explainable deal risk from rules. Pure, so the weights are tested
 * directly; assessDealRisk gathers the inputs.
 */
export function scoreDealRisk(input: DealRiskInput): DealRisk {
  const drivers: RiskDriver[] = [];
  const { deal, now } = input;
  const daysSince = (d: Date) => Math.floor((now.getTime() - d.getTime()) / DAY);

  if (input.lastActivityAt) {
    const quiet = daysSince(input.lastActivityAt);
    if (quiet >= 21) drivers.push({ code: "no_recent_activity", weight: 40, text: `No activity for ${quiet} days`, sources: [`activities:${input.lastActivityId}`] });
    else if (quiet >= 14) drivers.push({ code: "no_recent_activity", weight: 25, text: `No activity for ${quiet} days`, sources: [`activities:${input.lastActivityId}`] });
  } else if (daysSince(deal.createdAt) >= 14) {
    drivers.push({ code: "never_engaged", weight: 30, text: `No activity logged since the deal was opened ${daysSince(deal.createdAt)} days ago`, sources: [`deals:${deal.id}`] });
  }

  if (deal.closeDate) {
    const close = new Date(`${deal.closeDate}T23:59:59Z`);
    const daysToClose = Math.floor((close.getTime() - now.getTime()) / DAY);
    if (daysToClose < 0) {
      drivers.push({ code: "close_date_passed", weight: 35, text: `Close date passed ${-daysToClose} days ago and the deal is still open`, sources: [`deals:${deal.id}`] });
    } else if (daysToClose <= 14 && (!input.lastActivityAt || daysSince(input.lastActivityAt) >= 7)) {
      drivers.push({ code: "closing_soon_quiet", weight: 20, text: `Closes in ${daysToClose} days with no activity in the last week`, sources: [`deals:${deal.id}`] });
    }
  }

  const seen = new Set<string>();
  for (const s of input.riskSignals) {
    if (seen.has(s.signalType)) continue;
    seen.add(s.signalType);
    drivers.push({
      code: "risk_signal",
      weight: s.signalType === "budget_freeze" ? 30 : 20,
      text: `${s.who}: ${s.signalType.replace(/_/g, " ")} (inferred)`,
      sources: [`signals:${s.id}`],
    });
  }

  const score = Math.min(100, drivers.reduce((sum, d) => sum + d.weight, 0));
  return {
    dealId: deal.id,
    dealName: deal.name,
    score,
    level: score >= 70 ? "high" : score >= DEAL_RISK_ATTENTION_MIN ? "medium" : "low",
    drivers: drivers.sort((a, b) => b.weight - a.weight),
    assessedAt: now.toISOString(),
  };
}

async function gather(db: Db, workspaceId: string, deal: typeof deals.$inferSelect, now: Date): Promise<DealRiskInput> {
  const [last] = await db
    .select({ id: activities.id, occurredAt: activities.occurredAt })
    .from(activities)
    .where(scopedTo(activities, workspaceId, eq(activities.entityType, "deal"), eq(activities.entityId, deal.id)))
    .orderBy(desc(activities.occurredAt))
    .limit(1);

  const riskSignals: DealRiskInput["riskSignals"] = [];
  if (deal.companyId) {
    const people = await db
      .select({ firstName: contacts.firstName, lastName: contacts.lastName, sourceProspectId: contacts.sourceProspectId })
      .from(contacts)
      .where(scopedTo(contacts, workspaceId, eq(contacts.companyId, deal.companyId), isNull(contacts.deletedAt)))
      .limit(20);
    const [company] = await db
      .select({ sourceProspectCompanyId: companies.sourceProspectCompanyId })
      .from(companies)
      .where(scopedById(companies, workspaceId, deal.companyId))
      .limit(1);
    const whoById = new Map<string, string>();
    for (const p of people) if (p.sourceProspectId) whoById.set(p.sourceProspectId, `${p.firstName} ${p.lastName ?? ""}`.trim());
    if (company?.sourceProspectCompanyId) whoById.set(company.sourceProspectCompanyId, "The account");
    const byEntity = await listSignalsForEntities(db, workspaceId, [...whoById.keys()]);
    for (const [entityId, list] of byEntity) {
      for (const s of list) {
        if ((RISK_SIGNALS as readonly string[]).includes(s.signalType) && !s.expiresAt) {
          riskSignals.push({ id: s.id, signalType: s.signalType, who: whoById.get(entityId) ?? "A contact" });
        }
      }
    }
  }

  return {
    deal: { id: deal.id, name: deal.name, closeDate: deal.closeDate, createdAt: deal.createdAt },
    lastActivityAt: last?.occurredAt ?? null,
    lastActivityId: last?.id ?? null,
    riskSignals,
    now,
  };
}

export async function assessDealRisk(db: Db, workspaceId: string, dealId: string, now = new Date()): Promise<DealRisk | null> {
  const [deal] = await db.select().from(deals).where(scopedById(deals, workspaceId, dealId)).limit(1);
  if (!deal || deal.deletedAt) return null;
  return scoreDealRisk(await gather(db, workspaceId, deal, now));
}

/** Daily: every open deal in the workspace; medium or high risk raises an attention item for the deal owner. */
export async function sweepDealRisk(db: Db, workspaceId: string, now = new Date()): Promise<{ assessed: number; flagged: number }> {
  const open = await db
    .select()
    .from(deals)
    .where(scopedTo(deals, workspaceId, eq(deals.status, "open"), isNull(deals.deletedAt)))
    .limit(2_000);
  let flagged = 0;
  for (const deal of open) {
    const risk = scoreDealRisk(await gather(db, workspaceId, deal, now));
    if (risk.score < DEAL_RISK_ATTENTION_MIN) continue;
    const raised = await raiseAttention(db, {
      workspaceId,
      assigneeUserId: deal.ownerId,
      entityType: "deal",
      entityId: deal.id,
      title: `${deal.name} is at ${risk.level} risk: ${risk.drivers[0]!.text}`,
      reasonCode: "risk_signal",
      detail: { score: risk.score, drivers: risk.drivers },
      score: 50 + Math.round(risk.score / 3),
      dedupeKey: `deal-risk:${deal.id}`,
    });
    if (raised) flagged++;
  }
  return { assessed: open.length, flagged };
}

