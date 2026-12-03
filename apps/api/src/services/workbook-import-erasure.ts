import { and, eq, gt, isNotNull, max } from "drizzle-orm";
import { schema, scopedTo, type Db } from "@skout/db";
import { erasureSubject } from "./workbook-erasure.service.js";
import type { ImportPlan } from "./workbook-import-plan.js";
import { linkedinKey } from "./workbook-suppression.service.js";

/**
 * Keeping people erased while an import is under way out of what it still adds (SEC-8).
 *
 * "While under way" means a data subject erasure completed after the import was confirmed. One completed before is not
 * this module's business: whoever uploads that person again is adding new data, and the row is marked suppressed like
 * any other. Confirming and erasing both lock the workbook, so one is wholly before the other; the import remembers the
 * latest erasure it knew of, and no clocks are compared across the two.
 *
 * Enrichment's "Delete person" records no erasure request, so it is not seen here.
 */
const { dataSubjectRequests, workbookImports } = schema;

const completed = (workspaceId: string) => scopedTo(dataSubjectRequests, workspaceId, eq(dataSubjectRequests.requestType, "erasure"), eq(dataSubjectRequests.status, "completed"), isNotNull(dataSubjectRequests.completedAt));

/** For the plan of an import being confirmed: the latest erasure already completed. */
export async function latestErasure(db: Db, workspaceId: string): Promise<string | null> {
  const [row] = await db.select({ at: max(dataSubjectRequests.completedAt) }).from(dataSubjectRequests).where(completed(workspaceId));
  return row?.at?.toISOString() ?? null;
}

export interface Erased {
  emails: Set<string>;
  keys: Set<string>;
}

/** Subjects already worked out, by request, so each is worked out once an import. */
export type ErasedCache = Map<string, Erased>;

/** Everyone erased since this import was confirmed. Call inside the chunk's transaction, after the workbook is locked. */
export async function erasedSinceConfirmed(tx: Db, workspaceId: string, importId: string, cache: ErasedCache): Promise<Erased | null> {
  const [record] = await tx.select({ plan: workbookImports.plan, confirmedAt: workbookImports.confirmedAt, createdAt: workbookImports.createdAt }).from(workbookImports).where(eq(workbookImports.id, importId));
  if (!record) return null;
  const seen = (record.plan as unknown as ImportPlan | null)?.erasuresSeenTo;
  // An import confirmed before it was recorded is judged by when it was confirmed.
  const since = seen === undefined ? (record.confirmedAt ?? record.createdAt) : seen === null ? null : new Date(seen);
  const requests = await tx
    .select({ id: dataSubjectRequests.id, email: dataSubjectRequests.subjectEmail, subjectId: dataSubjectRequests.subjectId })
    .from(dataSubjectRequests)
    .where(and(completed(workspaceId), since ? gt(dataSubjectRequests.completedAt, since) : undefined));
  if (!requests.length) return null;
  const all: Erased = { emails: new Set(), keys: new Set() };
  for (const request of requests) {
    let known = cache.get(request.id);
    if (!known) {
      const subject = await erasureSubject(tx, workspaceId, request);
      cache.set(request.id, (known = { emails: new Set(subject.emails), keys: new Set(subject.linkedinKeys) }));
    }
    known.emails.forEach((e) => all.emails.add(e));
    known.keys.forEach((k) => all.keys.add(k));
  }
  return all;
}

export const ERASED_LINE_REASON = "A person’s data was erased, so this was not added";

export type Screened = { about: true } | { about: false; values: string[]; cleared: boolean };

/**
 * One line of an import against the people erased, by the rules erasure applies to a row: it is about them when it holds
 * their personal LinkedIn URL, or their address in an email column, or their address with no other address in an email
 * column. Otherwise it is about someone else and only mentions them: those values are blanked.
 */
export function screenLine(erased: Erased, values: string[], emailColumns: ReadonlySet<number>): Screened {
  const named: number[] = [];
  for (const [i, value] of values.entries()) {
    const key = linkedinKey(value);
    if (key !== null && erased.keys.has(key)) return { about: true };
    if (erased.emails.has(value.trim().toLowerCase())) named.push(i);
  }
  if (!named.length) return { about: false, values, cleared: false };
  const someoneElse = [...emailColumns].some((i) => !named.includes(i) && values[i]?.includes("@"));
  if (named.some((i) => emailColumns.has(i)) || !someoneElse) return { about: true };
  return { about: false, values: values.map((v, i) => (named.includes(i) ? "" : v)), cleared: true };
}

export const emailColumnsOf = (plan: ImportPlan) => new Set(plan.columns.filter((c) => c.dataType === "email").map((c) => c.header));
