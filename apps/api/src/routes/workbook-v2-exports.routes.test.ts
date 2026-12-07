import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, stat } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { and, asc, eq, inArray } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { loadEnv, type Env } from "../config/env.js";
import { buildApp } from "../app.js";
import { EMAIL_ABOVE, EXPORT_ACCEPT_TARGET_MS, EXPORT_DAYS, NOTIFICATION_TYPE, STALE_MS, createExport, csvChunks, exportTimings, getExport, openExport, runExportJob, sweepExports } from "../services/workbook-exports.service.js";
import { importStorage } from "../services/workbook-import-storage.js";
import { buildDsarService } from "../services/dsar.service.js";
import { erasureSubject, eraseFromExportsAfter, eraseFromImportFiles } from "../services/workbook-erasure.service.js";
import { closeWorkbookExportQueue, useWorkbookExportQueue, workbookExportQueue } from "../workers/workbook-export.queue.js";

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
const { dataSubjectRequests, users, workspaceMembers, workspaceMemberRoles, entitlements, workbookExports, workbookCells, workbookColumns, workbookRows, notifications, auditLogs } = schema;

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
    for (const rowIds of [other.rows, [...b.rows, ...other.rows]]) {
      const refused = await call(u, "POST", `/${b.id}/exports`, { scope: "selected", columnIds: [b.col[0]], rowIds });
      expect([refused.statusCode, refused.json().code, refused.json().details]).toEqual([422, "UNKNOWN_ROW", { missing: 1 }]);
    }
    // The same row named twice is one row.
    expect((await exported(u, b.id, { scope: "selected", columnIds: [b.col[0]], rowIds: [b.rows[0], b.rows[0]] })).rows).toBe(1);
    expect(await db.select().from(workbookExports).where(eq(workbookExports.workbookId, b.id))).toHaveLength(1);
  });

  it("guards every kind of column alike, and writes nothing a cell holds beside its value", async () => {
    const u = await user();
    const b = await book(u, [], ["Input", "Waterfall", "AI", "Formula", "Action", "Empty"]);
    const types = ["input", "enrichment", "ai", "formula", "action"] as const;
    for (const [i, type] of types.entries()) await db.update(workbookColumns).set({ type }).where(eq(workbookColumns.id, b.col[i]!));
    const added = await call(u, "POST", `/${b.id}/rows/bulk`, { rows: [{ cells: { [b.col[0]!]: "x" } }] });
    const rowId = (added.json().data.rows as Array<{ id: number }>)[0]!.id;
    const values: unknown[] = ["=input", "+found", " @generated", "-computed", "\tsent"];
    for (const [i, value] of values.entries()) {
      const hidden = { value, state: "found" as const, internalProvenance: { provider: "secret-managed-provider" }, foundVia: "skout" as const, verification: "secret-verification" };
      await db.insert(workbookCells).values({ workbookId: b.id, rowId, columnId: b.col[i]!, ...hidden }).onConflictDoUpdate({ target: [workbookCells.workbookId, workbookCells.rowId, workbookCells.columnId], set: hidden });
    }
    const made = await exported(u, b.id, { scope: "all", columnIds: b.col });
    const body = (await download(u, b.id, made.id)).body;
    expect(body.split("\r\n")[1]).toBe(`"'=input","'+found","' @generated","'-computed","'\tsent",""`);
    expect(body).not.toMatch(/secret|skout|found_via/);
  });

  it("records which rows and columns were asked for, in order, and no cell contents", async () => {
    const u = await user();
    const b = await book(u, [{ Name: "Confidential Person", Score: 4242 }]);
    const [name, score] = b.col as [string, string];
    const made = await exported(u, b.id, { scope: "filtered", columnIds: [score, name], search: "Confidential" });
    await download(u, b.id, made.id);
    const records = await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, b.id), eq(auditLogs.action, "workbook.export"))).orderBy(asc(auditLogs.createdAt));
    expect(records.map((r) => r.afterState)).toEqual([
      { exportId: made.id, format: "csv", destination: "download", status: "started", rows: 1, scope: "filtered", columnIds: [score, name] },
      { exportId: made.id, format: "csv", destination: "download", status: "completed", rows: 1, scope: "filtered", columnIds: [score, name] },
    ]);
    expect(records.map((r) => [r.workspaceId, r.actorId, r.createdAt instanceof Date])).toEqual([[u.workspaceId, u.userId, true], [u.workspaceId, u.userId, true]]);
    expect(JSON.stringify(records)).not.toMatch(/Confidential|4242/);
  });

  it("records a download that broke off, and the one that then finished", async () => {
    const u = await user();
    const b = await book(u, [{ Name: "Ada" }]);
    const made = await exported(u, b.id, { scope: "all", columnIds: [b.col[0]] });
    const actor = { workspaceId: u.workspaceId, userId: u.userId };
    const { body } = await openExport(db, null, actor, b.id, made.id);
    for await (const _chunk of body) break; // the person leaves after the first piece
    await vi.waitFor(async () => expect((await activity(b.id)).map((a) => a.status)).toEqual(["started", "cancelled"]));
    await download(u, b.id, made.id);
    await download(u, b.id, made.id);
    expect((await activity(b.id)).map((a) => a.status)).toEqual(["started", "cancelled", "completed"]);
  });

  it("records a download whose connection closes part-way as cancelled", async () => {
    const u = await user();
    const b = await book(u, [], ["Name"]);
    await sql`insert into workbook_rows (workbook_id, position, source) select ${b.id}, g, '{"type":"manual"}' from generate_series(1, ${EMAIL_ABOVE}) g`;
    await sql`insert into workbook_cells (workbook_id, row_id, column_id, value, state) select r.workbook_id, r.id, ${b.col[0]!}, to_jsonb(repeat('x', 2000)), 'found' from workbook_rows r where r.workbook_id = ${b.id}`;
    await sql`update workbooks set row_count = ${EMAIL_ABOVE} where id = ${b.id}`;
    const made = await exported(u, b.id, { scope: "all", columnIds: [b.col[0]] });
    const server = await buildApp(config);
    try {
      const address = await server.listen({ port: 0, host: "127.0.0.1" });
      // One connection of its own, closed after the first piece. A pooled client (fetch) may open another, which keeps
      // the server from closing.
      await new Promise<void>((resolve, reject) => {
        const request = http.get(`${address}/api/v1/workbooks-v2/${b.id}/exports/${made.id}/download`, { headers: u.headers, agent: false }, (res) => {
          if (res.statusCode !== 200) return reject(new Error(`download answered ${res.statusCode}`));
          res.once("data", () => {
            request.destroy();
            resolve();
          });
        });
        request.once("error", reject);
      });
      await vi.waitFor(async () => expect((await activity(b.id)).map((a) => a.status)).toEqual(["started", "cancelled"]), { timeout: 10_000 });
    } finally {
      server.server.closeAllConnections();
      await server.close();
    }
  }, 30_000);

  it("refuses, before sending anything, a download whose rows or columns are no longer right", async () => {
    const u = await user();
    const b = await book(u, [{ Name: "Ada" }]);
    const made = await exported(u, b.id, { scope: "all", columnIds: [b.col[1]] });
    await sql`insert into workbook_rows (workbook_id, position, source) select ${b.id}, g, '{"type":"manual"}' from generate_series(100, ${100 + EMAIL_ABOVE}) g`;
    await sql`update workbooks set row_count = ${EMAIL_ABOVE + 2} where id = ${b.id}`;
    expect((await download(u, b.id, made.id)).json().code).toBe("EXPORT_OUTGROWN");
    await db.delete(workbookCells).where(eq(workbookCells.columnId, b.col[1]!));
    await db.delete(workbookColumns).where(eq(workbookColumns.id, b.col[1]!));
    const gone = await download(u, b.id, made.id);
    expect([gone.statusCode, gone.json().code]).toEqual([422, "UNKNOWN_COLUMN"]);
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

  describe("a person erased while exports exist (SEC-8)", () => {
    const email = "erase.me@acme.com";
    /** Its own workspace and workbook: erasing someone changes both. */
    async function bigBook() {
      const u = await user();
      const b = await book(u, [], ["Name"]);
      await sql`insert into workbook_rows (workbook_id, position, source) select ${b.id}, g, '{"type":"manual"}' from generate_series(1, 10002) g`;
      await sql`insert into workbook_cells (workbook_id, row_id, column_id, value, state) select r.workbook_id, r.id, ${b.col[0]!}, to_jsonb(case when r.position = 1 then ${email}::text else 'p' || r.position end), 'found' from workbook_rows r where r.workbook_id = ${b.id}`;
      await sql`update workbooks set row_count = 10002 where id = ${b.id}`;
      const [request] = await db.insert(dataSubjectRequests).values({ workspaceId: u.workspaceId, requestType: "erasure", subjectEmail: email }).returning();
      const erase = () => buildDsarService(db)!.updateStatus(u.workspaceId, request!.id, "completed", undefined, { storage: importStorage(config), userId: u.userId, requestId: "erase-test" });
      return { u, b, erase, start: () => exported(u, b.id, { scope: "all", columnIds: [b.col[0]] }) };
    }
    const stored = async (workspaceId: string, exportId: string) => {
      const found = await importStorage(config)!.open(`workbook-exports/${workspaceId}/${exportId}.csv`);
      found?.destroy();
      return found !== null;
    };

    it("keeps no file from an export that was being written", async () => {
      const { u, b, erase, start } = await bigBook();
      const made = await start();
      mail.sent.length = 0;
      let erased: unknown;
      // The first thousand rows, the person among them, are already in the file when the erasure completes.
      await runExportJob(db, config, importStorage(config)!, made.id, true, async () => {
        erased ??= await erase();
      });
      expect(erased).toMatchObject({ status: "completed", erasure: { exportsStopped: 1 } });
      expect(await stored(u.workspaceId, made.id)).toBe(false);
      expect((await call(u, "GET", `/${b.id}/exports/${made.id}`)).json().data).toMatchObject({ status: "failed", error: expect.stringContaining("erased") });
      expect(mail.sent).toEqual([]);
      expect((await download(u, b.id, made.id)).json().code).toBe("EXPORT_NOT_READY");
      // Exporting again works, and holds nothing of the person.
      const next = await start();
      await runExportJob(db, config, importStorage(config)!, next.id, true);
      const file = await download(u, b.id, next.id);
      expect(file.statusCode).toBe(200);
      expect(file.body).not.toContain(email);
    }, 90_000);

    it("removes a file that was finished between the first look and the erasure being saved", async () => {
      const { u, erase, start } = await bigBook();
      const made = await start();
      const real = importStorage(config)!;
      const subject = await erasureSubject(db, u.workspaceId, { email });
      // The first look finds nothing, as the export has not been written yet; it is written before the second.
      await eraseFromImportFiles(db, real, u.workspaceId, subject);
      await runExportJob(db, config, real, made.id, true);
      expect(await stored(u.workspaceId, made.id)).toBe(true);
      expect(await eraseFromExportsAfter(db, real, u.workspaceId, subject)).toEqual({ exportsStopped: 0, exportsRemoved: 1 });
      expect(await stored(u.workspaceId, made.id)).toBe(false);
      expect((await erase()).status).toBe("completed");
    }, 90_000);

    it("leaves another workspace's exports being written alone", async () => {
      const mine = await bigBook();
      const theirs = await bigBook();
      const other = await theirs.start();
      await db.update(workbookExports).set({ status: "processing" }).where(eq(workbookExports.id, other.id));
      expect(await mine.erase()).toMatchObject({ erasure: { exportsStopped: 0 } });
      const [row] = await db.select().from(workbookExports).where(eq(workbookExports.id, other.id));
      expect(row!.status).toBe("processing");
      await db.update(workbookExports).set({ status: "cancelled" }).where(eq(workbookExports.id, other.id));
    }, 90_000);
  });

  describe("what an erasure must not leave behind in stored exports (SEC-8)", () => {
    const email = "gone.person@acme.com";
    /** A finished stored export, of the chosen columns only, of a workbook holding the person and one other. */
    async function storedExport(columns: string[]) {
      const u = await user();
      const b = await book(u, [{ Name: "Grace Gone", Email: email }, { Name: "Bo Stays", Email: "bo@acme.com" }], ["Name", "Email"]);
      const chosen = columns.map((c) => b.col[["Name", "Email"].indexOf(c)]!);
      const made = await exported(u, b.id, { scope: "all", columnIds: chosen });
      await db.update(workbookExports).set({ delivery: "email", status: "queued" }).where(eq(workbookExports.id, made.id));
      const key = `workbook-exports/${u.workspaceId}/${made.id}.csv`;
      const real = importStorage(config)!;
      const held = async () => {
        const found = await real.open(key);
        found?.destroy();
        return found !== null;
      };
      const [request] = await db.insert(dataSubjectRequests).values({ workspaceId: u.workspaceId, requestType: "erasure", subjectEmail: email }).returning();
      const erase = (storage = real) => buildDsarService(db)!.updateStatus(u.workspaceId, request!.id, "completed", undefined, { storage, userId: u.userId, requestId: "erase-left" });
      return { u, b, made, key, real, held, erase };
    }

    it("removes a file that holds the person without any column that identifies them", async () => {
      const x = await storedExport(["Name"]);
      await runExportJob(db, config, x.real, x.made.id, true);
      expect(await x.held()).toBe(true);
      await x.erase();
      expect(await x.held()).toBe(false);
      expect((await download(x.u, x.b.id, x.made.id)).statusCode).not.toBe(200);
      expect((await call(x.u, "GET", `/${x.b.id}/exports/${x.made.id}`)).json().data).toMatchObject({ status: "failed", error: expect.stringContaining("erased") });
    });

    it("leaves a workbook the person was never in alone", async () => {
      const x = await storedExport(["Name"]);
      const other = await book(x.u, [{ Name: "Cy Elsewhere" }], ["Name"]);
      const kept = await exported(x.u, other.id, { scope: "all", columnIds: other.col });
      await db.update(workbookExports).set({ delivery: "email", status: "queued" }).where(eq(workbookExports.id, kept.id));
      await runExportJob(db, config, x.real, kept.id, true);
      await x.erase();
      expect((await download(x.u, other.id, kept.id)).statusCode).toBe(200);
    });

    it("refuses downloads at once when the file cannot be deleted, and removes it on a later sweep", async () => {
      const x = await storedExport(["Name", "Email"]);
      await runExportJob(db, config, x.real, x.made.id, true);
      const stuck = { ...x.real, remove: async () => Promise.reject(new Error("storage is down")), purge: async () => Promise.reject(new Error("storage is down")) };
      // The erasure is not reported complete while a copy remains.
      await expect(x.erase(stuck)).rejects.toThrow();
      expect(await x.held()).toBe(true);
      expect((await download(x.u, x.b.id, x.made.id)).statusCode).not.toBe(200);
      await db.update(workbookExports).set({ updatedAt: new Date(Date.now() - STALE_MS - 1_000) }).where(eq(workbookExports.id, x.made.id));
      await sweepExports(db, config, x.real);
      expect(await x.held()).toBe(false);
    });

    it("can still find a file stored by a job that died before saying so", async () => {
      const x = await storedExport(["Name", "Email"]);
      const dies = { ...x.real, put: async (key: string, file: string) => { await x.real.put(key, file); throw new Error("the process died"); } };
      await expect(runExportJob(db, config, dies, x.made.id, false)).rejects.toThrow();
      expect(await x.held()).toBe(true);
      await x.erase();
      expect(await x.held()).toBe(false);
    });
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
    // Each test starts with nothing in progress, so that asking again makes a new export.
    beforeEach(async () => {
      await db.update(workbookExports).set({ status: "cancelled" }).where(and(eq(workbookExports.workbookId, b.id), inArray(workbookExports.status, ["queued", "processing"])));
    });
    const notes = (exportId: string) => db.select().from(notifications).where(and(eq(notifications.userId, u.userId), eq(notifications.entityId, `${b.id}:${exportId}`)));
    const stored = async (exportId: string) => {
      const found = await importStorage(config)!.open(`workbook-exports/${u.workspaceId}/${exportId}.csv`);
      found?.destroy();
      return found !== null;
    };
    const cancel = (id: string, who: User = u) => call(who, "POST", `/${b.id}/exports/${id}/cancel`);

    it("is written a thousand rows at a time", async () => {
      const sizes: number[] = [];
      for await (const chunk of csvChunks(db, b.id, { scope: "all", columnIds: [b.col[0]!] })) sizes.push(chunk.split("\r\n").length - 1);
      expect(sizes).toEqual([1, ...Array.from({ length: 10 }, () => 1_000), 1]);
    });

    it("answers a repeated request with the export already being prepared", async () => {
      const [first, second] = await Promise.all([large(), large()]);
      expect(second.id).toBe(first.id);
      expect(queued).toEqual([first.id]);
      expect((await exported(u, b.id, { scope: "all", columnIds: [b.col[0]], sort: [{ field: "position", direction: "desc" }] })).id).not.toBe(first.id);
    });

    it("tells the person in the app, once, when it is ready or has failed", async () => {
      const made = await large();
      await runExportJob(db, config, importStorage(config)!, made.id, true);
      await runExportJob(db, config, importStorage(config)!, made.id, true);
      expect(await notes(made.id)).toEqual([expect.objectContaining({ type: NOTIFICATION_TYPE, workspaceId: u.workspaceId, entityType: "workbook_export", title: expect.stringContaining("Export ready"), body: expect.stringContaining("10,001 rows") })]);
      const second = await large();
      await runExportJob(db, config, { ...importStorage(config)!, put: async () => Promise.reject(new Error("gone")) }, second.id, true);
      expect(await notes(second.id)).toEqual([expect.objectContaining({ title: expect.stringContaining("Export failed"), body: "The file could not be prepared." })]);
    });

    it("can be cancelled before it starts, making and sending nothing", async () => {
      const made = await large();
      expect((await cancel(made.id)).json().data.status).toBe("cancelled");
      expect((await cancel(made.id)).statusCode).toBe(200);
      await runExportJob(db, config, importStorage(config)!, made.id, true);
      expect([await stored(made.id), mail.sent.length, await notes(made.id)]).toEqual([false, 0, []]);
      expect((await download(u, b.id, made.id)).json().code).toBe("EXPORT_NOT_READY");
      expect((await activity(b.id)).slice(-2).map((a) => a.status)).toEqual(["started", "cancelled"]);
    });

    it("stops, keeping no file, when cancelled while the file is being stored", async () => {
      const made = await large();
      const real = importStorage(config)!;
      let temporary = "";
      await runExportJob(db, config, { ...real, put: async (key, file) => ((temporary = file), await cancel(made.id), real.put(key, file)) }, made.id, true);
      expect([(await read(made.id)).status, await stored(made.id), mail.sent.length]).toEqual(["cancelled", false, 0]);
      await expect(stat(temporary)).rejects.toThrow();
    });

    it("stops writing at the next piece when cancelled part-way", async () => {
      const made = await large();
      const seen: number[] = [];
      let puts = 0;
      await runExportJob(db, config, { ...importStorage(config)!, put: async () => void (puts += 1) }, made.id, true, async (done) => {
        seen.push(done);
        if (done === 2_000) await cancel(made.id);
      });
      expect(seen).toEqual([1_000, 2_000]);
      expect([(await read(made.id)).status, puts, mail.sent.length]).toEqual(["cancelled", 0, 0]);
    });

    it("cannot be cancelled once finished", async () => {
      const made = await large();
      await runExportJob(db, config, importStorage(config)!, made.id, true);
      const res = await cancel(made.id);
      expect([res.statusCode, res.json().code]).toEqual([409, "EXPORT_FINISHED"]);
      expect((await read(made.id)).status).toBe("ready");
    });

    it("finishes telling the person when an earlier attempt died after storing the file", async () => {
      const made = await large();
      await db.update(workbookExports).set({ status: "ready", fileKey: "workbook-exports/none.csv", emailed: null, rowsDone: made.rows }).where(eq(workbookExports.id, made.id));
      await runExportJob(db, config, importStorage(config)!, made.id, true);
      await runExportJob(db, config, importStorage(config)!, made.id, true);
      expect(mail.sent).toHaveLength(1);
      expect(await notes(made.id)).toHaveLength(1);
      expect((await activity(b.id)).slice(-1)[0]!.status).toBe("completed");
    });

    it("is tidied up: interrupted ones are reported, and files removed when downloads end", async () => {
      const done = await large();
      await runExportJob(db, config, importStorage(config)!, done.id, true);
      const left = await large();
      await db.update(workbookExports).set({ updatedAt: new Date(Date.now() - STALE_MS - 1_000) }).where(eq(workbookExports.id, left.id));
      await sweepExports(db, config, importStorage(config)!);
      expect([(await read(left.id)).status, await stored(done.id)]).toEqual(["failed", true]);
      expect(await notes(left.id)).toHaveLength(1);
      await db.update(workbookExports).set({ createdAt: new Date(Date.now() - (EXPORT_DAYS + 1) * 86_400_000) }).where(eq(workbookExports.id, done.id));
      await sweepExports(db, config, importStorage(config)!);
      expect(await stored(done.id)).toBe(false);
      expect((await download(u, b.id, done.id)).json().code).toBe("EXPORT_EXPIRED");
    });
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
      expect(res.body).toContain("nothing was started");
    });

    it("is accepted and queued inside the five-second target, with acceptance, processing and email timed apart", async () => {
      const record = vi.spyOn(exportTimings, "record");
      try {
        const started = Date.now();
        const made = await large();
        expect(Date.now() - started).toBeLessThan(EXPORT_ACCEPT_TARGET_MS);
        expect(made.status).toBe("queued");
        // Accepting made no file and sent nothing: both are the worker's, later.
        expect([await stored(made.id), mail.sent.length]).toEqual([false, 0]);
        expect(record.mock.calls).toEqual([["accepted", expect.objectContaining({ exportId: made.id, delivery: "email", rows: 10_001, acceptMs: expect.any(Number) })]]);
        await runExportJob(db, config, importStorage(config)!, made.id, true);
        expect(record.mock.calls.slice(1)).toEqual([
          ["processed", expect.objectContaining({ exportId: made.id, rows: 10_001, waitedMs: expect.any(Number), processingMs: expect.any(Number) })],
          ["emailed", expect.objectContaining({ exportId: made.id, sent: true, emailMs: expect.any(Number), sinceRequestMs: expect.any(Number) })],
        ]);
      } finally {
        record.mockRestore();
      }
    });

    it("says nothing will be emailed when queuing fails, and can be asked again with the same key", async () => {
      const ask = () =>
        app.inject({ method: "POST", url: `/api/v1/workbooks-v2/${b.id}/exports`, headers: { ...u.headers, "idempotency-key": `export-retry-${suffix}` }, remoteAddress: "10.250.0.1", payload: { scope: "all", columnIds: [b.col[0]] } });
      useWorkbookExportQueue({ ready: async () => true, enqueue: async () => Promise.reject(new Error("redis password hunter2")) });
      let refused;
      try {
        refused = await ask();
      } finally {
        useWorkbookExportQueue({ ready: async () => queueUp, enqueue: async (job) => void queued.push(job.exportId) });
      }
      expect([refused.statusCode, refused.json().code]).toEqual([503, "EXPORTS_UNAVAILABLE"]);
      expect(refused.body).toContain("nothing will be emailed");
      expect(refused.body).not.toContain("hunter2");
      const again = await ask();
      expect(again.statusCode, again.body).toBe(201);
      expect(again.json().data.status).toBe("queued");
      expect(queued).toEqual([again.json().data.id]);
    });

    // A queue that answers whether it is there, then never answers the job: the slowest way to fail.
    it.skipIf(!base.REDIS_URL)("answers inside the five-second target when the real queue stops answering", async () => {
      const real = new URL(base.REDIS_URL!);
      const sockets = new Set<net.Socket>();
      const proxy = net.createServer((client) => {
        const upstream = net.connect(Number(real.port || 6379), real.hostname);
        let silent = false;
        for (const socket of [client, upstream]) {
          sockets.add(socket);
          socket.on("error", () => {});
        }
        client.on("data", (data) => {
          silent ||= /\r\nevalsha\r\n|\r\neval\r\n/i.test(data.toString("latin1"));
          if (!silent) upstream.write(data);
        });
        upstream.pipe(client);
      });
      await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      const url = new URL(base.REDIS_URL!);
      url.hostname = "127.0.0.1";
      url.port = String((proxy.address() as net.AddressInfo).port);
      useWorkbookExportQueue(null);
      await closeWorkbookExportQueue();
      try {
        const queue = workbookExportQueue({ ...config, REDIS_URL: url.toString() });
        expect(await queue.ready()).toBe(true);
        const started = Date.now();
        await expect(createExport(db, { queue, storage: importStorage(config) }, { workspaceId: u.workspaceId, userId: u.userId }, b.id, { scope: "all", columnIds: [b.col[0]!] })).rejects.toMatchObject({ code: "EXPORTS_UNAVAILABLE" });
        expect(Date.now() - started).toBeLessThan(EXPORT_ACCEPT_TARGET_MS);
      } finally {
        const closing = closeWorkbookExportQueue().catch(() => {});
        for (const socket of sockets) socket.destroy();
        proxy.close();
        await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 2_000))]);
        useWorkbookExportQueue({ ready: async () => queueUp, enqueue: async (job) => void queued.push(job.exportId) });
      }
    }, 30_000);
  });
});
