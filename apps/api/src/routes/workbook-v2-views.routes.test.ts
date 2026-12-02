import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";

/** WB2-070 to WB2-072: saved views, the deleted list and the ids a paste made. */
const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);
const { users, workspaceMembers, entitlements, workbooks } = schema;

describe.skipIf(!hasDatabase)("Workbooks V2 views and deleted workbooks", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = Math.random().toString(36).slice(2, 10);
  let n = 0;
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    app = await buildApp({ ...base, CLERK_SECRET_KEY: undefined, LOG_LEVEL: "fatal", OPENSEARCH_URL: undefined, EARLY_ACCESS_GATE_ENABLED: "true", RATE_LIMIT_MAX: 100_000 });
  });
  afterAll(async () => {
    await app.close();
    await sql.end();
  });

  async function user() {
    const email = `wb2-views-${suffix}-${++n}@test.com`;
    await app.inject({ method: "GET", url: "/api/v1/me", headers: { "x-stub-user-email": email } });
    const [u] = await db.select().from(users).where(eq(users.email, email));
    const [m] = await db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, u!.id));
    await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, m!.workspaceId));
    await db.insert(entitlements).values({ workspaceId: m!.workspaceId, key: "feature.workbooks_v2", value: true, source: "test" });
    invalidateWorkspaceAccess(m!.workspaceId);
    return { headers: { "x-stub-user-email": email } };
  }
  type User = Awaited<ReturnType<typeof user>>;
  const call = (u: User, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: object) =>
    app.inject({ method, url: `/api/v1/workbooks-v2${path}`, headers: u.headers, ...(body ? { payload: body } : {}) });

  async function book(u: User) {
    const id = (await call(u, "POST", "", { name: "Views" })).json().data.id as string;
    const column = async (name: string) => (await call(u, "POST", `/${id}/columns`, { name, type: "input" })).json().data.id as string;
    return { id, name: await column("Name"), city: await column("City"), column };
  }

  it("saves, lists, changes and deletes a view that the rows query accepts as it is", async () => {
    const u = await user();
    const b = await book(u);
    await call(u, "POST", `/${b.id}/rows/bulk`, { rows: [{ cells: { [b.name]: "Ada", [b.city]: "Pune" } }, { cells: { [b.name]: "Bo", [b.city]: "Oslo" } }] });
    const settings = {
      filters: [{ type: "value", columnId: b.city, op: "equals", value: "Pune" }, { type: "source", sources: ["manual"] }],
      sorts: [{ columnId: b.name, direction: "desc" }],
      hiddenColumns: [b.city],
    };
    const made = await call(u, "POST", `/${b.id}/views`, { name: "  Pune ", ...settings });
    expect(made.statusCode, made.body).toBe(201);
    const view = made.json().data;
    expect(view).toMatchObject({ name: "Pune", ...settings });
    expect((await call(u, "GET", `/${b.id}/views`)).json().data).toEqual([view]);
    const rows = await call(u, "POST", `/${b.id}/rows/query`, { filters: view.filters, sort: view.sorts });
    expect(rows.json().window.matched).toBe(1);

    const renamed = await call(u, "PATCH", `/${b.id}/views/${view.id}`, { name: "Pune people", hiddenColumns: [] });
    expect(renamed.json().data).toMatchObject({ name: "Pune people", hiddenColumns: [], filters: settings.filters, sorts: settings.sorts });
    expect((await call(u, "DELETE", `/${b.id}/views/${view.id}`)).statusCode).toBe(200);
    expect((await call(u, "DELETE", `/${b.id}/views/${view.id}`)).statusCode).toBe(404);
    expect((await call(u, "GET", `/${b.id}/views`)).json().data).toEqual([]);
  });

  it("refuses names in use, other workbooks' columns, bad settings and a 51st view", async () => {
    const u = await user();
    const b = await book(u);
    const other = await book(u);
    expect((await call(u, "POST", `/${b.id}/views`, { name: "One" })).statusCode).toBe(201);
    const taken = await call(u, "POST", `/${b.id}/views`, { name: "ONE" });
    expect([taken.statusCode, taken.json().code]).toEqual([409, "VIEW_NAME_TAKEN"]);
    for (const body of [{ hiddenColumns: [other.name] }, { sorts: [{ columnId: other.name, direction: "asc" }] }, { filters: [{ type: "value", columnId: other.name, op: "has_value" }] }]) {
      expect((await call(u, "POST", `/${b.id}/views`, { name: "Two", ...body })).json().code).toBe("UNKNOWN_COLUMN");
    }
    for (const body of [{ filters: [{ type: "sql", where: "1=1" }] }, { search: "x" }, { name: "" }]) {
      expect((await call(u, "POST", `/${b.id}/views`, { name: "Three", ...body })).statusCode).toBe(422);
    }
    const same = await Promise.all([call(u, "POST", `/${b.id}/views`, { name: "Race" }), call(u, "POST", `/${b.id}/views`, { name: "Race" })]);
    expect(same.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    for (let i = 2; i < 50; i += 1) await call(u, "POST", `/${b.id}/views`, { name: `V${i}` });
    expect((await call(u, "POST", `/${b.id}/views`, { name: "Over" })).json().code).toBe("VIEW_LIMIT_EXCEEDED");
  }, 30_000);

  it("drops a deleted column from views", async () => {
    const u = await user();
    const b = await book(u);
    await call(u, "POST", `/${b.id}/views`, { name: "V", hiddenColumns: [b.city], sorts: [{ columnId: b.city, direction: "asc" }] });
    expect((await call(u, "DELETE", `/${b.id}/columns/${b.city}`)).statusCode).toBe(200);
    expect((await call(u, "GET", `/${b.id}/views`)).json().data[0]).toMatchObject({ hiddenColumns: [], sorts: [] });
  });

  it("lists what can still be restored, only to its own workspace", async () => {
    const u = await user();
    const stranger = await user();
    const [kept, recent, old] = [await book(u), await book(u), await book(u)];
    await call(u, "DELETE", `/${recent.id}`);
    await call(u, "DELETE", `/${old.id}`);
    await db.update(workbooks).set({ deletedAt: new Date(Date.now() - 31 * 86_400_000) }).where(eq(workbooks.id, old.id));
    const listed = (await call(u, "GET", "/deleted")).json();
    expect(listed.data.map((w: { id: string }) => w.id)).toEqual([recent.id]);
    expect(listed.data[0]).toMatchObject({ name: "Views", columnCount: 2, deletedAt: expect.any(String), restorableUntil: expect.any(String) });
    expect(listed.total).toBe(1);
    expect((await call(stranger, "GET", "/deleted")).json().data).toEqual([]);
    expect((await call(u, "POST", `/${recent.id}/restore`)).statusCode).toBe(200);
    expect((await call(u, "GET", "/deleted")).json().data).toEqual([]);
    expect((await call(u, "GET", "")).json().data.map((w: { id: string }) => w.id).sort()).toEqual([kept.id, recent.id].sort());
  });

  it("says which rows a paste made, in the block's order", async () => {
    const u = await user();
    const b = await book(u);
    const res = await call(u, "POST", `/${b.id}/paste`, { columnIds: [b.name], values: [["one"], [""], ["two"]] });
    const { addedRowIds, added } = res.json().data;
    expect(added).toBe(2);
    const rows = (await call(u, "GET", `/${b.id}/rows`)).json().data as Array<{ id: number; cells: Record<string, { value: string }> }>;
    expect(addedRowIds.map((id: number) => rows.find((r) => r.id === id)!.cells[b.name]!.value)).toEqual(["one", "two"]);
  });
});
