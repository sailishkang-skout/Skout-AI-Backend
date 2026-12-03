import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { schema, scopedById, scopedTo, type Db } from "@skout/db";
import { ERASED_TARGET } from "./legacy-workbook-erased.js";
import { erasureSubject } from "./workbook-erasure.service.js";
import type { LegacyPerson } from "./legacy-workbook-mapping.js";
import { WorkbookV2Error } from "./workbook-v2.service.js";

/** Reading what an old workbook stored (WB2-100, WB2-101). Reads only: nothing here changes an old table. */
const { enrichmentWorkbooks, enrichmentWorkbookRuns, enrichmentJobs, enrichmentResults, workbookColumnDefinitions, workbookColumnValues, prospectActivations, listMembers, lists, dataSubjectRequests } = schema;

export type LegacyWorkbook = typeof enrichmentWorkbooks.$inferSelect;
export type LegacyRun = typeof enrichmentWorkbookRuns.$inferSelect;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHUNK = 1_000;
const chunks = <T>(all: T[]) => Array.from({ length: Math.ceil(all.length / CHUNK) }, (_, i) => all.slice(i * CHUNK, (i + 1) * CHUNK));

export async function findLegacyWorkbook(db: Db, workspaceId: string, id: string): Promise<LegacyWorkbook> {
  const [row] = await db.select().from(enrichmentWorkbooks).where(scopedById(enrichmentWorkbooks, workspaceId, id)).limit(1);
  if (!row) throw new WorkbookV2Error("NOT_FOUND", 404, "Workbook not found");
  return row;
}

/** Oldest first. */
export const legacyRuns = (db: Db, workspaceId: string, workbookId: string): Promise<LegacyRun[]> =>
  db
    .select()
    .from(enrichmentWorkbookRuns)
    .where(scopedTo(enrichmentWorkbookRuns, workspaceId, eq(enrichmentWorkbookRuns.workbookId, workbookId)))
    .orderBy(asc(enrichmentWorkbookRuns.queuedAt), asc(enrichmentWorkbookRuns.id));

export const legacyColumns = (db: Db, workspaceId: string, workbookId: string) =>
  db
    .select()
    .from(workbookColumnDefinitions)
    .where(scopedTo(workbookColumnDefinitions, workspaceId, eq(workbookColumnDefinitions.workbookId, workbookId)))
    .orderBy(asc(workbookColumnDefinitions.orderIndex), asc(workbookColumnDefinitions.createdAt));

/**
 * An old workbook's people: everyone a run targeted, then everyone else now in a list a run used (the old workbook has
 * no list of its own: each run chose one). In a settled order, each person once.
 */
export async function legacyProspectIds(db: Db, workspaceId: string, runs: LegacyRun[]): Promise<string[]> {
  const ids = new Set<string>();
  for (const run of runs) for (const id of run.targetProspectIds as string[]) ids.add(id);
  const listIds = [...new Set(runs.map((r) => r.listId))].filter((id) => UUID.test(id));
  if (listIds.length) {
    const members = await db
      .select({ prospectId: listMembers.prospectId })
      .from(listMembers)
      .innerJoin(lists, eq(lists.id, listMembers.listId))
      // A list id on a run is only trusted if the list is this workspace's.
      .where(and(eq(lists.workspaceId, workspaceId), inArray(listMembers.listId, listIds)))
      .orderBy(asc(listMembers.addedAt), asc(listMembers.prospectId));
    for (const member of members) ids.add(member.prospectId);
  }
  ids.delete(ERASED_TARGET);
  return [...ids];
}

export interface Erased {
  prospectIds: Set<string>;
  emails: Set<string>;
}

/**
 * People whose data has been erased on request. The old tables are not cleared by an erasure, so everything that copies
 * from them leaves these people out.
 */
export async function erasedPeople(db: Db, workspaceId: string): Promise<Erased> {
  const requests = await db
    .select({ email: dataSubjectRequests.subjectEmail, subjectId: dataSubjectRequests.subjectId })
    .from(dataSubjectRequests)
    .where(scopedTo(dataSubjectRequests, workspaceId, eq(dataSubjectRequests.requestType, "erasure"), eq(dataSubjectRequests.status, "completed")));
  const erased: Erased = { prospectIds: new Set(), emails: new Set() };
  for (const request of requests) {
    const subject = await erasureSubject(db, workspaceId, request);
    for (const id of subject.prospectIds) erased.prospectIds.add(id);
    for (const email of subject.emails) erased.emails.add(email);
  }
  return erased;
}

export const isErased = (erased: Erased, prospectId: string, emails: string[]) => erased.prospectIds.has(prospectId) || emails.some((e) => erased.emails.has(e));

/** Everything stored about these people by these runs, newest first. */
export async function loadPeople(db: Db, workspaceId: string, runs: LegacyRun[], columnIds: string[], prospectIds: string[]): Promise<LegacyPerson[]> {
  if (!prospectIds.length) return [];
  const batchIds = runs.flatMap((r) => (r.batchId ? [r.batchId] : []));
  const activations = await db
    .select({ prospectId: prospectActivations.prospectId, snapshot: prospectActivations.snapshot })
    .from(prospectActivations)
    .where(scopedTo(prospectActivations, workspaceId, inArray(prospectActivations.prospectId, prospectIds)));
  const jobs = batchIds.length
    ? await db
        .select()
        .from(enrichmentJobs)
        .where(scopedTo(enrichmentJobs, workspaceId, inArray(enrichmentJobs.batchId, batchIds), inArray(enrichmentJobs.prospectId, prospectIds)))
        .orderBy(desc(enrichmentJobs.queuedAt), desc(enrichmentJobs.id))
    : [];
  const results = (
    await Promise.all(
      chunks(jobs.map((j) => j.id)).map((ids) => db.select().from(enrichmentResults).where(scopedTo(enrichmentResults, workspaceId, inArray(enrichmentResults.enrichmentJobId, ids))).orderBy(asc(enrichmentResults.createdAt), asc(enrichmentResults.id)))
    )
  ).flat();
  const values =
    runs.length && columnIds.length
      ? await db
          .select()
          .from(workbookColumnValues)
          .where(
            scopedTo(
              workbookColumnValues,
              workspaceId,
              inArray(workbookColumnValues.workbookRunId, runs.map((r) => r.id)),
              inArray(workbookColumnValues.columnDefinitionId, columnIds),
              inArray(workbookColumnValues.prospectId, prospectIds)
            )
          )
          .orderBy(desc(workbookColumnValues.createdAt), desc(workbookColumnValues.id))
      : [];

  const group = <T>(rows: T[], key: (row: T) => string) => {
    const out = new Map<string, T[]>();
    for (const row of rows) (out.get(key(row)) ?? out.set(key(row), []).get(key(row))!).push(row);
    return out;
  };
  const snapshots = new Map(activations.map((a) => [a.prospectId, (a.snapshot ?? {}) as Record<string, unknown>]));
  const jobsOf = group(jobs, (j) => j.prospectId);
  const resultsOf = group(results, (r) => r.enrichmentJobId);
  const valuesOf = group(values, (v) => v.prospectId);
  return prospectIds.map((prospectId) => ({
    prospectId,
    snapshot: snapshots.get(prospectId) ?? {},
    jobs: (jobsOf.get(prospectId) ?? []).map((job) => ({
      id: job.id,
      status: job.status,
      fieldsRequested: job.fieldsRequested,
      creditsUsed: job.creditsUsed,
      queuedAt: job.queuedAt,
      completedAt: job.completedAt,
      results: (resultsOf.get(job.id) ?? []).map((r) => ({
        field: r.fieldName,
        value: r.fieldValue,
        valueJson: r.fieldValueJson,
        provider: r.sourceProvider,
        confidence: r.confidence === null ? null : Number(r.confidence),
        validationStatus: r.validationStatus,
        isPrimary: r.isPrimary,
      })),
    })),
    values: (valuesOf.get(prospectId) ?? []).map((v) => ({ columnDefinitionId: v.columnDefinitionId, status: v.status, value: v.value, error: v.error, evidenceId: v.evidenceId, runId: v.workbookRunId, computedAt: v.computedAt })),
  }));
}
