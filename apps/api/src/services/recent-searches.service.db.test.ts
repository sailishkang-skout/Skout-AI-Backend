import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import {
  RECENT_SEARCH_LIMIT,
  deleteRecentSearch,
  freeRerunAllowed,
  hashSearchFilters,
  searchKeyHash,
  listRecentSearches,
  recordRecentSearch,
} from "./recent-searches.service.js";

const url = process.env.DATABASE_URL;
const DAY = 86_400_000;

describe("hashSearchFilters", () => {
  it("hash ignores key order", () => {
    expect(hashSearchFilters({ a: 1, b: { c: [1, 2], d: "x" } })).toBe(hashSearchFilters({ b: { d: "x", c: [1, 2] }, a: 1 }));
    expect(hashSearchFilters({ a: [1, 2] })).not.toBe(hashSearchFilters({ a: [2, 1] }));
  });
});

describe("searchKeyHash", () => {
  it("searchKeyHash equals hashSearchFilters when no leftover", () => {
    expect(searchKeyHash({ a: 1 }, "")).toBe(hashSearchFilters({ a: 1 }));
    expect(searchKeyHash({ a: 1 }, "  ")).toBe(hashSearchFilters({ a: 1 }));
    expect(searchKeyHash({ a: 1 }, "Foo  Bar")).toBe(searchKeyHash({ a: 1 }, "foo bar"));
    expect(searchKeyHash({ a: 1 }, "foo")).not.toBe(hashSearchFilters({ a: 1 }));
  });
});

describe.skipIf(!url)("recent searches service", () => {
  const { db, sql } = createDb(url ?? "");
  const userIds: string[] = [];
  const workspaceIds: string[] = [];

  async function fixture() {
    const userId = randomUUID();
    const workspaceId = randomUUID();
    userIds.push(userId);
    workspaceIds.push(workspaceId);
    await db.insert(schema.users).values({
      id: userId, email: `rs-${userId}@example.test`, fullName: "RS", clerkUserId: `user_${userId}`, status: "active", isActive: true,
    });
    await db.insert(schema.workspaces).values({ id: workspaceId, name: `RS ${workspaceId.slice(0, 6)}`, slug: `rs-${workspaceId}` });
    return { userId, workspaceId };
  }
  const base = (f: { userId: string; workspaceId: string }, filters: unknown, charged = true) => ({
    ...f, filters, queryText: "q", resultTotal: 5, charged,
  });

  afterAll(async () => {
    if (workspaceIds.length) await db.delete(schema.workspaces).where(inArray(schema.workspaces.id, workspaceIds));
    if (userIds.length) await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    await sql.end();
  });

  it("re-run with null queryText keeps the stored query text", async () => {
    const f = await fixture();
    await recordRecentSearch(db, base(f, { t: "cto" }, true));
    await recordRecentSearch(db, { ...base(f, { t: "cto" }, false), queryText: null });
    const [row] = await db.select().from(schema.recentSearches).where(inArray(schema.recentSearches.userId, [f.userId]));
    expect(row!.queryText).toBe("q");
  });

  it("list exposes rerunQuery only for leftover rows", async () => {
    const f = await fixture();
    await recordRecentSearch(db, base(f, { t: "plain" }, true));
    await recordRecentSearch(db, { ...base(f, { t: "left" }, true), queryText: "Foo bar", leftover: "Foo bar" });
    const list = await listRecentSearches(db, f.workspaceId, f.userId);
    const plain = list.find((i) => (i.filters as { t: string }).t === "plain")!;
    const left = list.find((i) => (i.filters as { t: string }).t === "left")!;
    expect(plain.rerunQuery).toBeNull();
    expect(left.rerunQuery).toBe("Foo bar");
    expect(left.freeRerunUntil).toBeNull();
  });

  it("upsert increments run_count", async () => {
    const f = await fixture();
    await recordRecentSearch(db, base(f, { t: "cto" }, true));
    await recordRecentSearch(db, base(f, { t: "cto" }, false));
    const rows = await db.select().from(schema.recentSearches).where(inArray(schema.recentSearches.userId, [f.userId]));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.runCount).toBe(2);
    expect(rows[0]!.lastChargedAt).not.toBeNull();
    const list = await listRecentSearches(db, f.workspaceId, f.userId);
    expect(list).toHaveLength(1);
    expect(list[0]!.freeRerunUntil).not.toBeNull();
  });

  it("keeps only 10 newest", async () => {
    const f = await fixture();
    for (let i = 0; i < RECENT_SEARCH_LIMIT + 3; i++) {
      await recordRecentSearch(db, base(f, { n: i }));
      await new Promise((r) => setTimeout(r, 5));
    }
    const list = await listRecentSearches(db, f.workspaceId, f.userId);
    expect(list).toHaveLength(RECENT_SEARCH_LIMIT);
    expect(list[0]!.filters).toEqual({ n: RECENT_SEARCH_LIMIT + 2 });
    expect(list.some((r) => (r.filters as { n: number }).n === 0)).toBe(false);
  });

  it("free within 10 days, not after", async () => {
    const f = await fixture();
    const filters = { t: "vp" };
    await recordRecentSearch(db, base(f, filters, true));
    const [row] = await db.select().from(schema.recentSearches).where(inArray(schema.recentSearches.userId, [f.userId]));
    const args = { ...f, recentSearchId: row!.id, filtersHash: hashSearchFilters(filters) };
    const charged = row!.lastChargedAt!.getTime();
    expect(await freeRerunAllowed(db, { ...args, now: new Date(charged + 9 * DAY) })).toBe(true);
    expect(await freeRerunAllowed(db, { ...args, now: new Date(charged + 11 * DAY) })).toBe(false);
  });

  it("uncharged row is never free", async () => {
    const f = await fixture();
    await recordRecentSearch(db, base(f, { u: 1 }, false));
    const [row] = await db.select().from(schema.recentSearches).where(inArray(schema.recentSearches.userId, [f.userId]));
    expect(await freeRerunAllowed(db, { ...f, recentSearchId: row!.id, filtersHash: hashSearchFilters({ u: 1 }) })).toBe(false);
  });

  it("other user's row is never free", async () => {
    const f = await fixture();
    const g = await fixture();
    await recordRecentSearch(db, base(f, { t: "x" }));
    const [row] = await db.select().from(schema.recentSearches).where(inArray(schema.recentSearches.userId, [f.userId]));
    const hash = hashSearchFilters({ t: "x" });
    expect(await freeRerunAllowed(db, { ...g, recentSearchId: row!.id, filtersHash: hash })).toBe(false);
    expect(await deleteRecentSearch(db, g.workspaceId, g.userId, row!.id)).toBe(false);
    expect(await deleteRecentSearch(db, f.workspaceId, f.userId, row!.id)).toBe(true);
  });

  it("hash mismatch is not free", async () => {
    const f = await fixture();
    await recordRecentSearch(db, base(f, { t: "x" }));
    const [row] = await db.select().from(schema.recentSearches).where(inArray(schema.recentSearches.userId, [f.userId]));
    expect(await freeRerunAllowed(db, { ...f, recentSearchId: row!.id, filtersHash: hashSearchFilters({ t: "y" }) })).toBe(false);
  });
  it("non-user callers (synthetic userId like admin-import) are ignored, never a 500", async () => {
    const f = await fixture();
    const admin = { workspaceId: f.workspaceId, userId: "admin-import" };
    await expect(recordRecentSearch(db, base(admin, { t: "x" }))).resolves.toBeUndefined();
    expect(await listRecentSearches(db, admin.workspaceId, admin.userId)).toEqual([]);
    expect(await freeRerunAllowed(db, { ...admin, recentSearchId: randomUUID(), filtersHash: hashSearchFilters({ t: "x" }) })).toBe(false);
    expect(await deleteRecentSearch(db, admin.workspaceId, admin.userId, randomUUID())).toBe(false);
    // A non-UUID recent search id is simply not found.
    expect(await freeRerunAllowed(db, { ...f, recentSearchId: "not-a-uuid", filtersHash: hashSearchFilters({ t: "x" }) })).toBe(false);
    expect(await deleteRecentSearch(db, f.workspaceId, f.userId, "not-a-uuid")).toBe(false);
  });
});
