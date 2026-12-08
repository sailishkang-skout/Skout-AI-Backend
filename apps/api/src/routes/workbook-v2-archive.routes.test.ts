import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql as dsql } from "drizzle-orm";
import { createDb, schema, type Db } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { loadEnv, type Env } from "../config/env.js";
import { buildApp } from "../app.js";
import { createWorkspaceToolRunner } from "../services/ai-workspace-tools.service.js";
import { CONVERSION_CHUNK, CONVERSION_STALE_MS, runConversionJob, sweepConversions } from "../services/legacy-workbook-conversion.service.js";
import { RetirementRefused, approveRetirement, assertRetirementApproved, retirementStatus, sixMonthsAfter } from "../services/legacy-workbook-retirement.service.js";
import { runWorkbookRunJob } from "../services/workbook-run.runner.js";
import { useLegacyConversionQueue } from "../workers/legacy-workbook-conversion.queue.js";
import { switchWorkbooksV2Off } from "../test/workbooks-v2-off.js";

/** WB2-100 to WB2-102: old workbooks become a read-only archive, are converted for free, and are removed only when allowed. */
const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);
const {
  users, workspaces, workspaceMembers, workspaceMemberRoles, entitlements, lists, listMembers, prospectActivations, dataSubjectRequests, creditBalances, creditTransactions, auditLogs,
  enrichmentWorkbooks, enrichmentWorkbookRuns, enrichmentBatches, enrichmentJobs, enrichmentResults, workbookColumnDefinitions, workbookColumnValues,
  workbooks, workbookColumns, workbookRows, workbookCells, workbookRuns, workbookLegacyConversions,
} = schema;

describe.skipIf(!hasDatabase)("Legacy workbook archive, conversion and retirement", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = Math.random().toString(36).slice(2, 10);
  let n = 0;
  let requests = 0;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let config: Env;
  const queued: string[] = [];
  let queueUp = true;

  beforeAll(async () => {
    config = { ...base, CLERK_SECRET_KEY: undefined, LOG_LEVEL: "fatal", OPENSEARCH_URL: undefined, EXPORTS_BUCKET: undefined, EARLY_ACCESS_GATE_ENABLED: "true", RATE_LIMIT_MAX: 100_000 };
    app = await buildApp(config);
    useLegacyConversionQueue({ ready: async () => queueUp, enqueue: async (job) => void queued.push(job.conversionId) });
  });
  afterAll(async () => {
    useLegacyConversionQueue(null);
    await app.close();
    await sql.end();
  });
  beforeEach(() => {
    queued.length = 0;
    queueUp = true;
  });

  async function user(v2 = true) {
    const email = `wb2-legacy-${suffix}-${++n}@test.com`;
    await app.inject({ method: "GET", url: "/api/v1/me", headers: { "x-stub-user-email": email } });
    const [u] = await db.select().from(users).where(eq(users.email, email));
    const [m] = await db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, u!.id));
    await db.update(workspaces).set({ accessStatus: "active" }).where(eq(workspaces.id, m!.workspaceId));
    const who = { email, userId: u!.id, workspaceId: m!.workspaceId, headers: { "x-stub-user-email": email } };
    await switchV2(who.workspaceId, v2);
    return who;
  }
  type User = Awaited<ReturnType<typeof user>>;

  async function switchV2(workspaceId: string, on: boolean) {
    if (!on) return switchWorkbooksV2Off(db, workspaceId);
    await db
      .insert(entitlements)
      .values({ workspaceId, key: "feature.workbooks_v2", value: on, source: "test" })
      .onConflictDoUpdate({ target: [entitlements.workspaceId, entitlements.key], set: { value: on } });
    invalidateWorkspaceAccess(workspaceId);
  }

  const call = (u: User, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, body?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: u.headers, remoteAddress: `10.${(requests += 1) >> 8}.${requests % 256}.7`, ...(body ? { payload: body } : {}) });

  const result = (field: string, more: Partial<typeof enrichmentResults.$inferInsert> = {}) => ({ fieldName: field, sourceProvider: "secret-managed-provider", ...more });

  /** An old workbook as customers have them: two runs over a list, every outcome, and derived and AI columns. */
  async function fixture(u: User) {
    const ws = u.workspaceId;
    const p = (name: string) => `${name}-${suffix}-${n}-${randomUUID().slice(0, 6)}`;
    const [ada, bo, cy, dee, gone, erased] = [p("ada"), p("bo"), p("cy"), p("dee"), p("gone"), p("erased")];
    const people: Array<[string, Record<string, unknown>]> = [
      [ada, { fullName: "Ada Byron", title: "CTO", companyName: "Engines Ltd", companyDomain: "engines.example", linkedinUrl: "https://www.linkedin.com/in/ada-byron", email: "ada@engines.example" }],
      [bo, { fullName: "Bo Chen", companyDomain: "bo.example" }],
      [cy, { fullName: "Cy Dent", title: "CEO", companyName: "Cy Co", companyDomain: "cy.example" }],
      [dee, { fullName: "Dee Fox", companyDomain: "dee.example" }],
      [gone, { fullName: "Gone From List", companyDomain: "gone.example" }],
      [erased, { fullName: "Erased Person", companyDomain: "erased.example", email: `erased-${erased}@erased.example` }],
    ];
    for (const [prospectId, snapshot] of people) await db.insert(prospectActivations).values({ workspaceId: ws, prospectId, companyId: `company-${prospectId}`, snapshot });
    const [list] = await db.insert(lists).values({ workspaceId: ws, name: "Targets" }).returning();
    for (const [i, prospectId] of [ada, bo, cy, dee, erased].entries()) await db.insert(listMembers).values({ listId: list!.id, prospectId, addedAt: new Date(Date.UTC(2026, 0, 1, 0, i)) });

    const [book] = await db.insert(enrichmentWorkbooks).values({ workspaceId: ws, name: "Q3 outbound", fields: ["company", "email", "validation", "phone"], emailQualityThreshold: "0.80", budgetCreditsPerRun: 500, status: "active" }).returning();
    const column = async (key: string, label: string, columnType: string, config: object, orderIndex: number) =>
      (await db.insert(workbookColumnDefinitions).values({ workspaceId: ws, workbookId: book!.id, key, label, columnType, config, orderIndex }).returning())[0]!.id;
    const contact = await column("contact", "Contact", "derived", { template: "{{fullName}} <{{email}}>" }, 0);
    const role = await column("role", "Role line", "derived", { template: "{{title}} at {{company}}" }, 1);
    const pitch = await column("pitch", "Pitch", "ai_research", { promptTemplate: "Write about {{company}} for {{fullName}} ({{email_status}}). Use {{contact}}." }, 2);

    const run = async (targets: string[], at: Date, status = "completed") => {
      const [batch] = await db.insert(enrichmentBatches).values({ workspaceId: ws, listId: list!.id, total: targets.length, status: "completed" }).returning();
      const [made] = await db.insert(enrichmentWorkbookRuns).values({ workbookId: book!.id, workspaceId: ws, listId: list!.id, mode: "scheduled", targetProspectIds: targets, batchId: batch!.id, status, totalRows: targets.length, queuedAt: at, creditsUsed: 4 }).returning();
      return { runId: made!.id, batchId: batch!.id, at };
    };
    const job = async (r: { batchId: string; at: Date }, prospectId: string, results: Array<ReturnType<typeof result>>, more: Partial<typeof enrichmentJobs.$inferInsert> = {}) => {
      const [made] = await db.insert(enrichmentJobs).values({ workspaceId: ws, prospectId, batchId: r.batchId, status: "completed", fieldsRequested: ["company", "email", "validation", "phone"], creditsUsed: 3, queuedAt: r.at, completedAt: r.at, ...more }).returning();
      if (results.length) await db.insert(enrichmentResults).values(results.map((row) => ({ ...row, enrichmentJobId: made!.id, workspaceId: ws, prospectId })));
    };
    const first = await run([ada, bo, cy, gone, erased], new Date("2026-03-01T10:00:00Z"));
    const second = await run([ada], new Date("2026-04-01T10:00:00Z"), "partial");

    await job(first, ada, [
      result("company", { fieldValueJson: { companyName: "Analytical Engines", industry: "Computing", employeeCount: 42, hqCity: "London", hqCountry: "UK", annualRevenue: 1000000, foundedDate: "1837" }, isPrimary: true }),
      result("email", { fieldValue: "ada@engines.example", confidence: "0.9500", isPrimary: true }),
      result("email_status", { fieldValue: "valid", validationStatus: "valid" }),
      result("phone", { fieldValue: "+44 20 7946 0000", fieldValueJson: { mobile: "+44 20 7946 0000" }, isPrimary: true }),
    ]);
    // A later run that found no phone: the number found earlier is kept.
    await job(second, ada, [result("phone", { validationStatus: "miss" })], { fieldsRequested: ["phone"] });
    await job(first, bo, [
      result("email", { fieldValue: "bo@bo.example", confidence: "0.4000" }),
      result("email_status", { fieldValue: "invalid", validationStatus: "invalid" }),
      result("phone", { validationStatus: "skipped", fieldValueJson: { reason: "Lead score 10 must be above 80 for phone lookup" } }),
    ]);
    await job(first, cy, [], { status: "failed", errorMessage: "secret-managed-provider said no" });
    await job(first, erased, [result("email", { fieldValue: `erased-${erased}@erased.example`, isPrimary: true })]);
    await db.insert(dataSubjectRequests).values({ workspaceId: ws, requestType: "erasure", subjectEmail: `erased-${erased}@erased.example`, status: "completed" });

    const value = (runId: string, columnDefinitionId: string, prospectId: string, more: Partial<typeof workbookColumnValues.$inferInsert>) =>
      db.insert(workbookColumnValues).values({ workspaceId: ws, workbookRunId: runId, columnDefinitionId, prospectId, status: "succeeded", computedAt: new Date("2026-03-01T10:01:00Z"), ...more });
    await value(first.runId, contact, ada, { value: "Ada Byron <ada@engines.example>" });
    await value(first.runId, role, ada, { value: "CTO at Analytical Engines" });
    await value(first.runId, pitch, ada, { value: "Engines are the future.", evidenceId: randomUUID() });
    await value(first.runId, contact, bo, { value: "Bo Chen <bo@bo.example>" });
    // The old column failed where a value was missing; a join would still show something.
    await value(first.runId, role, bo, { status: "failed", error: "missing reference(s): title, company" });
    await value(first.runId, pitch, bo, { status: "failed", error: "secret-managed-provider timed out" });
    // Computed from details that have changed since: the formula would show something else.
    await value(first.runId, contact, cy, { value: "Cy Dent <old@cy.example>" });
    await value(first.runId, pitch, erased, { value: "About the erased person" });
    await db.insert(creditBalances).values({ workspaceId: ws, balance: 1000 }).onConflictDoUpdate({ target: creditBalances.workspaceId, set: { balance: 1000 } });
    return { id: book!.id, listId: list!.id, runs: [first, second], people: { ada, bo, cy, dee, gone, erased } };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  /** Everything stored for an old workbook, to show that nothing changed it. */
  async function legacyState(u: User, id: string) {
    const [state] = await sql`
      select
        (select to_jsonb(w) from enrichment_workbooks w where w.id = ${id}) as workbook,
        (select jsonb_agg(to_jsonb(r) order by r.id) from enrichment_workbook_runs r where r.workbook_id = ${id}) as runs,
        (select jsonb_agg(to_jsonb(c) order by c.id) from workbook_column_definitions c where c.workbook_id = ${id}) as columns,
        (select jsonb_agg(to_jsonb(v) order by v.id) from workbook_column_values v where v.workspace_id = ${u.workspaceId}) as values,
        (select jsonb_agg(to_jsonb(j) order by j.id) from enrichment_jobs j where j.workspace_id = ${u.workspaceId}) as jobs,
        (select jsonb_agg(to_jsonb(x) order by x.id) from enrichment_results x where x.workspace_id = ${u.workspaceId}) as results,
        (select jsonb_agg(to_jsonb(a) order by a.id) from prospect_activations a where a.workspace_id = ${u.workspaceId}) as activations,
        (select jsonb_agg(to_jsonb(m) order by m.prospect_id) from list_members m join lists l on l.id = m.list_id where l.workspace_id = ${u.workspaceId}) as members`;
    return JSON.stringify(state);
  }
  const money = async (u: User) => ({
    balance: await db.select().from(creditBalances).where(eq(creditBalances.workspaceId, u.workspaceId)),
    ledger: await db.select().from(creditTransactions).where(eq(creditTransactions.workspaceId, u.workspaceId)),
    other: await sql`select (select count(*) from credit_holds where workspace_id = ${u.workspaceId})::int as holds, (select count(*) from enrichment_jobs where workspace_id = ${u.workspaceId})::int as jobs`,
  });

  const convert = (u: User, id: string) => call(u, "POST", `/workbooks-v2/archive/${id}/convert`, {});
  const archived = async (u: User, id: string) => (await call(u, "GET", `/workbooks-v2/archive/${id}`)).json().data;
  async function converted(u: User, id: string) {
    const res = await convert(u, id);
    expect(res.statusCode, res.body).toBe(202);
    await runConversionJob(db, queued.at(-1)!, true);
    const state = await archived(u, id);
    expect(state.conversion, JSON.stringify(state.conversion)).toMatchObject({ status: "completed" });
    return state.conversion as { workbookId: string; totalRows: number; doneRows: number; notes: string[]; excluded: number };
  }
  async function grid(workbookId: string) {
    const columns = await db.select().from(workbookColumns).where(eq(workbookColumns.workbookId, workbookId)).orderBy(asc(workbookColumns.position));
    const rows = await db.select().from(workbookRows).where(eq(workbookRows.workbookId, workbookId)).orderBy(asc(workbookRows.position));
    const cells = await db.select().from(workbookCells).where(eq(workbookCells.workbookId, workbookId));
    const cell = (prospectId: string, name: string) => {
      const row = rows.find((r) => r.prospectId === prospectId);
      const col = columns.find((c) => c.name === name);
      expect(col, name).toBeTruthy();
      return cells.find((c) => c.rowId === row?.id && c.columnId === col!.id);
    };
    return { columns, rows, cells, cell };
  }

  // ── WB2-100 ─────────────────────────────────────────────────────────────────

  describe("the archive", () => {
    let u: User;
    let f: Fixture;
    beforeAll(async () => {
      u = await user();
      f = await fixture(u);
    });

    it("lists the old workbooks with their runs, once Workbooks V2 is on", async () => {
      const res = await call(u, "GET", "/workbooks-v2/archive");
      expect(res.json()).toMatchObject({ total: 1, data: [{ id: f.id, name: "Q3 outbound", runs: 2, lastRunAt: "2026-04-01T10:00:00.000Z", conversion: null }] });
    });

    it("keeps the old grid, runs and columns readable", async () => {
      for (const path of ["", "/runs", `/runs/${f.runs[0]!.runId}`, `/runs/${f.runs[0]!.runId}/rows`, "/columns", `/runs/${f.runs[0]!.runId}/columns`]) {
        expect((await call(u, "GET", `/workbooks/${f.id}${path}`)).statusCode, path).toBe(200);
      }
      expect((await call(u, "GET", "/workbooks")).json().total).toBe(1);
    });

    it("exports every past result, without provider names or erased people", async () => {
      const res = await call(u, "GET", `/workbooks-v2/archive/${f.id}/export`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers["content-disposition"]).toBe('attachment; filename="Q3-outbound-archive.csv"');
      const lines = res.body.trim().split("\r\n");
      expect(lines[0]).toContain('"Email","Email status","Phone","Contact","Role line","Pitch"');
      // Five people in the first run less the erased one, and one in the second.
      expect(lines).toHaveLength(1 + 4 + 1);
      expect(lines[1]).toContain('"ada@engines.example","valid","\'+44 20 7946 0000","Ada Byron <ada@engines.example>","CTO at Analytical Engines","Engines are the future."');
      expect(res.body).not.toMatch(/secret-managed-provider|Erased Person|erased person/i);
      const [record] = await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, f.id), eq(auditLogs.action, "legacy_workbook.exported")));
      expect(record!.actorId).toBe(u.userId);
    });

    it("answers 409, pointing to Convert, to running, activating and every other change", async () => {
      const before = await legacyState(u, f.id);
      const runId = f.runs[0]!.runId;
      const attempts: Array<["POST" | "PATCH" | "DELETE", string, object?]> = [
        ["POST", `/workbooks/${f.id}/activate`],
        ["POST", `/workbooks/${f.id}/runs`, { listId: f.listId, mode: "sample" }],
        ["POST", `/workbooks/${f.id}/runs/${runId}/pause`],
        ["POST", `/workbooks/${f.id}/runs/${runId}/resume`],
        ["POST", `/workbooks/${f.id}/runs/${runId}/rerun-failed`],
        ["POST", "/workbooks", { name: "New", fields: ["email"] }],
        ["PATCH", `/workbooks/${f.id}`, { name: "Changed" }],
        ["POST", `/workbooks/${f.id}/columns`, { key: "x", label: "X", columnType: "derived", template: "{{email}}" }],
        ["DELETE", `/workbooks/${f.id}/columns/${randomUUID()}`],
        // Refused before the body is looked at.
        ["POST", `/workbooks/${f.id}/runs`, {}],
      ];
      for (const [method, path, body] of attempts) {
        const res = await call(u, method, path, body);
        expect([res.statusCode, res.json().code], `${method} ${path} ${res.body}`).toEqual([409, "WORKBOOK_ARCHIVED"]);
        expect(res.json().message).toContain("Convert to new workbook");
      }
      expect(await legacyState(u, f.id)).toBe(before);
    });

    it("refuses the assistant's run tool too", async () => {
      const tools = createWorkspaceToolRunner(db, config, u.workspaceId, true, "skout", u.userId);
      // R2: the run needs the person's confirmation; once confirmed, the archive still refuses it.
      const preview = JSON.parse(await tools.run("start_enrichment_run", { workbookId: f.id, listId: f.listId, mode: "sample" }));
      const answer = preview.error
        ? preview
        : await tools.confirmPreview(tools.getPendingToolPreview()!.previewId!).then((r) => (r.ok ? JSON.parse(r.output) : r));
      expect(answer).toMatchObject({ error: "WORKBOOK_ARCHIVED" });
      expect(await db.select().from(enrichmentWorkbookRuns).where(eq(enrichmentWorkbookRuns.workbookId, f.id))).toHaveLength(2);
    });

    it("ends a run that was still waiting, calling and charging nothing", async () => {
      const [waiting] = await db.insert(enrichmentWorkbookRuns).values({ workbookId: f.id, workspaceId: u.workspaceId, listId: f.listId, mode: "sample", targetProspectIds: [f.people.dee], status: "pending", totalRows: 1 }).returning();
      const before = await money(u);
      const fetch = vi.spyOn(globalThis, "fetch");
      await runWorkbookRunJob(db, config, waiting!.id, u.workspaceId);
      expect(fetch).not.toHaveBeenCalled();
      fetch.mockRestore();
      expect(await money(u)).toEqual(before);
      const [after] = await db.select().from(enrichmentWorkbookRuns).where(eq(enrichmentWorkbookRuns.id, waiting!.id));
      expect(after).toMatchObject({ status: "partial", errorMessage: "workbook_archived", processedRows: 0 });
      await db.delete(enrichmentWorkbookRuns).where(eq(enrichmentWorkbookRuns.id, waiting!.id));
    });

    it("leaves a workspace without Workbooks V2 as it was", async () => {
      const other = await user(false);
      const made = await call(other, "POST", "/workbooks", { name: "Still in use", fields: ["email"] });
      expect(made.statusCode, made.body).toBe(201);
      expect((await call(other, "PATCH", `/workbooks/${made.json().id}`, { name: "Renamed" })).statusCode).toBe(200);
      expect((await call(other, "GET", "/workbooks-v2/archive")).statusCode).toBe(403);
    });

    it("archives nothing for a workspace that has Workbooks V2 only through the open beta", async () => {
      const other = await user(false);
      await db.delete(entitlements).where(eq(entitlements.workspaceId, other.workspaceId));
      invalidateWorkspaceAccess(other.workspaceId);
      const made = await call(other, "POST", "/workbooks", { name: "Still in use", fields: ["email"] });
      expect(made.statusCode, made.body).toBe(201);
      expect((await call(other, "PATCH", `/workbooks/${made.json().id}`, { name: "Renamed" })).statusCode).toBe(200);
      const archive = await call(other, "GET", "/workbooks-v2/archive");
      expect(archive.statusCode, archive.body).toBe(200);
      expect(archive.json().total).toBe(0);
    });
  });

  // ── WB2-101 ─────────────────────────────────────────────────────────────────

  describe("conversion", () => {
    let u: User;
    let f: Fixture;
    let done: Awaited<ReturnType<typeof converted>>;
    let g: Awaited<ReturnType<typeof grid>>;
    let before: string;
    let spent: Awaited<ReturnType<typeof money>>;
    const fetched: unknown[] = [];

    beforeAll(async () => {
      u = await user();
      f = await fixture(u);
      before = await legacyState(u, f.id);
      spent = await money(u);
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        fetched.push(input);
        throw new Error("a conversion must not call anything");
      });
      done = await converted(u, f.id);
      fetch.mockRestore();
      g = await grid(done.workbookId);
    });

    it("makes a row for everyone the runs targeted and everyone else on their lists, but nobody erased", () => {
      const { ada, bo, cy, gone, dee } = f.people;
      expect(g.rows.map((r) => r.prospectId)).toEqual([ada, bo, cy, gone, dee]);
      expect(g.rows[0]!.source).toMatchObject({ type: "archive", legacyWorkbookId: f.id });
      expect(done).toMatchObject({ totalRows: 5, doneRows: 5, excluded: 1 });
      expect(JSON.stringify(g.cells)).not.toMatch(/erased/i);
    });

    it("maps company, email, phone, derived and AI columns", () => {
      expect(g.columns.map((c) => [c.name, c.type, c.operation])).toEqual([
        ["Full name", "input", null],
        ["Title", "input", null],
        ["Company", "input", null],
        ["Company domain", "input", null],
        ["LinkedIn URL", "input", null],
        ["Company data", "enrichment", "company_data"],
        ["Annual revenue (archived)", "input", null],
        ["Founded (archived)", "input", null],
        ["Work email", "enrichment", "find_email"],
        ["Email status", "input", null],
        ["Phone", "enrichment", "find_phone"],
        ["Contact", "formula", null],
        ["Contact (archived)", "input", null],
        ["Role line", "formula", null],
        ["Role line (archived)", "input", null],
        ["Pitch", "ai", null],
      ]);
      const by = (name: string) => g.columns.find((c) => c.name === name)!;
      const id = (name: string) => by(name).id;
      expect(by("Work email").config).toMatchObject({ quality: { mustBeValid: true, acceptCatchAll: false }, inputs: { fullName: { columnId: id("Full name") }, companyDomain: { columnId: id("Company domain") }, linkedinUrl: { columnId: id("LinkedIn URL") } } });
      expect(by("Phone").config).not.toHaveProperty("condition");
      expect(by("Company data").config).toMatchObject({ inputs: { companyDomain: { columnId: id("Company domain") }, companyName: { columnId: id("Company") } } });
      expect(by("Contact").config).toEqual({ fn: "join", separator: "", parts: [{ columnId: id("Full name") }, { text: " <" }, { columnId: id("Work email") }, { text: ">" }] });
      expect(by("Pitch").config).toMatchObject({ prompt: `Write about {{${id("Company")}}} for {{${id("Full name")}}} ({{${id("Email status")}}}). Use {{${id("Contact")}}}.`, output: { type: "text" }, webResearch: false });
      expect(done.notes.join(" ")).toMatch(/quality threshold.*budget of 500 credits/s);
    });

    it("puts the past results in the right cells, with how they ended", () => {
      const { ada, bo, cy, gone, dee } = f.people;
      expect(g.cell(ada, "Company data")).toMatchObject({ value: { industry: "Computing", headcount: 42, location: "London, UK" }, state: "found", foundVia: "cache", creditsCharged: 0 });
      expect(g.cell(ada, "Company")!.value).toBe("Analytical Engines");
      expect(g.cell(ada, "Annual revenue (archived)")!.value).toBe(1000000);
      expect(g.cell(ada, "Founded (archived)")!.value).toBe("1837");
      expect(g.cell(ada, "Work email")).toMatchObject({ value: "ada@engines.example", state: "found", verification: "valid", confidence: expect.closeTo(0.95, 3) });
      // Found by the first run; the second run's miss does not replace it.
      expect(g.cell(ada, "Phone")).toMatchObject({ value: "+44 20 7946 0000", state: "found" });
      expect(g.cell(ada, "Contact")).toMatchObject({ value: "Ada Byron <ada@engines.example>", state: "found" });
      expect(g.cell(ada, "Role line")!.value).toBe("CTO at Analytical Engines");
      expect(g.cell(ada, "Pitch")).toMatchObject({ value: "Engines are the future.", state: "found" });

      // An address that failed the check is kept, and not offered as found.
      expect(g.cell(bo, "Work email")).toMatchObject({ value: "bo@bo.example", state: "not_found", errorCode: "quality_rule", verification: "invalid" });
      expect(g.cell(bo, "Email status")!.value).toBe("invalid");
      expect(g.cell(bo, "Phone")).toMatchObject({ value: null, state: "skipped" });
      expect(g.cell(bo, "Contact")!.value).toBe("Bo Chen <bo@bo.example>");
      expect(g.cell(bo, "Role line (archived)")).toMatchObject({ value: null, state: "error", errorCode: "missing_inputs" });
      expect(g.cell(bo, "Pitch")).toMatchObject({ value: null, state: "error", errorCode: "column_failed" });

      expect(g.cell(cy, "Work email")).toMatchObject({ state: "error", errorCode: "provider_error" });
      // The old value survives where the formula shows something newer.
      expect(g.cell(cy, "Contact (archived)")!.value).toBe("Cy Dent <old@cy.example>");
      expect(g.cell(cy, "Contact")!.value).toBe("Cy Dent <>");
      expect(g.cell(ada, "Contact (archived)")).toBeUndefined();
      // Never run: details only.
      for (const person of [gone, dee]) {
        expect(g.cell(person, "Work email")).toBeUndefined();
        expect(g.cell(person, "Full name")).toBeTruthy();
      }
    });

    it("keeps who supplied a value on the server only", async () => {
      expect(g.cell(f.people.ada, "Work email")!.internalProvenance).toMatchObject({ archived: true, provider: "secret-managed-provider", legacyCreditsUsed: 3 });
      const res = await call(u, "GET", `/workbooks-v2/${done.workbookId}/rows`);
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain("secret-managed-provider");
    });

    it("calls nothing, reserves and charges nothing, and starts no run", async () => {
      expect(fetched).toEqual([]);
      expect(await money(u)).toEqual(spent);
      expect(await db.select().from(workbookRuns).where(eq(workbookRuns.workbookId, done.workbookId))).toEqual([]);
      expect(g.cells.every((c) => c.creditsCharged === 0)).toBe(true);
    });

    it("leaves the old workbook exactly as it was", async () => {
      expect(await legacyState(u, f.id)).toBe(before);
    });

    it("gives back the same workbook however often it is asked", async () => {
      const again = await Promise.all([convert(u, f.id), convert(u, f.id), convert(u, f.id)]);
      expect(again.map((r) => [r.statusCode, r.json().data.workbookId])).toEqual([[200, done.workbookId], [200, done.workbookId], [200, done.workbookId]]);
      await runConversionJob(db, queued.at(-1) ?? randomUUID(), true);
      expect(await db.select().from(workbooks).where(eq(workbooks.archivedSourceId, f.id))).toHaveLength(1);
      expect((await grid(done.workbookId)).rows).toHaveLength(5);
    });

    it("records who asked and what was made", async () => {
      const records = await db.select().from(auditLogs).where(eq(auditLogs.entityId, f.id)).orderBy(asc(auditLogs.createdAt));
      expect(records.map((r) => [r.action, r.actorId])).toEqual([["legacy_workbook.conversion_requested", u.userId], ["legacy_workbook.converted", u.userId]]);
    });

    it("converts again after the converted workbook is deleted", async () => {
      expect((await call(u, "DELETE", `/workbooks-v2/${done.workbookId}`)).statusCode).toBe(200);
      expect((await archived(u, f.id)).conversion).toMatchObject({ status: "completed", workbookId: null });
      const next = await converted(u, f.id);
      expect(next.workbookId).not.toBe(done.workbookId);
    });
  });

  describe("conversion requests", () => {
    it("starts one job for simultaneous first requests", async () => {
      const u = await user();
      const f = await fixture(u);
      const all = await Promise.all([convert(u, f.id), convert(u, f.id), convert(u, f.id), convert(u, f.id)]);
      expect(all.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 202]);
      expect(queued).toHaveLength(1);
      await Promise.all([runConversionJob(db, queued[0]!, true), runConversionJob(db, queued[0]!, true)]);
      expect(await db.select().from(workbooks).where(eq(workbooks.archivedSourceId, f.id))).toHaveLength(1);
      const state = await archived(u, f.id);
      expect((await grid(state.conversion.workbookId)).rows).toHaveLength(5);
    });

    it("carries on after a failure, adding nothing twice, and hides the workbook until then", async () => {
      const u = await user();
      const [list] = await db.insert(lists).values({ workspaceId: u.workspaceId, name: "Big" }).returning();
      const [book] = await db.insert(enrichmentWorkbooks).values({ workspaceId: u.workspaceId, name: "Big", fields: ["email"] }).returning();
      const total = CONVERSION_CHUNK * 2 + 7;
      const targets = Array.from({ length: total }, (_, i) => `big-${suffix}-${i}`);
      await db.insert(enrichmentWorkbookRuns).values({ workbookId: book!.id, workspaceId: u.workspaceId, listId: list!.id, mode: "scheduled", targetProspectIds: targets, status: "completed", totalRows: total });
      expect((await convert(u, book!.id)).statusCode).toBe(202);
      const id = queued[0]!;
      const crash = async (done: number) => {
        if (done === CONVERSION_CHUNK) throw new Error("the worker died");
      };
      await expect(runConversionJob(db, id, false, crash)).rejects.toThrow();
      expect((await archived(u, book!.id)).conversion).toMatchObject({ status: "processing", workbookId: null, doneRows: CONVERSION_CHUNK, totalRows: total });
      const [hidden] = await db.select().from(workbooks).where(eq(workbooks.archivedSourceId, book!.id));
      for (const path of ["", "/deleted"]) expect((await call(u, "GET", `/workbooks-v2${path}`)).body).not.toContain(hidden!.id);
      expect((await call(u, "GET", `/workbooks-v2/${hidden!.id}`)).statusCode).toBe(404);
      expect((await call(u, "POST", `/workbooks-v2/${hidden!.id}/restore`)).statusCode).not.toBe(200);

      // The last attempt fails it; asking again carries on.
      await runConversionJob(db, id, true, async (done) => {
        if (done === CONVERSION_CHUNK * 2) throw new Error("again");
      });
      expect((await archived(u, book!.id)).conversion).toMatchObject({ status: "failed", error: expect.stringContaining("carries on"), doneRows: CONVERSION_CHUNK * 2 });
      const retry = await convert(u, book!.id);
      expect(retry.statusCode, retry.body).toBe(202);
      expect(queued.at(-1)).toBe(id);
      await runConversionJob(db, id, true);
      const after = await archived(u, book!.id);
      expect(after.conversion).toMatchObject({ status: "completed", workbookId: hidden!.id, doneRows: total });
      const rows = await db.select().from(workbookRows).where(eq(workbookRows.workbookId, hidden!.id));
      expect([rows.length, new Set(rows.map((r) => r.prospectId)).size]).toEqual([total, total]);
      expect((await call(u, "GET", `/workbooks-v2/${hidden!.id}`)).json().data.rowCount).toBe(total);
    });

    it("says why, making nothing, when the workbook won't fit", async () => {
      const u = await user();
      const f = await fixture(u);
      await db.insert(entitlements).values({ workspaceId: u.workspaceId, key: "workbooks.row_limit", value: 2, source: "test" });
      await convert(u, f.id);
      await runConversionJob(db, queued[0]!, false);
      expect((await archived(u, f.id)).conversion).toMatchObject({ status: "failed", workbookId: null, error: expect.stringContaining("a workbook holds 2 rows") });
      expect(await db.select().from(workbooks).where(eq(workbooks.archivedSourceId, f.id))).toEqual([]);
    });

    it("is refused, leaving nothing queued, when jobs can't be run", async () => {
      const u = await user();
      const f = await fixture(u);
      queueUp = false;
      const res = await convert(u, f.id);
      expect([res.statusCode, res.json().code]).toEqual([503, "CONVERSION_UNAVAILABLE"]);
      expect(await db.select().from(workbookLegacyConversions).where(eq(workbookLegacyConversions.legacyWorkbookId, f.id))).toEqual([]);
    });

    it("queues a conversion that has gone quiet again", async () => {
      const u = await user();
      const f = await fixture(u);
      await convert(u, f.id);
      const id = queued[0]!;
      queued.length = 0;
      await db.update(workbookLegacyConversions).set({ updatedAt: new Date(Date.now() - CONVERSION_STALE_MS - 1_000) }).where(eq(workbookLegacyConversions.id, id));
      await sweepConversions(db, { ready: async () => true, enqueue: async (job) => void queued.push(job.conversionId) });
      expect(queued).toContain(id);
    });

    it("keeps to the workspace, and to people who may edit", async () => {
      const owner = await user();
      const f = await fixture(owner);
      const stranger = await user();
      for (const path of [`/workbooks-v2/archive/${f.id}`, `/workbooks-v2/archive/${f.id}/export`]) expect((await call(stranger, "GET", path)).statusCode).toBe(404);
      expect((await convert(stranger, f.id)).statusCode).toBe(404);
      expect((await call(stranger, "GET", "/workbooks-v2/archive")).body).not.toContain(f.id);
      const roles = await db.select().from(workspaceMemberRoles).where(eq(workspaceMemberRoles.userId, owner.userId));
      await db.delete(workspaceMemberRoles).where(eq(workspaceMemberRoles.userId, owner.userId));
      invalidateWorkspaceAccess(owner.workspaceId);
      expect((await convert(owner, f.id)).statusCode).toBe(403);
      await db.insert(workspaceMemberRoles).values(roles);
      invalidateWorkspaceAccess(owner.workspaceId);
      expect(queued).toEqual([]);
    });
  });

  // ── WB2-102 ─────────────────────────────────────────────────────────────────

  describe("retirement", () => {
    const on = (day: string) => new Date(`${day}T12:00:00Z`);

    it("counts six calendar months from the GA date", () => {
      expect(["2027-01-15", "2027-08-31", "2027-08-28", "2028-08-29"].map((d) => sixMonthsAfter(d).toISOString().slice(0, 10))).toEqual(["2027-07-15", "2028-02-29", "2028-02-28", "2029-02-28"]);
    });

    it("stays shut without a GA date, before it, and while a workbook is unconverted", async () => {
      const u = await user();
      await fixture(u);
      expect(await retirementStatus(db, {}, on("2030-01-01"))).toMatchObject({ eligible: false, reason: "ga_date_not_set" });
      expect(await retirementStatus(db, { WORKBOOKS_V2_GA_DATE: "2027-03-01" }, on("2027-02-28"))).toMatchObject({ eligible: false, reason: "before_ga" });
      const waiting = await retirementStatus(db, { WORKBOOKS_V2_GA_DATE: "2027-03-01" }, on("2027-08-31"));
      expect(waiting).toMatchObject({ eligible: false, reason: "unconverted_workbooks_remain", sixMonthsOn: "2027-09-01" });
      expect(waiting.unconverted).toBeGreaterThan(0);
      expect(await retirementStatus(db, { WORKBOOKS_V2_GA_DATE: "2027-03-01" }, on("2027-09-01"))).toMatchObject({ eligible: true, reason: "six_months_passed" });
    });

    it("opens once every old workbook has a converted workbook that still exists", async () => {
      const u = await user();
      const f = await fixture(u);
      const undo = new Error("undo");
      await expect(
        db.transaction(
          async (rawTx) => {
            const tx = rawTx as unknown as Db;
            // Every old workbook in the test database, converted for the length of this transaction.
            await tx.execute(dsql`DELETE FROM workbook_legacy_conversions`);
            await tx.execute(dsql`
              WITH made AS (
                INSERT INTO workbooks (workspace_id, name, archived_source_id) SELECT workspace_id, 'converted', id FROM enrichment_workbooks RETURNING id, workspace_id, archived_source_id)
              INSERT INTO workbook_legacy_conversions (workspace_id, legacy_workbook_id, workbook_id, status, finished_at) SELECT workspace_id, archived_source_id, id, 'completed', now() + interval '1 day' FROM made`);
            await tx.execute(dsql`
              INSERT INTO entitlements (workspace_id, key, value, source) SELECT DISTINCT workspace_id, 'feature.workbooks_v2', 'true'::jsonb, 'test' FROM enrichment_workbooks
              ON CONFLICT (workspace_id, key) DO UPDATE SET value = 'true'::jsonb`);
            const ga = { WORKBOOKS_V2_GA_DATE: "2027-03-01" };
            expect(await retirementStatus(tx, ga, on("2027-03-02"))).toMatchObject({ eligible: true, reason: "all_converted", unconverted: 0 });
            await tx.execute(dsql`UPDATE workbooks SET deleted_at = now() WHERE archived_source_id = ${f.id}::uuid`);
            expect(await retirementStatus(tx, ga, on("2027-03-02"))).toMatchObject({ eligible: false, unconverted: 1 });
            throw undo;
          },
          { isolationLevel: "repeatable read" }
        )
      ).rejects.toBe(undo);
    });

    it("records approvals and refusals, and lets nothing remove them without both the gate and an approval", async () => {
      const u = await user();
      await fixture(u);
      const closed = { ...config, INTERNAL_WORKSPACE_ID: u.workspaceId, WORKBOOKS_V2_GA_DATE: "2027-03-01" };
      await expect(approveRetirement(db, closed, "Ops", on("2027-04-01"))).rejects.toThrow(RetirementRefused);
      await expect(assertRetirementApproved(db, closed, on("2027-09-02"))).rejects.toThrow("No approval");
      await expect(approveRetirement(db, closed, "  ", on("2027-09-02"))).rejects.toThrow(RetirementRefused);
      await approveRetirement(db, closed, "Ops", on("2027-09-02"));
      await expect(assertRetirementApproved(db, closed, on("2027-09-03"))).resolves.toBeUndefined();
      // The approval does not open the gate early, and does not carry to another GA date.
      await expect(assertRetirementApproved(db, closed, on("2027-04-01"))).rejects.toThrow(RetirementRefused);
      await expect(assertRetirementApproved(db, { ...closed, WORKBOOKS_V2_GA_DATE: "2027-02-01" }, on("2027-09-03"))).rejects.toThrow("No approval");
      const records = await db.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, u.workspaceId), inArray(auditLogs.action, ["legacy_workbooks.retirement_approved", "legacy_workbooks.retirement_refused"]))).orderBy(asc(auditLogs.createdAt));
      expect(records.map((r) => r.action)).toEqual(["legacy_workbooks.retirement_refused", "legacy_workbooks.retirement_approved"]);
    });

    it("removes nothing itself", async () => {
      const [tables] = await sql`select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name in ('enrichment_workbooks', 'enrichment_workbook_runs', 'workbook_column_definitions', 'workbook_column_values')`;
      expect(tables!.n).toBe(4);
    });
  });

  // ── Closure of WB2-100 to WB2-102 ───────────────────────────────────────────

  /** An old workbook whose run targeted `count` people, each with an activation. */
  async function sized(u: User, count: number, snapshot: (i: number) => Record<string, unknown> = (i) => ({ fullName: `Person ${i}` })) {
    const [list] = await db.insert(lists).values({ workspaceId: u.workspaceId, name: "Sized" }).returning();
    const tag = randomUUID().slice(0, 8);
    const targets = Array.from({ length: count }, (_, i) => `s-${tag}-${i}`);
    await db.insert(prospectActivations).values(targets.map((prospectId, i) => ({ workspaceId: u.workspaceId, prospectId, companyId: `c-${prospectId}`, snapshot: snapshot(i) })));
    const [book] = await db.insert(enrichmentWorkbooks).values({ workspaceId: u.workspaceId, name: "Sized", fields: ["email"] }).returning();
    const [batch] = await db.insert(enrichmentBatches).values({ workspaceId: u.workspaceId, listId: list!.id, total: count, status: "completed" }).returning();
    const [run] = await db.insert(enrichmentWorkbookRuns).values({ workbookId: book!.id, workspaceId: u.workspaceId, listId: list!.id, mode: "scheduled", targetProspectIds: targets, batchId: batch!.id, status: "completed", totalRows: count }).returning();
    return { id: book!.id, listId: list!.id, runId: run!.id, batchId: batch!.id, targets };
  }

  async function erase(u: User, subjectEmail: string) {
    const made = await call(u, "POST", "/dsar", { requestType: "erasure", subjectEmail });
    expect(made.statusCode, made.body).toBeLessThan(300);
    const done = await call(u, "PATCH", `/dsar/${made.json().data?.id ?? made.json().id}`, { status: "completed" });
    expect(done.statusCode, done.body).toBe(200);
  }

  describe("erasure and old workbooks (SEC-8)", () => {
    it("erases someone known only by an address an old run found, and keeps them out of a later conversion", async () => {
      const u = await user();
      const f = await sized(u, 3);
      const [ada, , cy] = f.targets as [string, string, string];
      const email = `only-found-${suffix}-${n}@found.example`;
      for (const prospectId of [ada, cy]) await db.insert(listMembers).values({ listId: f.listId, prospectId });
      const [job] = await db.insert(enrichmentJobs).values({ workspaceId: u.workspaceId, prospectId: ada, batchId: f.batchId, status: "completed" }).returning();
      await db.insert(enrichmentResults).values({ ...result("email", { fieldValue: email, isPrimary: true }), enrichmentJobId: job!.id, workspaceId: u.workspaceId, prospectId: ada });

      await erase(u, email);

      expect(await db.select().from(enrichmentResults).where(eq(enrichmentResults.workspaceId, u.workspaceId))).toEqual([]);
      const csv = (await call(u, "GET", `/workbooks-v2/archive/${f.id}/export`)).body;
      expect(csv).not.toContain("Person 0");
      const done = await converted(u, f.id);
      expect((await grid(done.workbookId)).rows.map((r) => r.prospectId).sort()).toEqual(f.targets.slice(1).sort());
    });

    for (const [how, remove] of [
      ["a data subject erasure", async (u: User, prospectId: string) => erase(u, `${prospectId}@person.example`)],
      ["deleting the person", async (u: User, prospectId: string) => expect((await call(u, "DELETE", `/enrichment/people/${prospectId}`)).statusCode).toBe(200)],
    ] as const) {
      it(`keeps someone removed by ${how} out of a conversion already under way`, async () => {
        const u = await user();
        const ids: string[] = [];
        const f = await sized(u, CONVERSION_CHUNK + 3, (i) => ({ fullName: `Person ${i}` }));
        ids.push(...f.targets);
        const late = ids.at(-1)!;
        await db.update(prospectActivations).set({ snapshot: { fullName: "Late Leaver", email: `${late}@person.example` } }).where(and(eq(prospectActivations.workspaceId, u.workspaceId), eq(prospectActivations.prospectId, late)));
        await convert(u, f.id);
        let removed = false;
        await runConversionJob(db, queued.at(-1)!, true, async () => {
          if (removed) return;
          removed = true;
          await remove(u, late);
        });
        const state = await archived(u, f.id);
        expect(state.conversion, JSON.stringify(state.conversion)).toMatchObject({ status: "completed", excluded: 1 });
        const rows = await db.select().from(workbookRows).where(eq(workbookRows.workbookId, state.conversion.workbookId));
        expect(rows.map((r) => r.prospectId)).not.toContain(late);
        expect(rows).toHaveLength(CONVERSION_CHUNK + 2);
        const [record] = await sql`select plan::text as plan from workbook_legacy_conversions where legacy_workbook_id = ${f.id}`;
        expect(record!.plan ?? "").not.toContain(late);
      });
    }

    it("removes what old AI columns recorded as evidence about the person", async () => {
      const u = await user();
      const f = await sized(u, 2, (i) => ({ fullName: `Person ${i}`, email: `ai-${i}-${suffix}-${n}@person.example` }));
      const about = (prospectId: string) => ({ workspaceId: u.workspaceId, entityType: "prospect", entityId: prospectId, attribute: "pitch", value: "About them", source: "workbook_ai_research", observedAt: new Date(), confidence: "0.700", method: "workbook_column_compute" });
      await db.insert(schema.evidenceLedger).values(f.targets.map(about) as never);
      await erase(u, `ai-0-${suffix}-${n}@person.example`);
      const left = await db.select({ id: schema.evidenceLedger.entityId }).from(schema.evidenceLedger).where(and(eq(schema.evidenceLedger.workspaceId, u.workspaceId), eq(schema.evidenceLedger.source, "workbook_ai_research")));
      expect(left.map((r) => r.id)).toEqual([f.targets[1]]);
    });

    it("leaves a part-finished run able to carry on with everyone else", async () => {
      const u = await user(false);
      const f = await sized(u, 3, (i) => ({ fullName: `Person ${i}`, email: `run-${i}-${suffix}-${n}@person.example` }));
      await db.update(enrichmentWorkbookRuns).set({ status: "paused", processedRows: 1 }).where(eq(enrichmentWorkbookRuns.id, f.runId));
      await erase(u, `run-0-${suffix}-${n}@person.example`);
      const [run] = await db.select().from(enrichmentWorkbookRuns).where(eq(enrichmentWorkbookRuns.id, f.runId));
      const left = (run!.targetProspectIds as string[]).slice(run!.processedRows);
      expect(left).toEqual(f.targets.slice(1));
      expect(JSON.stringify(run!.targetProspectIds)).not.toContain(f.targets[0]);
    });
  });

  describe("a large archive", () => {
    it("opens the old grid of a run with more people than one query can name", async () => {
      const u = await user();
      const f = await sized(u, 2);
      const many = [...f.targets, ...Array.from({ length: 70_000 }, (_, i) => `absent-${i}`)];
      await db.update(enrichmentWorkbookRuns).set({ targetProspectIds: many, totalRows: many.length }).where(eq(enrichmentWorkbookRuns.id, f.runId));
      const res = await call(u, "GET", `/workbooks/${f.id}/runs/${f.runId}/rows`);
      expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
      expect(res.json().data).toHaveLength(many.length);
      expect(res.json().data[1].fullName).toBe("Person 1");
    }, 60_000);
  });

  describe("who may see an archive", () => {
    it("lets a viewer open it and nothing else", async () => {
      const u = await user();
      const f = await fixture(u);
      const [role] = await db.insert(schema.roles).values({ workspaceId: u.workspaceId, key: `viewer-${randomUUID().slice(0, 8)}`, name: "Reads only", isSystem: false }).returning();
      await db.insert(schema.rolePermissions).values({ roleId: role!.id, permissionKey: "enrichment:read" });
      await db.delete(workspaceMemberRoles).where(eq(workspaceMemberRoles.userId, u.userId));
      await db.insert(workspaceMemberRoles).values({ workspaceId: u.workspaceId, userId: u.userId, roleId: role!.id });
      await db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, u.userId));
      invalidateWorkspaceAccess(u.workspaceId);
      for (const url of ["/workbooks-v2/archive", `/workbooks-v2/archive/${f.id}`, `/workbooks/${f.id}`, `/workbooks/${f.id}/runs`]) expect((await call(u, "GET", url)).statusCode, url).toBe(200);
      expect((await call(u, "GET", `/workbooks-v2/archive/${f.id}/export`)).statusCode).toBe(403);
      expect((await convert(u, f.id)).statusCode).toBe(403);
      expect((await call(u, "PATCH", `/workbooks/${f.id}`, { name: "x" })).statusCode).toBe(403);
      expect(queued).toEqual([]);
    });
  });

  describe("the retirement gate", () => {
    const ga = { WORKBOOKS_V2_GA_DATE: "2027-03-01" };
    const when = new Date("2027-03-02T12:00:00Z");
    /** How many of this workspace's old workbooks the gate still counts. */
    async function waiting(workspaceId: string) {
      const undo = new Error("undo");
      let count = -1;
      await db
        .transaction(
          async (rawTx) => {
            const tx = rawTx as unknown as Db;
            await tx.execute(dsql`DELETE FROM enrichment_workbooks WHERE workspace_id <> ${workspaceId}::uuid`);
            count = (await retirementStatus(tx, ga, when)).unconverted;
            throw undo;
          },
          { isolationLevel: "repeatable read" }
        )
        .catch((error) => {
          if (error !== undo) throw error;
        });
      return count;
    }

    it("does not count a conversion where the old workbooks are in use again", async () => {
      const u = await user();
      const f = await fixture(u);
      await converted(u, f.id);
      expect(await waiting(u.workspaceId)).toBe(0);
      await switchV2(u.workspaceId, false);
      expect(await waiting(u.workspaceId)).toBe(1);
    });

    it("does not count a conversion the old workbook has moved on from", async () => {
      const u = await user();
      const f = await fixture(u);
      await converted(u, f.id);
      await db.insert(enrichmentWorkbookRuns).values({ workbookId: f.id, workspaceId: u.workspaceId, listId: f.listId, mode: "scheduled", targetProspectIds: [], status: "completed", queuedAt: new Date(Date.now() + 1_000) });
      expect(await waiting(u.workspaceId)).toBe(1);
    });

    it("records why removal was refused", async () => {
      const u = await user();
      await fixture(u);
      const closed = { ...config, INTERNAL_WORKSPACE_ID: u.workspaceId };
      await expect(assertRetirementApproved(db, closed, when)).rejects.toThrow("ga_date_not_set");
      await expect(assertRetirementApproved(db, { ...closed, WORKBOOKS_V2_GA_DATE: "2020-01-01" }, when)).rejects.toThrow("No approval");
      const records = await db.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, u.workspaceId), eq(auditLogs.action, "legacy_workbooks.removal_blocked"))).orderBy(asc(auditLogs.createdAt));
      expect(records.map((r) => (r.afterState as { reason: string }).reason)).toEqual(["ga_date_not_set", "no_approval"]);
    });
  });
});
