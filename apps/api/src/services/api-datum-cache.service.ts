import { and, eq, gt, inArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import type { ApiPriceOperation } from "@skout/shared";
import { commit, release, reserve } from "./api-credits.service.js";
import type { CreditCaps } from "./api-limits.service.js";
import { createPublicIdCodec, publicIdSecret, type PublicIdCodec } from "../public-api/ids.js";

const { apiDatumCache, apiIdempotency } = schema;

/**
 * The 30-day cache-hit rule (PAPI-034, public API PRD CRED-4): if a workspace was already charged for
 * the same datum (same subject, same datum type) in the last 30 days, it gets it again for free.
 * The window runs from the last *charged* delivery; free repeats never extend it.
 */
export const DATUM_CACHE_WINDOW_MS = 30 * 86_400_000;
export type DatumType = "email" | "phone" | "person" | "company" | "company_jobs" | "search_page";

export async function getCachedDatum<T>(
  db: Db,
  workspaceId: string,
  subjectKey: string,
  type: DatumType,
  now = new Date(),
  windowMs = DATUM_CACHE_WINDOW_MS
): Promise<T | null> {
  const [row] = await db
    .select({ value: apiDatumCache.value })
    .from(apiDatumCache)
    .where(
      and(
        eq(apiDatumCache.workspaceId, workspaceId),
        eq(apiDatumCache.subjectKey, subjectKey),
        eq(apiDatumCache.datumType, type),
        gt(apiDatumCache.deliveredAt, new Date(now.getTime() - windowMs))
      )
    )
    .limit(1);
  return row ? (row.value as T) : null;
}

/** Records a charged delivery, starting a fresh 30-day window. */
export async function recordChargedDatum(db: Db, workspaceId: string, subjectKey: string, type: DatumType, value: unknown, now = new Date()): Promise<void> {
  await db
    .insert(apiDatumCache)
    .values({ workspaceId, subjectKey, datumType: type, value, deliveredAt: now })
    .onConflictDoUpdate({
      target: [apiDatumCache.workspaceId, apiDatumCache.subjectKey, apiDatumCache.datumType],
      set: { value, deliveredAt: now },
    });
}

/** DSAR (PRD §9.6): removes a subject from every workspace's cache. Returns the rows removed. */
export async function forgetSubject(db: Db, subjectKey: string): Promise<number> {
  const rows = await db.delete(apiDatumCache).where(eq(apiDatumCache.subjectKey, subjectKey)).returning({ w: apiDatumCache.workspaceId });
  return rows.length;
}

/** The codec the public API encodes person ids with, from the same settings it reads. */
function personIdCodec(): PublicIdCodec | null {
  const secret = publicIdSecret(process.env);
  return secret ? createPublicIdCodec(secret) : null;
}

/** What a batch item about an erased person becomes: the same shape as a failed email verification. */
export const ERASED_JOB_RESULT = { email: null, status: null, error: "erased" } as const;

/**
 * Erasure (PRD §9.6): removes what the public API stored about a person: cached data, cached search
 * pages, saved idempotent responses that name them, and their items in finished batch jobs. The caller suppresses or deletes the person
 * too, so a later call doesn't bring them back.
 *
 * `everyWorkspace`: a data subject request covers the person, not just the workspace that received
 * it, so their records go from every workspace. Deleting a person from one workspace passes false.
 * In the acting workspace every cached search page is dropped (they live at most 24 hours anyway);
 * in others only the pages that name the person, by email, LinkedIn URL or public person id, so other
 * customers aren't charged again for unrelated searches.
 */
export async function eraseFromApiRecords(
  db: Db,
  workspaceId: string,
  subject: { emails: string[]; prospectIds: string[]; linkedinKeys: string[] },
  opts: { everyWorkspace?: boolean; ids?: PublicIdCodec | null } = {}
): Promise<number> {
  const ids = opts.ids === undefined ? personIdCodec() : opts.ids;
  const needles = [
    ...subject.emails.map((e) => JSON.stringify(e.toLowerCase())),
    ...subject.linkedinKeys.flatMap((k) => {
      const slug = k.replace(/^in:/, "").toLowerCase();
      return [`linkedin.com/in/${slug}"`, `linkedin.com/in/${slug}/`, `linkedin.com/in/${slug}?`];
    }),
    ...(ids ? subject.prospectIds.map((id) => JSON.stringify(ids.encode("person", id)).toLowerCase()) : []),
  ];
  const subjects = subject.prospectIds.map((id) => `person:${id}`);
  if (needles.length === 0 && subjects.length === 0) return 0;
  const names = (column: SQLWrapper) => needles.map((n) => sql`strpos(lower(${column}::text), ${n}) > 0`);

  const everywhere = opts.everyWorkspace === true;
  const allSearchPages = and(eq(apiDatumCache.workspaceId, workspaceId), eq(apiDatumCache.datumType, "search_page"));
  const cached = await db
    .delete(apiDatumCache)
    .where(
      and(
        everywhere ? undefined : eq(apiDatumCache.workspaceId, workspaceId),
        or(allSearchPages, subjects.length ? inArray(apiDatumCache.subjectKey, subjects) : undefined, ...names(apiDatumCache.value))
      )
    )
    .returning({ k: apiDatumCache.subjectKey });
  const saved = needles.length
    ? await db
        .delete(apiIdempotency)
        .where(and(everywhere ? undefined : eq(apiIdempotency.workspaceId, workspaceId), or(...names(apiIdempotency.response))))
        .returning({ k: apiIdempotency.key })
    : [];
  // Finished batch jobs keep results for 7 days. The person's items, in the input and the results, are
  // replaced; the other items stay. A job still running finishes in minutes and is left alone, since its
  // next write would put the items back.
  let jobs = 0;
  if (needles.length) {
    const hit = (e: SQLWrapper) => sql`(${sql.join(names(e), sql` or `)})`;
    const erased = JSON.stringify(ERASED_JOB_RESULT);
    const rows = await db.execute(sql`
      update api_jobs j
      set input = case when j.input ? 'items' then jsonb_set(j.input, '{items}', (
            select coalesce(jsonb_agg(case when ${hit(sql`t.e`)} then 'null'::jsonb else t.e end order by t.n), '[]'::jsonb)
            from jsonb_array_elements(j.input->'items') with ordinality as t(e, n))) else j.input end,
          results = case when jsonb_typeof(j.results) = 'array' then (
            select coalesce(jsonb_agg(case when ${hit(sql`r.e`)} or ${hit(sql`(j.input->'items'->((r.n - 1)::int))`)} then ${erased}::jsonb else r.e end order by r.n), '[]'::jsonb)
            from jsonb_array_elements(j.results) with ordinality as r(e, n)) else j.results end
      where j.status not in ('queued', 'running')
        ${everywhere ? sql`` : sql`and j.workspace_id = ${workspaceId}`}
        and (${hit(sql`coalesce(j.input, '{}'::jsonb)`)} or ${hit(sql`coalesce(j.results, '[]'::jsonb)`)})
      returning j.id`);
    jobs = (rows as unknown as unknown[]).length;
  }
  return cached.length + saved.length + jobs;
}

export interface BillableDatumInput<T> {
  workspaceId: string;
  apiKeyId: string;
  requestId: string;
  subjectKey: string;
  type: DatumType;
  operation: ApiPriceOperation;
  /** The current price (priceFor), charged only when `fetch` finds the datum. */
  price: number;
  caps?: CreditCaps;
  /** Calls the provider/service; null means "not found" (charged 0). */
  fetch: () => Promise<T | null>;
}

export interface BillableDatumResult<T> {
  value: T | null;
  charged: number;
  cacheHit: boolean;
}

/**
 * The billing path for one datum (CRED-2, CRED-4): a cache hit is returned at no charge and with no
 * hold; otherwise the price is reserved, the datum fetched, then the charge committed (found) or the
 * hold released (not found, or an error, which is rethrown).
 */
export async function deliverBillableDatum<T>(db: Db, input: BillableDatumInput<T>, now = new Date()): Promise<BillableDatumResult<T>> {
  const cached = await getCachedDatum<T>(db, input.workspaceId, input.subjectKey, input.type, now);
  if (cached !== null) return { value: cached, charged: 0, cacheHit: true };

  const hold = await reserve(db, { workspaceId: input.workspaceId, apiKeyId: input.apiKeyId, requestId: input.requestId, max: input.price, caps: input.caps }, now);
  let value: T | null;
  try {
    value = await input.fetch();
  } catch (err) {
    await release(db, hold.holdId);
    throw err;
  }
  if (value === null) {
    await release(db, hold.holdId);
    return { value: null, charged: 0, cacheHit: false };
  }
  const result = await commit(db, hold.holdId, input.price, input.operation);
  await recordChargedDatum(db, input.workspaceId, input.subjectKey, input.type, value, now);
  return { value, charged: result.charged, cacheHit: false };
}

/** Rows currently cached for a workspace (for tests and support). */
export async function cachedDatumCount(db: Db, workspaceId: string): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(apiDatumCache).where(eq(apiDatumCache.workspaceId, workspaceId));
  return r?.n ?? 0;
}
