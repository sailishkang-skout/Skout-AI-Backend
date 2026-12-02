import { and, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedTo, scopedById } from "@skout/db";
import { HttpError } from "../utils/http.js";
import { incrJourneyMetric } from "./journey-metrics.js";

/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md for the audit and rationale.
 *   - Tables touched directly: contacts, deals (owned by apps/crm) - read only
 *   - Owning service: apps/crm (apps/api has direct Postgres access via the shared instance)
 *   - Reason: decisions show the name of the contact or deal they are about. One batched,
 *     workspace-scoped name lookup per page of decisions; an HTTP call into apps/crm would add a
 *     round trip to every Decisions and Dashboard load for two columns
 *   - Review date: move to the internal CRM API (docs/api-crm-internal-contract.md) once it offers a
 *     batch name lookup for contacts and deals
 */
const { decisionViews, nextBestActionSuggestions, workflowRuns, asyncJobs, contacts, deals } = schema;

type DecisionRow = typeof decisionViews.$inferSelect;

/** Looks up the display names of the contacts and deals that decisions point at. */
async function entityNames(db: Db, workspaceId: string, rows: Array<Pick<DecisionRow, "entityType" | "entityId">>) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const ids = (type: string) => [...new Set(rows.filter((r) => r.entityType === type && r.entityId && uuid.test(r.entityId)).map((r) => r.entityId!))];
  const contactIds = ids("contact");
  const dealIds = ids("deal");
  const names = new Map<string, string>();
  if (contactIds.length) {
    const found = await db
      .select({ id: contacts.id, firstName: contacts.firstName, lastName: contacts.lastName })
      .from(contacts)
      .where(and(eq(contacts.workspaceId, workspaceId), inArray(contacts.id, contactIds)));
    for (const c of found) names.set(`contact:${c.id}`, [c.firstName, c.lastName].filter(Boolean).join(" "));
  }
  if (dealIds.length) {
    const found = await db
      .select({ id: deals.id, name: deals.name })
      .from(deals)
      .where(and(eq(deals.workspaceId, workspaceId), inArray(deals.id, dealIds)));
    for (const d of found) names.set(`deal:${d.id}`, d.name);
  }
  return names;
}

const fallbackTitle = (entityType: string, label: string) => `Decide next step for ${entityType} ${label}`;

/** Adds entityName, and swaps a raw id in older fallback titles for the name. */
async function withEntityNames(db: Db, workspaceId: string, rows: DecisionRow[]) {
  const names = await entityNames(db, workspaceId, rows);
  return rows.map((r) => {
    const entityName = r.entityType && r.entityId ? names.get(`${r.entityType}:${r.entityId}`) ?? null : null;
    const title = entityName && r.entityType && r.entityId && r.title === fallbackTitle(r.entityType, r.entityId)
      ? fallbackTitle(r.entityType, entityName)
      : r.title;
    return { ...r, title, entityName };
  });
}

export async function listDecisionViews(db: Db, workspaceId: string, status?: string) {
  const rows = status
    ? await db
        .select()
        .from(decisionViews)
        .where(scopedTo(decisionViews, workspaceId, eq(decisionViews.status, status)))
        .orderBy(desc(decisionViews.createdAt))
        .limit(50)
    : await db
        .select()
        .from(decisionViews)
        .where(scopedTo(decisionViews, workspaceId))
        .orderBy(desc(decisionViews.createdAt))
        .limit(50);
  return withEntityNames(db, workspaceId, rows);
}

export async function getDecisionView(db: Db, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(decisionViews)
    .where(scopedById(decisionViews, workspaceId, id))
    .limit(1);
  if (!row) throw new HttpError("Decision not found", 404);
  return (await withEntityNames(db, workspaceId, [row]))[0]!;
}

/** Materialize a decision view from the latest NBA suggestion for an entity. */
export async function createDecisionFromNba(
  db: Db,
  opts: {
    workspaceId: string;
    entityType: "contact" | "deal";
    entityId: string;
    userId?: string;
  }
) {
  const [suggestion] = await db
    .select()
    .from(nextBestActionSuggestions)
    .where(
      scopedTo(nextBestActionSuggestions, opts.workspaceId, eq(nextBestActionSuggestions.entityType, opts.entityType), eq(nextBestActionSuggestions.entityId, opts.entityId))
    )
    .orderBy(desc(nextBestActionSuggestions.createdAt))
    .limit(1);

  const names = await entityNames(db, opts.workspaceId, [opts]);
  const title = suggestion?.headline ?? fallbackTitle(opts.entityType, names.get(`${opts.entityType}:${opts.entityId}`) ?? opts.entityId);
  const recommendation = suggestion?.rationale ?? "Review activity and choose an option.";
  const options = [
    { id: "act", label: suggestion?.actionType ?? "act", primary: true },
    { id: "wait", label: "Wait", primary: false },
    { id: "dismiss", label: "Dismiss", primary: false },
  ];

  const [row] = await db
    .insert(decisionViews)
    .values({
      workspaceId: opts.workspaceId,
      title,
      kind: "next_best_action",
      recommendation,
      options,
      evidenceIds: [],
      expectedOutcome: { actionType: suggestion?.actionType ?? null, suggestionId: suggestion?.id ?? null },
      entityType: opts.entityType,
      entityId: opts.entityId,
      createdBy: opts.userId,
    })
    .returning();

  incrJourneyMetric("decisionViewCreate");
  return row!;
}

export async function decideView(
  db: Db,
  workspaceId: string,
  id: string,
  choice: "decided" | "dismissed"
) {
  const [row] = await db
    .update(decisionViews)
    .set({ status: choice === "decided" ? "decided" : "dismissed", decidedAt: new Date(), updatedAt: new Date() })
    .where(scopedById(decisionViews, workspaceId, id))
    .returning();
  if (!row) throw new HttpError("Decision not found", 404);
  return row;
}

export async function startWorkflowRun(
  db: Db,
  opts: {
    workspaceId: string;
    name: string;
    steps?: Array<{ name: string; status?: string }>;
    asyncJobId?: string;
    correlationId?: string;
    userId?: string;
  }
) {
  const [row] = await db
    .insert(workflowRuns)
    .values({
      workspaceId: opts.workspaceId,
      name: opts.name,
      status: "running",
      steps: (opts.steps ?? [{ name: "start", status: "running" }]).map((s) => ({
        name: s.name,
        status: s.status ?? "pending",
      })),
      asyncJobId: opts.asyncJobId,
      correlationId: opts.correlationId,
      createdBy: opts.userId,
      startedAt: new Date(),
    })
    .returning();
  incrJourneyMetric("workflowRunStart");
  return row!;
}

export async function getWorkflowRun(db: Db, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(workflowRuns)
    .where(scopedById(workflowRuns, workspaceId, id))
    .limit(1);
  if (!row) throw new HttpError("Workflow run not found", 404);

  let asyncJob = null;
  if (row.asyncJobId) {
    const [job] = await db.select().from(asyncJobs).where(eq(asyncJobs.id, row.asyncJobId)).limit(1);
    asyncJob = job ?? null;
  }
  return { ...row, asyncJob };
}

export async function completeWorkflowRun(
  db: Db,
  workspaceId: string,
  id: string,
  status: "completed" | "failed" | "cancelled",
  errorMessage?: string
) {
  const [row] = await db
    .update(workflowRuns)
    .set({ status, errorMessage, completedAt: new Date() })
    .where(scopedById(workflowRuns, workspaceId, id))
    .returning();
  if (!row) throw new HttpError("Workflow run not found", 404);
  return row;
}

export async function listWorkflowRuns(db: Db, workspaceId: string) {
  return db
    .select()
    .from(workflowRuns)
    .where(scopedTo(workflowRuns, workspaceId))
    .orderBy(desc(workflowRuns.createdAt))
    .limit(50);
}
