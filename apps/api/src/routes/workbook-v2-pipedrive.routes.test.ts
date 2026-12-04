import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { loadEnv, type Env } from "../config/env.js";
import { buildApp } from "../app.js";
import { FakePipedrive } from "../test/fake-pipedrive.js";
import { importStorage } from "../services/workbook-import-storage.js";
import { runImportJob } from "../services/workbook-import-runner.js";
import { crmAccess } from "../services/workbook-crm-access.js";
import { processRunChunk, type ChunkOutcome } from "../services/workbook-run-engine.js";
import { useWorkbookV2RunQueue } from "../workers/workbook-run.queue.js";

/**
 * WB2-023 and WB2-064 for Pipedrive: importing people and organisations into a workbook, and pushing rows back, through
 * the real routes against a real database. Pipedrive is the stand-in in `test/fake-pipedrive.ts`, never the real
 * service. The token is the workspace's own, saved the way Settings saves it.
 */
const queue = vi.hoisted(() => ({ ready: true, jobs: [] as Array<{ importId: string; workspaceId: string }> }));
vi.mock("../workers/workbook-import.queue.js", () => ({
  workbookImportQueue: () => ({ ready: async () => queue.ready, enqueue: async (job: { importId: string; workspaceId: string }) => void queue.jobs.push(job) }),
  closeWorkbookImportQueue: async () => {},
}));

const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);
const { workbookColumns, workbookRows, workbookCells, workbookRuns, entitlements, suppressions, creditTransactions, workspaceIntegrations, auditLogs } = schema;

describe.skipIf(!hasDatabase)("Workbooks V2 and Pipedrive", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = Math.random().toString(36).slice(2, 10);
  const config = {
    ...base,
    CLERK_SECRET_KEY: undefined,
    LOG_LEVEL: "fatal",
    EARLY_ACCESS_GATE_ENABLED: "true",
    RATE_LIMIT_MAX: 100_000,
    PLATFORM_ADMIN_EMAILS: [],
    EXPORTS_BUCKET: undefined,
    REDIS_URL: "redis://127.0.0.1:1",
    INTEGRATION_ENCRYPTION_KEY: "test-integration-key-0123456789",
  } as unknown as Env;
  const pipedrive = new FakePipedrive();
  const realFetch = globalThis.fetch;
  const previousDir = process.env.WORKBOOK_IMPORTS_LOCAL_DIR;
  let dir: string;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let n = 0;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "wb2-pipedrive-test-"));
    process.env.WORKBOOK_IMPORTS_LOCAL_DIR = dir;
    useWorkbookV2RunQueue({ ready: async () => true, enqueue: async () => {} });
    app = await buildApp(config);
  });
  beforeEach(() => {
    queue.jobs.length = 0;
    pipedrive.reset();
    vi.stubGlobal("fetch", (input: any, init?: RequestInit) => (String(input?.url ?? input).startsWith("https://api.pipedrive.com") ? pipedrive.fetch(input, init) : realFetch(input, init)));
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    useWorkbookV2RunQueue(null);
    await app.close();
    await sql.end();
    if (previousDir === undefined) delete process.env.WORKBOOK_IMPORTS_LOCAL_DIR;
    else process.env.WORKBOOK_IMPORTS_LOCAL_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  });

  async function user(connect = true) {
    const email = `wb2-pd-${suffix}-${++n}@test.com`;
    const ip = `21.${Math.floor(n / 250)}.${n % 250}.7`;
    await app.inject({ method: "GET", url: "/api/v1/me", headers: { "x-stub-user-email": email }, remoteAddress: ip });
    const [u] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
    const [m] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, u!.id));
    await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, m!.workspaceId));
    await db.insert(entitlements).values({ workspaceId: m!.workspaceId, key: "feature.workbooks_v2", value: true, source: "test" });
    invalidateWorkspaceAccess(m!.workspaceId);
    const me = { workspaceId: m!.workspaceId, ip, token: `pd-secret-${suffix}-${n}`, headers: { "x-stub-user-email": email } };
    if (connect) await save(me, me.token);
    return me;
  }
  type User = Awaited<ReturnType<typeof user>>;
  /** Saves a token the way Settings → Integrations does, which checks it with Pipedrive first. */
  async function save(u: User, token: string) {
    pipedrive.tokens.add(token);
    const res = await app.inject({ method: "PUT", url: "/api/v1/integrations/pipedrive", headers: { ...u.headers, "content-type": "application/json" }, remoteAddress: u.ip, payload: JSON.stringify({ apiKey: token }) });
    expect(res.statusCode, res.body).toBe(200);
    pipedrive.calls.length = 0;
  }
  const call = (u: User, method: "GET" | "POST" | "PATCH" | "DELETE", p: string, body?: unknown) =>
    app.inject({ method, url: `/api/v1/workbooks-v2${p}`, remoteAddress: u.ip, headers: { ...u.headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { payload: JSON.stringify(body) } : {}) });
  const newWorkbook = async (u: User) => (await call(u, "POST", "", { name: "Pipedrive" })).json().data.id as string;
  const people = (count: number) =>
    pipedrive.addPeople(count, (i) => ({ name: `Person ${i}`, email: [{ label: "work", value: `p${i}@acme.example`, primary: true }], phone: [{ value: `+1 555 01${String(i).padStart(2, "0")}`, primary: true }], org_id: { name: "Acme", value: 3 }, abc123_title: i % 2 ? "VP Sales" : "Engineer" }));

  async function imported(u: User, workbookId: string, body: Record<string, unknown> = {}) {
    const res = await call(u, "POST", `/${workbookId}/crm-imports`, { provider: "pipedrive", object: "contact", fields: ["name", "email", "abc123_title"], ...body });
    expect(res.statusCode, res.body).toBe(201);
    const item = res.json().data;
    const columns = item.preview.suggestions.flatMap((s: any) => (s.target ? [{ header: s.header, ...s.target }] : []));
    const existing = await db.select().from(workbookColumns).where(eq(workbookColumns.workbookId, workbookId));
    const mapped = columns.map((c: any) => {
      const same = c.newColumn && existing.find((e) => e.name === c.newColumn.name);
      return same ? { header: c.header, columnId: same.id } : c;
    });
    const confirmed = await call(u, "POST", `/${workbookId}/imports/${item.id}/confirm`, { columns: mapped, dedupe: { key: "none" } });
    expect([200, 202], confirmed.body).toContain(confirmed.statusCode);
    if (confirmed.statusCode === 202) await runImportJob(db, importStorage(config)!, item.id, false, undefined, crmAccess(db, config));
    return (await call(u, "GET", `/${workbookId}/imports/${item.id}`)).json().data;
  }
  async function stored(workbookId: string) {
    const columns = await db.select().from(workbookColumns).where(eq(workbookColumns.workbookId, workbookId));
    const name = new Map(columns.map((c) => [c.id, c.name]));
    const rows = await db.select().from(workbookRows).where(eq(workbookRows.workbookId, workbookId)).orderBy(asc(workbookRows.position));
    const cells = await db.select().from(workbookCells).where(eq(workbookCells.workbookId, workbookId));
    return rows.map((r) => ({ ref: r.crmRef, source: r.source, values: Object.fromEntries(cells.filter((c) => c.rowId === r.id).map((c) => [name.get(c.columnId), c.value])) }));
  }

  describe("import (WB2-023)", () => {
    it("is offered once a token is saved, and reads Pipedrive's fields and saved filters", async () => {
      const stranger = await user(false);
      const b0 = await newWorkbook(stranger);
      const notYet = await call(stranger, "GET", `/${b0}/crm-sources/pipedrive/contact`);
      expect(notYet.statusCode).toBe(409);
      expect(notYet.json().message).toContain("Add your Pipedrive API token in Settings → Integrations");

      const u = await user();
      pipedrive.addFilter("Hot leads", "people", []);
      const b = await newWorkbook(u);
      const answer = await call(u, "GET", `/${b}/crm-sources/pipedrive/contact`);
      expect(answer.statusCode, answer.body).toBe(200);
      const data = answer.json().data;
      expect(data.fields.map((f: { name: string }) => f.name)).toEqual(expect.arrayContaining(["name", "email", "phone", "org_id", "abc123_title"]));
      expect(data.views).toMatchObject({ available: true, label: "filter", items: [{ id: "900", name: "Hot leads", count: null }] });
      expect(answer.body).not.toContain(u.token);
      // The token only ever travels in the header.
      expect(pipedrive.calls.every((c) => c.token === u.token && !("api_token" in c.query))).toBe(true);
    });

    it("adds every person with a reference to the record and its account, and nothing twice", async () => {
      const u = await user();
      people(3);
      const b = await newWorkbook(u);
      const item = await imported(u, b);
      expect(item).toMatchObject({ status: "completed", counts: { imported: 3 } });
      const rows = await stored(b);
      expect(rows.map((r) => r.ref)).toEqual([1, 2, 3].map((id) => expect.objectContaining({ provider: "pipedrive", object: "contact", id: String(id), accountId: "7001" })));
      expect(rows[0]!.values).toMatchObject({ Name: "Person 0", Email: "p0@acme.example", "Job title": "Engineer" });
      expect(rows[0]!.source).toMatchObject({ type: "pipedrive" });
      // Again, with one more in Pipedrive: only the new one is added.
      people(1);
      expect(await imported(u, b)).toMatchObject({ counts: { imported: 1, duplicates: 3 } });
      expect(await stored(b)).toHaveLength(4);
      expect(await db.select().from(creditTransactions).where(and(eq(creditTransactions.workspaceId, u.workspaceId), eq(creditTransactions.kind, "consume")))).toEqual([]);
    });

    it("imports one saved filter, page by page", async () => {
      const u = await user();
      people(600);
      const filterId = pipedrive.addFilter("Half", "people", Array.from({ length: 300 }, (_, i) => i * 2 + 1));
      const b = await newWorkbook(u);
      const item = await imported(u, b, { viewId: String(filterId) });
      expect(item).toMatchObject({ status: "completed", counts: { imported: 300 } });
      expect(pipedrive.calls.filter((c) => c.path === "/persons" && c.query.filter_id === String(filterId)).length).toBeGreaterThan(1);
    });

    it("asks for the token again when Pipedrive rejects it, without saying what it was", async () => {
      const u = await user();
      const b = await newWorkbook(u);
      pipedrive.tokens.clear();
      const refused = await call(u, "GET", `/${b}/crm-sources/pipedrive/contact`);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toContain("Pipedrive rejected the saved API token");
      expect(refused.body).not.toContain(u.token);
    });
  });

  describe("push (WB2-064)", () => {
    async function book(u: User, rows: Array<[string | undefined, string | undefined]>) {
      const id = await newWorkbook(u);
      const col: Record<string, string> = {};
      for (const name of ["Name", "Email"]) col[name] = (await call(u, "POST", `/${id}/columns`, { name, type: "input" })).json().data.id;
      const added = await call(u, "POST", `/${id}/rows/bulk`, { rows: rows.map(([name, email]) => ({ cells: { ...(name ? { [col.Name!]: name } : {}), ...(email ? { [col.Email!]: email } : {}) } })) });
      expect(added.statusCode, added.body).toBe(201);
      return { id, col, rows: (added.json().data.rows as Array<{ id: number }>).map((r) => r.id) };
    }
    type Book = Awaited<ReturnType<typeof book>>;
    const pushColumn = async (u: User, b: Book, object = "contact", mapping = [{ crmField: "email", columnId: b.col.Email }, { crmField: "name", columnId: b.col.Name }]) => {
      const res = await call(u, "POST", `/${b.id}/columns`, { name: "Push", type: "action", operation: "push_to_crm", config: { provider: "pipedrive", object, mapping } });
      return res;
    };
    async function run(u: User, b: Book, column: string) {
      const seen = (await call(u, "POST", `/${b.id}/runs/preview`, { columnId: column })).json().data;
      const started = await call(u, "POST", `/${b.id}/runs`, { columnId: column, previewToken: seen.previewToken, ...(seen.confirmation?.required ? { confirmationToken: seen.confirmation.token } : {}) });
      expect(started.statusCode, started.body).toBe(202);
      let outcome: ChunkOutcome = { state: "more" };
      for (let i = 0; i < 50 && outcome.state === "more"; i++) outcome = await processRunChunk({ db, config, holds: null }, u.workspaceId, started.json().data.id);
      expect(outcome).toEqual({ state: "completed" });
      return { preview: seen, runId: started.json().data.id as string };
    }
    const outcomes = async (b: Book, column: string) => {
      const cells = await db.select().from(workbookCells).where(and(eq(workbookCells.workbookId, b.id), eq(workbookCells.columnId, column)));
      return b.rows.map((r) => {
        const c = cells.find((x) => x.rowId === r);
        return c ? [c.state, c.errorCode ?? c.value] : null;
      });
    };

    it("updates the person a row came from, matches by email, creates the rest once, and never names a person without a name", async () => {
      const u = await user();
      pipedrive.addPeople(2, (i) => ({ name: `Known ${i}`, email: [{ value: i ? "match@acme.example" : "old@acme.example", primary: true }] }));
      const b = await book(u, [["Sourced", "new-address@acme.example"], ["Matched", "MATCH@acme.example"], ["New", "new@acme.example"], ["New again", "new@acme.example"], [undefined, "nameless@acme.example"], ["No email", undefined]]);
      await db.update(workbookRows).set({ crmRef: { provider: "pipedrive", object: "contact", id: "1", accountId: "7001" } }).where(eq(workbookRows.id, b.rows[0]!));
      const made = await pushColumn(u, b);
      expect(made.statusCode, made.body).toBe(201);
      const column = made.json().data.id as string;
      const { preview } = await run(u, b, column);
      expect(preview).toMatchObject({ actionTarget: "Pipedrive people", dataCredits: { max: 0 } });
      expect(await outcomes(b, column)).toEqual([
        ["found", "Updated"], ["found", "Updated"], ["found", "Created"], ["found", "Updated"], ["skipped", "needs_name"], ["needs_input", "needs_match_key"],
      ]);
      expect(pipedrive.persons.find((p) => p.id === 1)).toMatchObject({ name: "Sourced", email: [{ value: "new-address@acme.example", primary: true }] });
      expect(pipedrive.persons.filter((p) => JSON.stringify(p.email).includes('"new@acme.example"'))).toHaveLength(1);
      expect(pipedrive.persons).toHaveLength(3);
      const audit = await db.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, u.workspaceId), eq(auditLogs.action, "workbook.action.push_to_crm")));
      expect(audit.length).toBeGreaterThan(0);
      expect(JSON.stringify(audit)).not.toContain(u.token);
    });

    it("pushes organizations by name, and leaves opted-out people alone", async () => {
      const u = await user();
      await db.insert(suppressions).values({ workspaceId: u.workspaceId, email: "out@acme.example" });
      const b = await book(u, [["Out", "out@acme.example"], ["In", "in@acme.example"]]);
      const column = (await pushColumn(u, b)).json().data.id as string;
      await run(u, b, column);
      expect(await outcomes(b, column)).toEqual([["skipped", "suppressed"], ["found", "Created"]]);
      expect(pipedrive.persons.map((p) => p.name)).toEqual(["In"]);

      const orgs = await book(u, [["Acme", undefined], ["Beta", undefined]]);
      pipedrive.organizations.push({ id: 50, name: "acme" });
      const orgColumn = await pushColumn(u, orgs, "company", [{ crmField: "name", columnId: orgs.col.Name! }]);
      expect(orgColumn.statusCode, orgColumn.body).toBe(201);
      await run(u, orgs, orgColumn.json().data.id);
      expect(await outcomes(orgs, orgColumn.json().data.id)).toEqual([["found", "Updated"], ["found", "Created"]]);
      expect(pipedrive.organizations.map((o) => o.name)).toEqual(["Acme", "Beta"]);
    });

    it("needs a saved token and the fields Pipedrive requires, and refuses fields that hold ids", async () => {
      const u = await user(false);
      const b = await book(u, [["A", "a@acme.example"]]);
      const refused = await pushColumn(u, b);
      expect(refused.statusCode).toBe(422);
      expect(refused.body).toContain("Add your Pipedrive API token in Settings → Integrations first");
      await save(u, u.token);
      const column = (await pushColumn(u, b, "contact", [{ crmField: "email", columnId: b.col.Email! }])).json().data.id as string;
      const noName = await call(u, "POST", `/${b.id}/runs/preview`, { columnId: column });
      expect([noName.statusCode, noName.json().code]).toEqual([422, "INVALID_CRM_MAPPING"]);
      expect(noName.json().message).toContain("Pipedrive needs a name for every new contact");
      const target = await call(u, "GET", `/${b.id}/crm-targets/pipedrive/contact`);
      expect(target.json().data).toMatchObject({ provider: "pipedrive", requiredFields: [["email"], ["name"]] });
      const names = target.json().data.fields.map((f: { name: string }) => f.name);
      expect(names).toEqual(expect.arrayContaining(["name", "email", "phone", "abc123_title"]));
      expect(names).not.toContain("org_id");
      expect(names).not.toContain("add_time");
      expect(await db.select().from(workbookRuns).where(eq(workbookRuns.workbookId, b.id))).toEqual([]);
      expect((await db.select().from(workspaceIntegrations).where(eq(workspaceIntegrations.workspaceId, u.workspaceId)))[0]!.encryptedApiKey).not.toContain(u.token);
    });
  });
});
