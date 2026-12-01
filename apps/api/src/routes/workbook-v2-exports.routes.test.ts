import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { loadEnv, type Env } from "../config/env.js";
import { buildApp } from "../app.js";
import { EXPORT_DAYS, STALE_MS, getExport, runExportJob } from "../services/workbook-exports.service.js";
import { importStorage } from "../services/workbook-import-storage.js";
import { useWorkbookExportQueue } from "../workers/workbook-export.queue.js";

const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string; text: string }>, answer: "send" as "send" | "off" }));
vi.mock("../services/mail.service.js", async (original) => ({
  ...(await original<typeof import("../services/mail.service.js")>()),
  sendMail: async (_config: unknown, options: { to: string; subject: string; text: string }) => {
    if (mail.answer === "off") return { sent: false };
    mail.sent.push(options);
    return { sent: true };
  },
}));

/** WB2-090 and WB2-091: exporting a workbook to CSV, safely, to the person who asked. */
const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);
const { users, workspaceMembers, workspaceMemberRoles, entitlements, workbookExports, workbookCells, workbookRows, auditLogs } = schema;

describe.skipIf(!hasDatabase)("Workbooks V2 exports", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = Math.random().toString(36).slice(2, 10);
  let n = 0;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let config: Env;
  let dir: string;
  const queued: string[] = [];
  let queueUp = true;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "wb-exports-"));
    process.env.WORKBOOK_IMPORTS_LOCAL_DIR = dir;
    config = { ...base, CLERK_SECRET_KEY: undefined, LOG_LEVEL: "fatal", OPENSEARCH_URL: undefined, EXPORTS_BUCKET: undefined, EARLY_ACCESS_GATE_ENABLED: "true", RATE_LIMIT_MAX: 100_000 };
    app = await buildApp(config);
    useWorkbookExportQueue({ ready: async () => queueUp, enqueue: async (job) => void queued.push(job.exportId) });
  });
  afterAll(async () => {
    useWorkbookExportQueue(null);
    delete process.env.WORKBOOK_IMPORTS_LOCAL_DIR;
    await app.close();
    await rm(dir, { recursive: true, force: true });
    await sql.end();
  });
  beforeEach(() => {
    queued.length = 0;
    mail.sent.length = 0;
    mail.answer = "send";
    queueUp = true;
  });

  async function user() {
    const email = `wb2-exp-${suffix}-${++n}@test.com`;
    await app.inject({ method: "GET", url: "/api/v1/me", headers: { "x-stub-user-email": email } });
    const [u] = await db.select().from(users).where(eq(users.email, email));
    const [m] = await db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, u!.id));
    await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, m!.workspaceId));
    await db.insert(entitlements).values({ workspaceId: m!.workspaceId, key: "feature.workbooks_v2", value: true, source: "test" });
    invalidateWorkspaceAccess(m!.workspaceId);
    return { email, userId: u!.id, workspaceId: m!.workspaceId, headers: { "x-stub-user-email": email } };
  }
  type User = Awaited<ReturnType<typeof user>>;
  let requests = 0;
  // Each request from its own address: starting exports has a low limit of its own.
  const call = (u: User, method: "GET" | "POST" | "DELETE", url: string, body?: object) =>
    app.inject({ method, url: `/api/v1/workbooks-v2${url}`, headers: u.headers, remoteAddress: `10.${(requests += 1) >> 8}.${requests % 256}.9`, ...(body ? { payload: body } : {}) });

  async function book(u: User, rows: Array<Record<string, unknown>> = [], columns = ["Name", "Score"]) {
    const id = (await call(u, "POST", "", { name: "Leads, 2026" })).json().data.id as string;
    const col: string[] = [];
    for (const name of columns) col.push((await call(u, "POST", `/${id}/columns`, { name, type: "input", config: { dataType: name === "Score" ? "number" : name === "Active" ? "checkbox" : "text" } })).json().data.id);
    const ids: number[] = [];
    for (let i = 0; i < rows.length; i += 500) {
      const res = await call(u, "POST", `/${id}/rows/bulk`, { rows: rows.slice(i, i + 500).map((r) => ({ cells: Object.fromEntries(Object.entries(r).map(([name, v]) => [col[columns.indexOf(name)]!, v])) })) });
      expect(res.statusCode, res.body).toBe(201);
      ids.push(...(res.json().data.rows as Array<{ id: number }>).map((r) => r.id));
    }
    return { id, col, rows: ids };
  }

  async function exported(u: User, workbookId: string, body: object) {
    const made = await call(u, "POST", `/${workbookId}/exports`, body);
    expect(made.statusCode, made.body).toBe(201);
    return made.json().data as { id: string; status: string; delivery: string; rows: number };
  }
  const download = (u: User, workbookId: string, exportId: string) => call(u, "GET", `/${workbookId}/exports/${exportId}/download`);
  const activity = async (workbookId: string) =>
    (await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, workbookId), eq(auditLogs.action, "workbook.export"))).orderBy(asc(auditLogs.createdAt))).map((a) => a.afterState as { status: string; destination: string; rows: number | null });

  it("neutralises every value and heading a spreadsheet would run as a formula", async () => {
    const u = await user();
    const risky = ["=1+1", "+1 415 555", "-2", "@SUM(A1)", "\tTab", "\rReturn"];
    const b = await book(u, [], ["=Heading"]);
    // Written straight to the cells: input normalisation trims leading tabs and returns, which other writers may not.
    const added = await call(u, "POST", `/${b.id}/rows/bulk`, { rows: [...risky, 'say "hi", then=2'].map(() => ({ cells: { [b.col[0]!]: "x" } })) });
    const ids = (added.json().data.rows as Array<{ id: number }>).map((r) => r.id);
    for (const [i, value] of [...risky, 'say "hi", then=2'].entries()) await db.update(workbookCells).set({ value }).where(and(eq(workbookCells.workbookId, b.id), eq(workbookCells.rowId, ids[i]!)));
    const made = await exported(u, b.id, { scope: "all", columnIds: b.col });
    const res = await download(u, b.id, made.id);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers["content-disposition"]).toBe(`attachment; filename="Leads-2026-${made.id.slice(0, 8)}.csv"`);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.body).toBe(`${[`"'=Heading"`, ...risky.map((v) => `"'${v}"`), '"say ""hi"", then=2"'].join("\r\n")}\r\n`);
  });

  it("exports all, filtered or chosen rows, in the order shown, with the chosen columns and no provenance", async () => {
    const u = await user();
    const b = await book(u, [{ Name: "Ada", Score: 90, Active: true }, { Name: "Bo", Score: 10, Active: false }, { Name: "Cy", Score: 50 }], ["Name", "Score", "Active"]);
    const [name, score, active] = b.col as [string, string, string];
    await db.update(workbookCells).set({ internalProvenance: { provider: "secret-managed-provider" }, foundVia: "skout" }).where(eq(workbookCells.workbookId, b.id));
    const lines = async (body: object) => {
      const made = await exported(u, b.id, body);
      const res = await download(u, b.id, made.id);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).not.toContain("secret-managed-provider");
      return { rows: made.rows, lines: res.body.trim().split("\r\n") };
    };
    expect(await lines({ scope: "all", columnIds: [score, name, active] })).toEqual({ rows: 3, lines: ['"Score","Name","Active"', '"90","Ada","Yes"', '"10","Bo","No"', '"50","Cy",""'] });
    expect(await lines({ scope: "filtered", columnIds: [name], filters: [{ type: "value", columnId: score, op: "gt", value: 20 }], sort: [{ columnId: score, direction: "asc" }] })).toEqual({ rows: 2, lines: ['"Name"', '"Cy"', '"Ada"'] });
    expect((await lines({ scope: "filtered", columnIds: [name], search: "bo" })).lines).toEqual(['"Name"', '"Bo"']);
    expect((await lines({ scope: "selected", columnIds: [name], rowIds: [b.rows[2], b.rows[0]] })).lines).toEqual(['"Name"', '"Ada"', '"Cy"']);
    await db.update(workbookRows).set({ suppressed: true }).where(and(eq(workbookRows.workbookId, b.id), eq(workbookRows.id, b.rows[1]!)));
    expect((await lines({ scope: "all", columnIds: [name] })).lines).toEqual(['"Name","Suppressed"', '"Ada",""', '"Bo","Yes"', '"Cy",""']);
  });

  it("records the export, and its completion once however often it is downloaded", async () => {
    const u = await user();
    const b = await book(u, [{ Name: "Ada" }]);
    const made = await exported(u, b.id, { scope: "all", columnIds: [b.col[0]] });
    await download(u, b.id, made.id);
    await download(u, b.id, made.id);
    expect(await activity(b.id)).toEqual([expect.objectContaining({ status: "started", destination: "download", rows: 1 }), expect.objectContaining({ status: "completed", rows: 1 })]);
  });

  it("refuses scopes that don't say which rows, other workbooks' columns and rows, and unknown fields", async () => {
    const u = await user();
    const b = await book(u, [{ Name: "Ada" }]);
    const other = await book(u, [{ Name: "Zed" }]);
    for (const body of [
      { scope: "filtered", columnIds: [b.col[0]] },
      { scope: "all", columnIds: [b.col[0]], search: "a" },
      { scope: "selected", columnIds: [b.col[0]] },
      { scope: "all", columnIds: [] },
      { scope: "all", columnIds: [b.col[0], b.col[0]] },
      { scope: "all", columnIds: [b.col[0]], delivery: "download" },
    ]) {
      expect((await call(u, "POST", `/${b.id}/exports`, body)).statusCode, JSON.stringify(body)).toBe(422);
    }
    expect((await call(u, "POST", `/${b.id}/exports`, { scope: "all", columnIds: [other.col[0]] })).json().code).toBe("UNKNOWN_COLUMN");
    const foreign = await exported(u, b.id, { scope: "selected", columnIds: [b.col[0]], rowIds: other.rows });
    expect((await download(u, b.id, foreign.id)).body).toBe('"Name"\r\n');
  });

  it("is the requester's alone, needs edit access, and follows the workbook", async () => {
    const owner = await user();
    const b = await book(owner, [{ Name: "Ada" }]);
    const made = await exported(owner, b.id, { scope: "all", columnIds: [b.col[0]] });
    const colleague = await user();
    await db.insert(workspaceMembers).values({ workspaceId: owner.workspaceId, userId: colleague.userId, role: "member" });
    await db.delete(workspaceMembers).where(and(eq(workspaceMembers.userId, colleague.userId), eq(workspaceMembers.workspaceId, colleague.workspaceId)));
    invalidateWorkspaceAccess(owner.workspaceId);
    for (const url of [`/${b.id}/exports/${made.id}`, `/${b.id}/exports/${made.id}/download`]) expect([403, 404]).toContain((await call(colleague, "GET", url)).statusCode);
    expect((await call(owner, "DELETE", `/${b.id}`)).statusCode).toBe(200);
    expect((await download(owner, b.id, made.id)).statusCode).toBe(404);
  });

  it("expires, and a background export left untouched is reported as interrupted", async () => {
    const u = await user();
    const b = await book(u, [{ Name: "Ada" }]);
    const made = await exported(u, b.id, { scope: "all", columnIds: [b.col[0]] });
    await db.update(workbookExports).set({ createdAt: new Date(Date.now() - (EXPORT_DAYS + 1) * 86_400_000) }).where(eq(workbookExports.id, made.id));
    expect((await call(u, "GET", `/${b.id}/exports/${made.id}`)).json().data.status).toBe("expired");
    expect((await download(u, b.id, made.id)).json().code).toBe("EXPORT_EXPIRED");
    await db.update(workbookExports).set({ createdAt: new Date(), delivery: "email", status: "processing", updatedAt: new Date(Date.now() - STALE_MS - 1_000) }).where(eq(workbookExports.id, made.id));
    const late = await getExport(db, { workspaceId: u.workspaceId, userId: u.userId }, b.id, made.id);
    expect(late).toMatchObject({ status: "failed", error: "The export was interrupted." });
  });

  describe("more than 10,000 rows", () => {
    let u: User;
    let b: Awaited<ReturnType<typeof book>>;
    beforeAll(async () => {
      u = await user();
      b = await book(u, [], ["Name"]);
      await sql`insert into workbook_rows (workbook_id, position, source) select ${b.id}, g, '{"type":"manual"}' from generate_series(1, 10001) g`;
      await sql`insert into workbook_cells (workbook_id, row_id, column_id, value, state) select r.workbook_id, r.id, ${b.col[0]!}, to_jsonb('p' || r.position), 'found' from workbook_rows r where r.workbook_id = ${b.id}`;
      await sql`update workbooks set row_count = 10001 where id = ${b.id}`;
    });
    const large = () => exported(u, b.id, { scope: "all", columnIds: [b.col[0]] });
    const read = async (id: string) => (await call(u, "GET", `/${b.id}/exports/${id}`)).json().data;

    it("is prepared in the background and emailed as a link to the app, then downloaded signed in", async () => {
      const made = await large();
      expect(made).toMatchObject({ delivery: "email", status: "queued", rows: 10_001 });
      expect(queued).toEqual([made.id]);
      expect((await download(u, b.id, made.id)).json().code).toBe("EXPORT_NOT_READY");
      await runExportJob(db, config, importStorage(config)!, made.id, true);
      expect(await read(made.id)).toMatchObject({ status: "ready", rows: 10_001, rowsDone: 10_001, emailed: true });
      expect(mail.sent).toHaveLength(1);
      expect(mail.sent[0]!.to).toBe(u.email);
      expect(mail.sent[0]!.text).toContain(`/enrichment/workbooks-v2/${b.id}?export=${made.id}`);
      // The link opens the app; nothing in it grants access by itself.
      expect(mail.sent[0]!.text).not.toMatch(/token=|key=|X-Amz|workbook-exports\//);
      const lines = (await download(u, b.id, made.id)).body.trim().split("\r\n");
      expect([lines.length, lines[1], lines.at(-1)]).toEqual([10_002, '"p1"', '"p10001"']);
      await runExportJob(db, config, importStorage(config)!, made.id, true);
      expect(mail.sent).toHaveLength(1);
      expect((await activity(b.id)).slice(-2).map((a) => a.status)).toEqual(["started", "completed"]);
    });

    it("says when the email could not be sent, leaving the file to download", async () => {
      mail.answer = "off";
      const made = await large();
      await runExportJob(db, config, importStorage(config)!, made.id, true);
      expect(await read(made.id)).toMatchObject({ status: "ready", emailed: false });
    });

    it("makes nothing for someone who may no longer export", async () => {
      const made = await large();
      const roles = await db.select().from(workspaceMemberRoles).where(and(eq(workspaceMemberRoles.workspaceId, u.workspaceId), eq(workspaceMemberRoles.userId, u.userId)));
      await db.delete(workspaceMemberRoles).where(and(eq(workspaceMemberRoles.workspaceId, u.workspaceId), eq(workspaceMemberRoles.userId, u.userId)));
      invalidateWorkspaceAccess(u.workspaceId);
      await runExportJob(db, config, importStorage(config)!, made.id, true);
      await db.insert(workspaceMemberRoles).values(roles);
      invalidateWorkspaceAccess(u.workspaceId);
      expect(await read(made.id)).toMatchObject({ status: "failed" });
      expect(mail.sent).toHaveLength(0);
    });

    it("retries a storage failure, and fails safely on the last attempt", async () => {
      const made = await large();
      const broken = { ...importStorage(config)!, put: async () => Promise.reject(new Error("bucket secret-bucket-name is gone")) };
      await expect(runExportJob(db, config, broken, made.id, false)).rejects.toThrow();
      await runExportJob(db, config, broken, made.id, true);
      const result = await read(made.id);
      expect(result).toMatchObject({ status: "failed", error: "The file could not be prepared." });
    });

    it("is refused, making nothing, when it can't be queued", async () => {
      queueUp = false;
      const res = await call(u, "POST", `/${b.id}/exports`, { scope: "all", columnIds: [b.col[0]] });
      expect([res.statusCode, res.json().code]).toEqual([503, "EXPORTS_UNAVAILABLE"]);
    });
  });
});
