import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, inArray, like, isNull } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { loadEnv, type Env } from "../config/env.js";
import { buildApp } from "../app.js";
import { createWorkspaceToolRunner } from "../services/ai-workspace-tools.service.js";
import { erasureSubject, eraseFromImportFiles, eraseFromWorkbooks } from "../services/workbook-erasure.service.js";
import { importStorage } from "../services/workbook-import-storage.js";
import { formulaLimits, refreshFormulas } from "../services/workbook-formulas.service.js";
import { useWorkbookV2RunQueue } from "../workers/workbook-run.queue.js";

const queue = vi.hoisted(() => ({ down: false }));
vi.mock("../workers/workbook-run.queue.js", async (original) => ({
  ...(await original<typeof import("../workers/workbook-run.queue.js")>()),
  enqueueWorkbookRunJob: async () => {
    if (queue.down) throw new Error("the queue did not answer in time");
  },
}));

/** WB2-112: a regression test for each finding of the security review. */
const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);

describe.skipIf(!hasDatabase)("Workbooks security review findings", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = Math.random().toString(36).slice(2, 10);
  let n = 0;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let config: Env;
  let dir: string;
  const previousDir = process.env.WORKBOOK_IMPORTS_LOCAL_DIR;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "wb2-findings-"));
    process.env.WORKBOOK_IMPORTS_LOCAL_DIR = dir;
    config = { ...base, CLERK_SECRET_KEY: undefined, LOG_LEVEL: "fatal", OPENSEARCH_URL: undefined, EXPORTS_BUCKET: undefined, EARLY_ACCESS_GATE_ENABLED: "true", RATE_LIMIT_MAX: 100_000 };
    app = await buildApp(config);
    useWorkbookV2RunQueue({ ready: async () => true, enqueue: async () => {} });
  });
  afterAll(async () => {
    useWorkbookV2RunQueue(null);
    await app.close();
    await sql.end();
    if (previousDir === undefined) delete process.env.WORKBOOK_IMPORTS_LOCAL_DIR;
    else process.env.WORKBOOK_IMPORTS_LOCAL_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  });

  async function user(v2 = false) {
    const email = `wb2-find-${suffix}-${++n}@test.com`;
    await app.inject({ method: "GET", url: "/api/v1/me", headers: { "x-stub-user-email": email } });
    const [u] = await db.select().from(schema.users).where(eq(schema.users.email, email));
    const [m] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, u!.id));
    await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, m!.workspaceId));
    if (v2) await db.insert(schema.entitlements).values({ workspaceId: m!.workspaceId, key: "feature.workbooks_v2", value: true, source: "test" });
    invalidateWorkspaceAccess(m!.workspaceId);
    return { userId: u!.id, workspaceId: m!.workspaceId, headers: { "x-stub-user-email": email } };
  }
  type User = Awaited<ReturnType<typeof user>>;
  const call = (u: User, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) => app.inject({ method, url: `/api/v1${url}`, headers: u.headers, ...(payload ? { payload } : {}) });

  async function oldWorkbook(u: User) {
    const [book] = await db.insert(schema.enrichmentWorkbooks).values({ workspaceId: u.workspaceId, name: "Old", fields: ["email"] }).returning();
    const [list] = await db.insert(schema.lists).values({ workspaceId: u.workspaceId, name: "List" }).returning();
    await db.insert(schema.listMembers).values({ listId: list!.id, prospectId: `p-${suffix}-${n}` });
    await db.insert(schema.creditBalances).values({ workspaceId: u.workspaceId, balance: 100 }).onConflictDoUpdate({ target: schema.creditBalances.workspaceId, set: { balance: 100 } });
    return { id: book!.id, listId: list!.id };
  }
  const audit = (workspaceId: string, prefix: string) => db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.workspaceId, workspaceId), like(schema.auditLogs.action, `${prefix}%`)));

  it("lets members who manage enrichment use old workbooks, and records each change and run", async () => {
    const u = await user();
    const f = await oldWorkbook(u);
    await db.update(schema.workspaceMembers).set({ role: "member" }).where(eq(schema.workspaceMembers.userId, u.userId));
    expect((await call(u, "PATCH", `/workbooks/${f.id}`, { name: "New name" })).statusCode).toBe(200);
    expect((await call(u, "POST", `/workbooks/${f.id}/runs`, { listId: f.listId, mode: "sample" })).statusCode).toBe(201);
    const records = await audit(u.workspaceId, "legacy_workbook.change_requested");
    expect(records.map((r) => [r.actorId, (r.afterState as { route: string }).route]).sort()).toEqual([
      [u.userId, "/api/v1/workbooks/:id"],
      [u.userId, "/api/v1/workbooks/:id/runs"],
    ]);
  });

  /** M5: old runs spend credits, so they need `enrichment.run`, as runs do in Workbooks V2 (WB-2). */
  it("lets a member without the run permission read and edit old workbooks, but spend nothing through them", async () => {
    const u = await user();
    const f = await oldWorkbook(u);
    const [run] = await db.insert(schema.enrichmentWorkbookRuns).values({ workbookId: f.id, workspaceId: u.workspaceId, listId: f.listId, mode: "sample", targetProspectIds: ["p"], status: "paused", failedRows: 1 }).returning();
    const [member] = await db.select().from(schema.roles).where(and(eq(schema.roles.key, "member"), isNull(schema.roles.workspaceId)));
    await db.update(schema.workspaceMembers).set({ role: "member" }).where(eq(schema.workspaceMembers.userId, u.userId));
    await db.delete(schema.workspaceMemberRoles).where(eq(schema.workspaceMemberRoles.userId, u.userId));
    await db.insert(schema.workspaceMemberRoles).values({ workspaceId: u.workspaceId, userId: u.userId, roleId: member!.id });
    invalidateWorkspaceAccess(u.workspaceId);
    const runs = () => db.select().from(schema.enrichmentWorkbookRuns).where(eq(schema.enrichmentWorkbookRuns.workbookId, f.id));
    const before = await runs();
    for (const url of [`/workbooks/${f.id}`, `/workbooks/${f.id}/runs`, `/workbooks/${f.id}/runs/${run!.id}/rows`]) expect((await call(u, "GET", url)).statusCode, url).toBe(200);
    expect((await call(u, "PATCH", `/workbooks/${f.id}`, { name: "Edited" })).statusCode).toBe(200);
    for (const [url, body] of [
      [`/workbooks/${f.id}/runs`, { listId: f.listId, mode: "sample" }],
      [`/workbooks/${f.id}/runs/${run!.id}/resume`, {}],
      [`/workbooks/${f.id}/runs/${run!.id}/rerun-failed`, {}],
    ] as const) expect((await call(u, "POST", url, body)).statusCode, url).toBe(403);
    // The assistant shows a preview first; confirmed, it still has only the person's permissions.
    const tools = createWorkspaceToolRunner(db, config, u.workspaceId, false, "skout", u.userId);
    expect(JSON.parse(await tools.run("start_enrichment_run", { workbookId: f.id, listId: f.listId, mode: "sample" }))).toMatchObject({ requiresConfirmation: true });
    const confirmed = await tools.confirmPreview(tools.getPendingToolPreview()!.previewId!);
    expect(confirmed.ok && JSON.parse(confirmed.output)).toMatchObject({ error: "permission_denied" });
    expect(await runs()).toEqual(before);
    expect(await db.select().from(schema.creditTransactions).where(and(eq(schema.creditTransactions.workspaceId, u.workspaceId), eq(schema.creditTransactions.kind, "consume")))).toEqual([]);
    // Stopping a run spends nothing, so it needs no more than before.
    await db.update(schema.enrichmentWorkbookRuns).set({ status: "running" }).where(eq(schema.enrichmentWorkbookRuns.id, run!.id));
    expect((await call(u, "POST", `/workbooks/${f.id}/runs/${run!.id}/pause`, {})).statusCode).toBe(200);
  });

  it("gives the assistant no more permission than the person using it", async () => {
    const u = await user();
    const f = await oldWorkbook(u);
    await db.delete(schema.workspaceMemberRoles).where(eq(schema.workspaceMemberRoles.userId, u.userId));
    invalidateWorkspaceAccess(u.workspaceId);
    const tools = createWorkspaceToolRunner(db, config, u.workspaceId, false, "skout", u.userId);
    // R2: the run needs the person's confirmation; even then the assistant has only their permissions.
    expect(JSON.parse(await tools.run("start_enrichment_run", { workbookId: f.id, listId: f.listId, mode: "sample" }))).toMatchObject({ requiresConfirmation: true });
    const confirmed = await tools.confirmPreview(tools.getPendingToolPreview()!.previewId!);
    expect(confirmed.ok && JSON.parse(confirmed.output)).toMatchObject({ error: "permission_denied" });
    expect(await db.select().from(schema.enrichmentWorkbookRuns).where(eq(schema.enrichmentWorkbookRuns.workbookId, f.id))).toEqual([]);
  });

  it("answers at once when an old run can't be queued, ending the run", async () => {
    const u = await user();
    const f = await oldWorkbook(u);
    queue.down = true;
    try {
      expect((await call(u, "POST", `/workbooks/${f.id}/runs`, { listId: f.listId, mode: "sample" })).statusCode).toBe(503);
    } finally {
      queue.down = false;
    }
    const [run] = await db.select().from(schema.enrichmentWorkbookRuns).where(eq(schema.enrichmentWorkbookRuns.workbookId, f.id));
    expect(run).toMatchObject({ status: "failed", errorMessage: "queue_unavailable" });
  });

  it("records who paused and resumed a run", async () => {
    const u = await user(true);
    const id = (await call(u, "POST", "/workbooks-v2", { name: "Runs" })).json().data.id as string;
    const columnId = (await call(u, "POST", `/workbooks-v2/${id}/columns`, { name: "In", type: "input", config: {} })).json().data.id as string;
    // A run that spends nothing, so it can be resumed without a credit system.
    const [run] = await db.insert(schema.workbookRuns).values({ workbookId: id, columnId, scope: "all", status: "running", settings: { kind: "ai", operation: "ai", mapping: {} }, startedBy: u.userId }).returning();
    expect((await call(u, "POST", `/workbooks-v2/${id}/runs/${run!.id}/pause`, {})).statusCode).toBe(200);
    expect((await call(u, "POST", `/workbooks-v2/${id}/runs/${run!.id}/resume`, {})).statusCode).toBe(200);
    const records = await audit(u.workspaceId, "workbook.run.");
    expect(records.map((r) => [r.action, r.actorId]).sort()).toEqual([["workbook.run.paused", u.userId], ["workbook.run.resumed", u.userId]]);
  });

  it("erases a person from old workbooks, unfinished runs and export files too", async () => {
    const u = await user(true);
    const email = `erase-${suffix}@subject.example`;
    const other = `keep-${suffix}@subject.example`;
    const [gone, kept] = [`gone-${suffix}`, `kept-${suffix}`];
    await db.insert(schema.prospectActivations).values([
      { workspaceId: u.workspaceId, prospectId: gone, companyId: "c", snapshot: { fullName: "Erase Me", email } },
      { workspaceId: u.workspaceId, prospectId: kept, companyId: "c", snapshot: { fullName: "Keep Me", email: other } },
    ]);
    const f = await oldWorkbook(u);
    const [batch] = await db.insert(schema.enrichmentBatches).values({ workspaceId: u.workspaceId, listId: f.listId }).returning();
    const [oldRun] = await db.insert(schema.enrichmentWorkbookRuns).values({ workbookId: f.id, workspaceId: u.workspaceId, listId: f.listId, mode: "sample", batchId: batch!.id, targetProspectIds: [gone, kept], status: "completed" }).returning();
    for (const [prospectId, address] of [[gone, email], [kept, other]] as const) {
      const [job] = await db.insert(schema.enrichmentJobs).values({ workspaceId: u.workspaceId, prospectId, batchId: batch!.id, status: "completed" }).returning();
      await db.insert(schema.enrichmentResults).values({ workspaceId: u.workspaceId, enrichmentJobId: job!.id, prospectId, fieldName: "email", fieldValue: address, sourceProvider: "x" });
    }
    const [column] = await db.insert(schema.workbookColumnDefinitions).values({ workspaceId: u.workspaceId, workbookId: f.id, key: "k", label: "K", columnType: "ai_research", config: { promptTemplate: "x" } }).returning();
    await db.insert(schema.workbookColumnValues).values([
      { workspaceId: u.workspaceId, workbookRunId: oldRun!.id, columnDefinitionId: column!.id, prospectId: gone, status: "succeeded", value: "About Erase Me" },
      // About someone else, but quoting the address.
      { workspaceId: u.workspaceId, workbookRunId: oldRun!.id, columnDefinitionId: column!.id, prospectId: kept, status: "succeeded", value: `Reports to ${email}` },
    ]);

    const id = (await call(u, "POST", "/workbooks-v2", { name: "New" })).json().data.id as string;
    const columnId = (await call(u, "POST", `/workbooks-v2/${id}/columns`, { name: "Email", type: "input", config: { dataType: "email" } })).json().data.id as string;
    const rows = (await call(u, "POST", `/workbooks-v2/${id}/rows/bulk`, { rows: [{ cells: { [columnId]: email } }, { cells: { [columnId]: other } }] })).json().data.rows as Array<{ id: number }>;
    const run = async (status: string) => (await db.insert(schema.workbookRuns).values({ workbookId: id, columnId, scope: "all", status }).returning())[0]!.id;
    const [cancelled, paused] = [await run("cancelled"), await run("paused")];
    await db.insert(schema.workbookRunRows).values([
      { runId: cancelled, rowId: rows[0]!.id, seq: 0, plannedAs: "run", status: "answered", result: { answer: { value: email } } },
      { runId: paused, rowId: rows[0]!.id, seq: 0, plannedAs: "reuse", status: "pending", result: { value: email } },
      { runId: paused, rowId: rows[1]!.id, seq: 1, plannedAs: "run", status: "answered", result: { answer: { value: `cc ${email}` } } },
    ]);
    const storage = importStorage(config)!;
    const file = path.join(dir, "export.csv");
    const exportOf = async (name: string, text: string, workbookId = id) => {
      await writeFile(file, text);
      const key = `workbook-exports/${u.workspaceId}/${name}.csv`;
      await storage.put(key, file);
      const [made] = await db.insert(schema.workbookExports).values({ workbookId, createdBy: u.userId, status: "ready", delivery: "email", request: {}, rowsTotal: 1, fileKey: key }).returning();
      return { id: made!.id, key };
    };
    const holding = await exportOf("holding", `"Email"\r\n"${email}"\r\n`);
    // Of the same workbook, without a line naming them: it may still be about them (WB2-090), so it goes too.
    const unnamed = await exportOf("unnamed", `"Name"\r\n"Erase Me"\r\n`);
    const elsewhere = (await call(u, "POST", "/workbooks-v2", { name: "Elsewhere" })).json().data.id as string;
    const clean = await exportOf("clean", `"Email"\r\n"${other}"\r\n`, elsewhere);

    const subject = await erasureSubject(db, u.workspaceId, { email });
    const files = await eraseFromImportFiles(db, storage, u.workspaceId, subject);
    const removed = await db.transaction(async (tx) => eraseFromWorkbooks(tx as never, { workspaceId: u.workspaceId, userId: u.userId }, subject));
    expect(files.exportsRemoved).toBe(2);
    expect(removed).toMatchObject({ rowsRemoved: 1, legacyResultsRemoved: 3 });

    const grid = await call(u, "GET", `/workbooks/${f.id}/runs/${oldRun!.id}/rows`);
    expect(grid.json().data.map((r: { prospectId: string }) => r.prospectId)).toEqual([kept]);
    expect(grid.body).not.toMatch(/Erase Me|erase-/);
    const [left] = await sql`
      select
        (select count(*)::int from workbook_column_values where workspace_id = ${u.workspaceId} and (prospect_id = ${gone} or value ilike ${`%${email}%`})) as values,
        (select count(*)::int from enrichment_results where workspace_id = ${u.workspaceId} and prospect_id = ${gone}) as results,
        (select count(*)::int from enrichment_results where workspace_id = ${u.workspaceId} and prospect_id = ${kept}) as kept,
        (select count(*)::int from workbook_run_rows where run_id in (${cancelled}, ${paused}) and result::text ilike ${`%${email}%`}) as held`;
    expect(left).toEqual({ values: 0, results: 0, kept: 1, held: 0 });
    // A row still to be delivered is looked up afresh; the erased row's turn will find it gone.
    const waiting = await db.select().from(schema.workbookRunRows).where(eq(schema.workbookRunRows.runId, paused));
    expect(waiting.map((r) => [r.status, r.plannedAs, r.result])).toEqual([["pending", "run", null], ["pending", "run", null]]);
    const exports = await db.select().from(schema.workbookExports).where(inArray(schema.workbookExports.id, [holding.id, unnamed.id, clean.id]));
    expect(Object.fromEntries(exports.map((e) => [e.id, e.fileKey]))).toEqual({ [holding.id]: null, [unnamed.id]: null, [clean.id]: clean.key });
    for (const gone of [holding, unnamed]) expect(await storage.open(gone.key)).toBeNull();
    // Doing it again finds nothing.
    const again = await db.transaction(async (tx) => eraseFromWorkbooks(tx as never, { workspaceId: u.workspaceId, userId: u.userId }, subject));
    expect(again).toMatchObject({ rowsRemoved: 0, legacyResultsRemoved: 0 });
  });

  it("keeps answering others while formulas are worked out, and stops a pattern that takes too long", async () => {
    const u = await user(true);
    const id = (await call(u, "POST", "/workbooks-v2", { name: "Slow" })).json().data.id as string;
    const source = (await call(u, "POST", `/workbooks-v2/${id}/columns`, { name: "Text", type: "input", config: {} })).json().data.id as string;
    const rows = Array.from({ length: 200 }, () => ({ cells: { [source]: "a".repeat(10_000) } }));
    expect((await call(u, "POST", `/workbooks-v2/${id}/rows/bulk`, { rows })).statusCode).toBe(201);
    const budget = formulaLimits.patternBudgetMs;
    formulaLimits.patternBudgetMs = 300;
    try {
      await db.insert(schema.workbookColumns).values([
        { workbookId: id, name: "Pattern", type: "formula", position: 1, config: { fn: "regex_extract", source: { columnId: source }, pattern: "(a|a|a|a|a|a|a|a)*(a|a|a|a|a|a|a|a)*(a|a|a|a)*b", ignoreCase: false, group: 0 } },
        { workbookId: id, name: "Upper", type: "formula", position: 2, config: { fn: "change_case", source: { columnId: source }, case: "upper" } },
      ]);
      let worst = 0;
      let last = performance.now();
      const beat = setInterval(() => {
        worst = Math.max(worst, performance.now() - last);
        last = performance.now();
      }, 5);
      const started = performance.now();
      await db.transaction(async (tx) => refreshFormulas(tx as never, id, "all"));
      const took = performance.now() - started;
      clearInterval(beat);
      // 200 rows of the pattern alone would be about 1.5 seconds.
      expect(took).toBeLessThan(1_500);
      expect(worst, "the longest time other work waited").toBeLessThan(500);
    } finally {
      formulaLimits.patternBudgetMs = budget;
    }
    const [counts] = await sql`
      select count(*) filter (where c.name = 'Pattern' and x.error_code = 'formula_pattern_too_complex')::int as stopped,
             count(*) filter (where c.name = 'Upper' and x.state = 'found')::int as upper
      from workbook_cells x join workbook_columns c on c.id = x.column_id where x.workbook_id = ${id}`;
    expect(counts).toEqual({ stopped: 200, upper: 200 });
  }, 60_000);
});
