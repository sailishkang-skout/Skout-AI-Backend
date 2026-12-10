import { createHash } from "node:crypto";
import { and, desc, eq, notInArray, sql } from "drizzle-orm";
import { schema, scopedById, scopedTo } from "@skout/db";
import type { Db } from "@skout/db";
import { z } from "zod";

export const RECENT_SEARCH_FREE_DAYS = 10;
export const RECENT_SEARCH_LIMIT = 10;
const DAY_MS = 86_400_000;

export interface RecentSearchView {
  id: string;
  filters: unknown;
  queryText: string | null;
  resultTotal: number;
  lastRunAt: string;
  freeRerunUntil: string | null;
  /** Free text to send with the filters when re-running; null when the filters alone are the search. */
  rerunQuery: string | null;
}

const uuid = z.string().uuid();
/**
 * Recent searches belong to real users. Auth can set synthetic ids (e.g. "admin-import") that are
 * not UUIDs; those callers have no history, so every call below is a no-op rather than a 500.
 */
const isUuid = (v: string): boolean => uuid.safeParse(v).success;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** sha256 of the key-sorted JSON of the filters; arrays keep their order. */
export function hashSearchFilters(filters: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(filters)) ?? "null").digest("hex");
}

/** Identity of a search: its filters, plus any free text that is still searched after translation. */
export function searchKeyHash(filters: unknown, leftover?: string | null): string {
  const q = (leftover ?? "").trim();
  if (!q) return hashSearchFilters(filters);
  return hashSearchFilters({ filters, q: q.toLowerCase().replace(/\s+/g, " ") });
}

export async function recordRecentSearch(
  db: Db,
  input: { workspaceId: string; userId: string; filters: unknown; queryText: string | null; resultTotal: number; charged: boolean; leftover?: string | null }
): Promise<void> {
  if (!isUuid(input.userId)) return;
  const t = schema.recentSearches;
  const now = new Date();
  const hasLeftover = !!input.leftover?.trim();
  const charged = input.charged && !hasLeftover; // searches with leftover text are never free to re-run
  const filtersHash = searchKeyHash(input.filters, input.leftover);
  await db
    .insert(t)
    .values({
      workspaceId: input.workspaceId,
      userId: input.userId,
      filtersHash,
      filters: input.filters,
      queryText: input.queryText,
      resultTotal: input.resultTotal,
      lastRunAt: now,
      lastChargedAt: charged ? now : null,
    })
    .onConflictDoUpdate({
      target: [t.workspaceId, t.userId, t.filtersHash],
      set: {
        runCount: sql`${t.runCount} + 1`,
        lastRunAt: now,
        queryText: sql`coalesce(${input.queryText}, ${t.queryText})`,
        resultTotal: input.resultTotal,
        ...(charged ? { lastChargedAt: now } : {}),
      },
    });

  const keep = await db
    .select({ id: t.id })
    .from(t)
    .where(scopedTo(t, input.workspaceId, eq(t.userId, input.userId)))
    .orderBy(desc(t.lastRunAt), desc(t.createdAt))
    .limit(RECENT_SEARCH_LIMIT);
  if (keep.length === RECENT_SEARCH_LIMIT) {
    await db.delete(t).where(
      scopedTo(t, input.workspaceId, eq(t.userId, input.userId), notInArray(t.id, keep.map((r) => r.id)))
    );
  }
}

export async function listRecentSearches(db: Db, workspaceId: string, userId: string): Promise<RecentSearchView[]> {
  if (!isUuid(userId)) return [];
  const t = schema.recentSearches;
  const rows = await db
    .select()
    .from(t)
    .where(scopedTo(t, workspaceId, eq(t.userId, userId)))
    .orderBy(desc(t.lastRunAt))
    .limit(RECENT_SEARCH_LIMIT);
  return rows.map((r) => ({
    id: r.id,
    filters: r.filters,
    queryText: r.queryText,
    resultTotal: r.resultTotal,
    lastRunAt: r.lastRunAt.toISOString(),
    rerunQuery: r.filtersHash !== hashSearchFilters(r.filters) ? r.queryText : null,
    freeRerunUntil: r.lastChargedAt ? new Date(r.lastChargedAt.getTime() + RECENT_SEARCH_FREE_DAYS * DAY_MS).toISOString() : null,
  }));
}

export async function freeRerunAllowed(
  db: Db,
  input: { workspaceId: string; userId: string; recentSearchId: string; filtersHash: string; now?: Date }
): Promise<boolean> {
  if (!isUuid(input.userId) || !isUuid(input.recentSearchId)) return false;
  const t = schema.recentSearches;
  const [row] = await db
    .select({ filtersHash: t.filtersHash, lastChargedAt: t.lastChargedAt })
    .from(t)
    .where(and(scopedById(t, input.workspaceId, input.recentSearchId), eq(t.userId, input.userId)))
    .limit(1);
  if (!row || row.filtersHash !== input.filtersHash || !row.lastChargedAt) return false;
  const now = (input.now ?? new Date()).getTime();
  return now - row.lastChargedAt.getTime() <= RECENT_SEARCH_FREE_DAYS * DAY_MS;
}

export async function deleteRecentSearch(db: Db, workspaceId: string, userId: string, id: string): Promise<boolean> {
  if (!isUuid(userId) || !isUuid(id)) return false;
  const t = schema.recentSearches;
  const rows = await db
    .delete(t)
    .where(and(scopedById(t, workspaceId, id), eq(t.userId, userId)))
    .returning({ id: t.id });
  return rows.length > 0;
}
