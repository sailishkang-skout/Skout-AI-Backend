import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";

/**
 * WB2-070 to WB2-072 acceptance: the edges of saved views, the 30-day deleted list and the row ids a paste returns,
 * including undoing a paste with them.
 */
const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);
const { users, workspaceMembers, workspaceMemberRoles, roles, rolePermissions, entitlements, workbooks } = schema;
const DAY = 86_400_000;

describe.skipIf(!hasDatabase)("Workbooks V2 views, deleted list and paste: acceptance", () => {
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
    const email = `wb2-acc-${suffix}-${++n}@test.com`;
    await app.inject({ method: "GET", url: "/api/v1/me", headers: { "x-stub-user-email": email } });
    const [u] = await db.select().from(users).where(eq(users.email, email));
    const [m] = await db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, u!.id));
    await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, m!.workspaceId));
    await db.insert(entitlements).values({ workspaceId: m!.workspaceId, key: "feature.workbooks_v2", value: true, source: "test" });
    invalidateWorkspaceAccess(m!.workspaceId);
    return { userId: u!.id, workspaceId: m!.workspaceId, headers: { "x-stub-user-email": email } as Record<string, string> };
  }
  type User = Awaited<ReturnType<typeof user>>;

  /** Someone in the owner's workspace who may only look. */
  async function viewer(owner: User): Promise<User> {
    const other = await user();
    await db.insert(workspaceMembers).values({ workspaceId: owner.workspaceId, userId: other.userId, role: "member" });
    await db.delete(workspaceMemberRoles).where(and(eq(workspaceMemberRoles.workspaceId, owner.workspaceId), eq(workspaceMemberRoles.userId, other.userId)));
    const [role] = await db.insert(roles).values({ workspaceId: owner.workspaceId, key: `viewer-${suffix}-${n}`, name: "Viewer", isSystem: false }).returning();
    await db.insert(rolePermissions).values({ roleId: role!.id, permissionKey: "enrichment:read" });
    await db.insert(workspaceMemberRoles).values({ workspaceId: owner.workspaceId, userId: other.userId, roleId: role!.id });
    invalidateWorkspaceAccess(owner.workspaceId);
    return { ...other, workspaceId: owner.workspaceId, headers: { ...other.headers, "x-workspace-id": owner.workspaceId } };
  }

  const call = (u: User, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: object, headers: Record<string, string> = {}) =>
    app.inject({ method, url: `/api/v1/workbooks-v2${path}`, headers: { ...u.headers, ...headers }, ...(body ? { payload: body } : {}) });
  const codeOf = (res: Awaited<ReturnType<typeof call>>) => [res.statusCode, res.json().code];

  async function book(u: User, name = "Acceptance") {
    const id = (await call(u, "POST", "", { name })).json().data.id as string;
    const column = async (title: string, dataType = "text") => (await call(u, "POST", `/${id}/columns`, { name: title, type: "input", config: { dataType } })).json().data.id as string;
    return { id, name: await column("Name"), age: await column("Age", "number"), column };
  }
  type Book = Awaited<ReturnType<typeof book>>;
  const rowsOf = async (u: User, b: Book) => (await call(u, "GET", `/${b.id}/rows?limit=500`)).json().data as Array<{ id: number; cells: Record<string, { value: unknown }> }>;
  const paste = (u: User, b: Book, values: string[][], extra: object = {}, headers: Record<string, string> = {}) =>
    call(u, "POST", `/${b.id}/paste`, { columnIds: [b.name, b.age], values, ...extra }, headers);

  describe("saved views", () => {
    it("are shared in the workspace: someone who may only look reads them and can change nothing", async () => {
      const owner = await user();
      const looker = await viewer(owner);
      const b = await book(owner);
      const view = (await call(owner, "POST", `/${b.id}/views`, { name: "Shared" })).json().data;
      expect((await call(looker, "GET", `/${b.id}/views`)).json().data).toEqual([view]);
      for (const [method, path, body] of [["POST", `/${b.id}/views`, { name: "Mine" }], ["PATCH", `/${b.id}/views/${view.id}`, { name: "Mine" }], ["DELETE", `/${b.id}/views/${view.id}`, undefined]] as const) {
        expect((await call(looker, method, path, body)).statusCode, `${method} ${path}`).toBe(403);
      }
      expect((await call(owner, "GET", `/${b.id}/views`)).json().data).toEqual([view]);
    });

    it("keep names unique ignoring case when two renames race, and the limit of 50 when two creates race", async () => {
      const u = await user();
      const b = await book(u);
      const ids: string[] = [];
      for (const name of ["First", "Second"]) ids.push((await call(u, "POST", `/${b.id}/views`, { name })).json().data.id);
      const renamed = await Promise.all(ids.map((id, i) => call(u, "PATCH", `/${b.id}/views/${id}`, { name: i ? "TARGET" : "target" })));
      expect(renamed.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      // Its own name in another case is not a clash.
      const winner = ids[renamed.findIndex((r) => r.statusCode === 200)]!;
      expect((await call(u, "PATCH", `/${b.id}/views/${winner}`, { name: "Target" })).statusCode).toBe(200);
      for (let i = 2; i < 49; i += 1) await call(u, "POST", `/${b.id}/views`, { name: `V${i}` });
      const last = await Promise.all(["Fiftieth", "FiftyFirst"].map((name) => call(u, "POST", `/${b.id}/views`, { name })));
      expect(last.map((r) => r.statusCode).sort()).toEqual([201, 422]);
      expect((await call(u, "GET", `/${b.id}/views`)).json().data).toHaveLength(50);
    }, 60_000);

    it("refuse an empty change, a view of another workbook and changes to a deleted workbook", async () => {
      const u = await user();
      const b = await book(u);
      const other = await book(u);
      const view = (await call(u, "POST", `/${b.id}/views`, { name: "V" })).json().data.id as string;
      expect((await call(u, "PATCH", `/${b.id}/views/${view}`, {})).statusCode).toBe(422);
      expect((await call(u, "PATCH", `/${other.id}/views/${view}`, { name: "x" })).statusCode).toBe(404);
      expect((await call(u, "DELETE", `/${other.id}/views/${view}`)).statusCode).toBe(404);
      await call(u, "DELETE", `/${b.id}`);
      for (const method of ["GET", "POST"] as const) expect((await call(u, method, `/${b.id}/views`, method === "POST" ? { name: "y" } : undefined)).statusCode).toBe(404);
    });

    it("still answer the rows query after a column they filter on changes type or is deleted", async () => {
      const u = await user();
      const b = await book(u);
      await paste(u, b, [["Ada", "41"], ["Bo", "12"]]);
      const view = (await call(u, "POST", `/${b.id}/views`, { name: "Older", filters: [{ type: "value", columnId: b.age, op: "gt", value: 20 }] })).json().data;
      const query = async () => call(u, "POST", `/${b.id}/rows/query`, { filters: (await call(u, "GET", `/${b.id}/views`)).json().data[0].filters });
      expect((await query()).json().window.matched).toBe(1);
      expect((await call(u, "PATCH", `/${b.id}/columns/${b.age}`, { config: { dataType: "text" } })).statusCode).toBe(200);
      expect((await query()).statusCode).toBe(200);
      await call(u, "DELETE", `/${b.id}/columns/${b.age}`);
      expect((await query()).json().window.matched).toBe(2);
      // A client still holding the old filter is told which column is gone, not given a server error.
      expect(codeOf(await call(u, "POST", `/${b.id}/rows/query`, { filters: view.filters }))).toEqual([422, "UNKNOWN_COLUMN"]);
    });
  });

  describe("deleted workbooks", () => {
    const deletedAgo = async (u: User, ms: number, name: string) => {
      const b = await book(u, name);
      await call(u, "DELETE", `/${b.id}`);
      await db.update(workbooks).set({ deletedAt: new Date(Date.now() - ms) }).where(eq(workbooks.id, b.id));
      return b.id;
    };

    it("lists exactly what restore accepts, either side of 30 days", async () => {
      const u = await user();
      const inside = await deletedAgo(u, 30 * DAY - 60_000, "Inside");
      const outside = await deletedAgo(u, 30 * DAY + 60_000, "Outside");
      const listed = (await call(u, "GET", "/deleted")).json();
      expect(listed.data.map((w: { id: string }) => w.id)).toEqual([inside]);
      const [w] = listed.data;
      expect(Date.parse(w.restorableUntil) - Date.parse(w.deletedAt)).toBe(30 * DAY);
      expect(Date.parse(w.restorableUntil)).toBeGreaterThan(Date.now());
      expect(codeOf(await call(u, "POST", `/${outside}/restore`))).toEqual([410, "RESTORE_WINDOW_EXPIRED"]);
      expect((await call(u, "POST", `/${inside}/restore`)).statusCode).toBe(200);
      // Not listed is not the same as gone: the old one is still stored.
      expect(await db.select().from(workbooks).where(eq(workbooks.id, outside))).toHaveLength(1);
    });

    it("pages newest deletion first, answers empty beyond the end, and refuses bad paging", async () => {
      const u = await user();
      expect((await call(u, "GET", "/deleted")).json()).toEqual({ data: [], total: 0, page: 1, pageSize: 25 });
      const ids = [await deletedAgo(u, 3 * DAY, "C"), await deletedAgo(u, 2 * DAY, "B"), await deletedAgo(u, DAY, "A")];
      const page = async (p: number) => (await call(u, "GET", `/deleted?page=${p}&pageSize=2`)).json();
      expect((await page(1)).data.map((w: { id: string }) => w.id)).toEqual([ids[2], ids[1]]);
      expect((await page(2)).data.map((w: { id: string }) => w.id)).toEqual([ids[0]]);
      expect(await page(3)).toMatchObject({ data: [], total: 3 });
      for (const query of ["page=0", "pageSize=0", "pageSize=101", "page=x"]) expect((await call(u, "GET", `/deleted?${query}`)).statusCode, query).toBe(422);
    });

    it("is for people who may restore, and shows nobody another workspace's", async () => {
      const owner = await user();
      const looker = await viewer(owner);
      const stranger = await user();
      const gone = await deletedAgo(owner, DAY, "Secret name");
      expect((await call(looker, "GET", "/deleted")).statusCode).toBe(403);
      const theirs = await call(stranger, "GET", "/deleted");
      expect(theirs.json()).toMatchObject({ data: [], total: 0 });
      // Asking for the other workspace by header is refused at sign-in.
      const borrowed = await call(stranger, "GET", "/deleted", undefined, { "x-workspace-id": owner.workspaceId });
      expect(borrowed.statusCode).toBe(403);
      expect(borrowed.body).not.toContain("Secret name");
      expect((await call(stranger, "POST", `/${gone}/restore`)).statusCode).toBe(404);
    });
  });

  describe("paste row ids", () => {
    const valuesFor = async (u: User, b: Book, ids: number[]) => {
      const rows = await rowsOf(u, b);
      return ids.map((id) => rows.find((r) => r.id === id)!.cells[b.name]?.value);
    };

    it("names one row, then many in order, including duplicates and values that don't fit their column", async () => {
      const u = await user();
      const b = await book(u);
      const one = (await paste(u, b, [["Ada", "41"]])).json().data;
      expect(one).toMatchObject({ added: 1, addedRowIds: [expect.any(Number)] });
      const many = (await paste(u, b, [["Ada", "41"], ["Ada", "41"], ["Bad", "not a number"], ["", ""], ["End", ""]])).json().data;
      expect(many).toMatchObject({ added: 4, blankRows: 1, invalid: { count: 1 } });
      expect(new Set(many.addedRowIds).size).toBe(4);
      expect(many.addedRowIds).not.toContain(one.addedRowIds[0]);
      expect(await valuesFor(u, b, many.addedRowIds)).toEqual(["Ada", "Ada", "Bad", "End"]);
    });

    it("names no row when nothing is made: blank rows, or only overwriting", async () => {
      const u = await user();
      const b = await book(u);
      expect((await paste(u, b, [["", ""]])).json().data).toMatchObject({ added: 0, addedRowIds: [] });
      for (const values of [[], [[]]]) expect((await paste(u, b, values as string[][])).statusCode).toBe(422);
      const [first] = (await paste(u, b, [["Ada", "1"]])).json().data.addedRowIds as number[];
      const over = (await paste(u, b, [["Bea", "2"]], { start: { rowId: first, endRowId: first, rows: 1 } })).json().data;
      expect(over).toMatchObject({ added: 0, updated: 1, addedRowIds: [] });
      const both = (await paste(u, b, [["Cy", "3"], ["Dee", "4"]], { start: { rowId: first, endRowId: first, rows: 1 } })).json().data;
      expect(both).toMatchObject({ added: 1, updated: 1 });
      expect(both.addedRowIds).not.toContain(first);
      expect(await valuesFor(u, b, both.addedRowIds)).toEqual(["Dee"]);
    });

    it("pastes all or nothing: over the row limit adds no row at all", async () => {
      const u = await user();
      await db.insert(entitlements).values({ workspaceId: u.workspaceId, key: "workbooks.row_limit", value: 2, source: "test" });
      invalidateWorkspaceAccess(u.workspaceId);
      const b = await book(u);
      expect(codeOf(await paste(u, b, [["a", "1"], ["b", "2"], ["c", "3"]]))).toEqual([422, "ROW_LIMIT_EXCEEDED"]);
      expect(await rowsOf(u, b)).toEqual([]);
    });

    it("answers a repeated request with the same ids and adds nothing twice", async () => {
      const u = await user();
      const b = await book(u);
      const key = { "idempotency-key": `paste-${suffix}-${++n}` };
      const first = await paste(u, b, [["Ada", "1"], ["Bo", "2"]], {}, key);
      const again = await paste(u, b, [["Ada", "1"], ["Bo", "2"]], {}, key);
      expect(again.json().data.addedRowIds).toEqual(first.json().data.addedRowIds);
      expect(await rowsOf(u, b)).toHaveLength(2);
    });

    it("lets one paste be undone with its ids, leaving rows from before and after it", async () => {
      const u = await user();
      const b = await book(u);
      const before = (await paste(u, b, [["before", "1"]])).json().data.addedRowIds as number[];
      const mine = (await paste(u, b, [["mine 1", "2"], ["mine 2", "3"]])).json().data.addedRowIds as number[];
      const after = (await paste(u, b, [["after", "4"]])).json().data.addedRowIds as number[];
      // The grid reads them again by id before undoing, then deletes exactly those.
      const read = await call(u, "POST", `/${b.id}/rows/query`, { rowIds: mine, limit: mine.length });
      expect(read.json().data.map((r: { id: number }) => r.id)).toEqual(mine);
      expect((await call(u, "POST", `/${b.id}/rows/delete`, { rowIds: mine })).json().data).toMatchObject({ deleted: 2, rowCount: 2 });
      expect((await rowsOf(u, b)).map((r) => r.id)).toEqual([...before, ...after]);
    });

    it("keeps the ids to their workbook and workspace", async () => {
      const u = await user();
      const stranger = await user();
      const looker = await viewer(u);
      const b = await book(u);
      const theirs = await book(stranger);
      const ids = (await paste(u, b, [["private", "1"]])).json().data.addedRowIds as number[];
      expect((await paste(stranger, b, [["x", "1"]])).statusCode).toBe(404);
      expect((await paste(looker, b, [["x", "1"]])).statusCode).toBe(403);
      const peek = await call(stranger, "POST", `/${theirs.id}/rows/query`, { rowIds: ids, limit: 1 });
      expect(peek.json().data).toEqual([]);
      expect((await call(stranger, "POST", `/${theirs.id}/rows/delete`, { rowIds: ids })).statusCode).toBe(404);
      expect((await rowsOf(u, b)).map((r) => r.id)).toEqual(ids);
    });
  });
});
