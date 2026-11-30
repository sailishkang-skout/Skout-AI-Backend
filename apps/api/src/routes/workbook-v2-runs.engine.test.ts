/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: contacts (owned by apps/crm) - test fixtures only; the price keys "contacts.*" and
 *     "companies.*" are not tables.
 *   - Owning service: apps/api
 *   - Reason: WB2-046 reuse of stored contact data.
 *   - Review date: 2026-11-30
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, asc, eq, inArray } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { loadEnv, type Env } from "../config/env.js";
import { buildApp } from "../app.js";
import { createMemoryRateLimiter } from "../lib/public-rate-limit.js";
import { createStubWorkbookCreditHolds, workbookCreditHolds, type WorkbookCreditHolds } from "../services/workbook-credit-holds.js";
import { setWorkbookCreditLimit } from "../services/workbook-credit-limits.service.js";
import { createProviderThrottle } from "../services/workbook-provider-throttle.js";
import { processRunChunk, startRun, type ChunkOutcome, type EngineDeps } from "../services/workbook-run-engine.js";
import { createIntegrationService } from "../services/integration.service.js";
import { RUN_TEST_PROVIDERS, fakeFetch, phoneFor, type FakeProvider } from "../test/workbook-run-providers.js";
import { handleWorkbookV2RunJob, sweepWorkbookV2Runs } from "../workers/workbook-run.worker.js";
import { useWorkbookV2RunQueue } from "../workers/workbook-run.queue.js";

const reuseBroken = vi.hoisted(() => ({ on: false }));
vi.mock("../services/enrichment/contact-data.service.js", async (original) => {
  const real = await original<typeof import("../services/enrichment/contact-data.service.js")>();
  return { ...real, getReusableContacts: async (...args: Parameters<typeof real.getReusableContacts>) => {
    if (reuseBroken.on) throw new Error("lookup down");
    return real.getReusableContacts(...args);
  } };
});

/** WB2-046 to WB2-051: from a preview to charged cells, through workers that stop at every awkward moment. */
const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);
const { users, workspaceMembers, workspaceMemberRoles, entitlements, workbookCells, workbookRuns, workbookRunRows, creditBalances, creditTransactions, suppressions, contacts, prospectActivations, enrichmentJobs, enrichmentResults, auditLogs, workbooks } = schema;
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

describe.skipIf(!hasDatabase)("Workbooks V2 runs", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = Math.random().toString(36).slice(2, 10);
  let n = 0;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let config: Env;
  const queued: Array<{ runId: string; workspaceId: string; delayMs?: number }> = [];
  const queue = { ready: async () => true, enqueue: async (job: { runId: string; workspaceId: string }, delayMs?: number) => void queued.push({ ...job, delayMs }) };
  let provider: FakeProvider;

  beforeAll(async () => {
    config = { ...base, ...RUN_TEST_PROVIDERS, CLERK_SECRET_KEY: undefined, LOG_LEVEL: "fatal", OPENSEARCH_URL: undefined, EARLY_ACCESS_GATE_ENABLED: "true", RATE_LIMIT_MAX: 100_000 } as unknown as Env;
    useWorkbookV2RunQueue(queue);
    app = await buildApp(config);
  });
  beforeEach(() => {
    provider = { calls: [], busy: 0, delayMs: 0 };
    vi.stubGlobal("fetch", fakeFetch(provider));
    reuseBroken.on = false;
    queued.length = 0;
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    useWorkbookV2RunQueue(null);
    await app.close();
    await sql.end();
  });

  async function user(balance = 100_000) {
    const email = `wb2-run-${suffix}-${++n}@test.com`;
    await app.inject({ method: "GET", url: "/api/v1/me", headers: { "x-stub-user-email": email } });
    const [u] = await db.select().from(users).where(eq(users.email, email));
    const [m] = await db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, u!.id));
    await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, m!.workspaceId));
    await db.insert(entitlements).values({ workspaceId: m!.workspaceId, key: "feature.workbooks_v2", value: true, source: "test" });
    await db.insert(creditBalances).values({ workspaceId: m!.workspaceId, balance }).onConflictDoUpdate({ target: creditBalances.workspaceId, set: { balance } });
    invalidateWorkspaceAccess(m!.workspaceId);
    return { userId: u!.id, workspaceId: m!.workspaceId, headers: { "x-stub-user-email": email } };
  }
  type User = Awaited<ReturnType<typeof user>>;

  const call = (u: User, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: object) =>
    app.inject({ method, url: `/api/v1/workbooks-v2${path}`, headers: u.headers, ...(body ? { payload: body } : {}) });

  interface RowSpec {
    name?: string;
    domain?: string;
    score?: number;
    email?: string;
    prospectId?: string;
  }

  /** A workbook with Name, Domain, Score and Email inputs and one or more phone columns. */
  async function book(u: User, rows: Array<RowSpec | string>, column: Record<string, unknown> = {}) {
    const id = (await call(u, "POST", "", { name: "Runs" })).json().data.id as string;
    const add = async (body: Record<string, unknown>) => {
      const res = await call(u, "POST", `/${id}/columns`, body);
      expect(res.statusCode, res.body).toBe(201);
      return res.json().data.id as string;
    };
    const name = await add({ name: "Name", type: "input" });
    const domain = await add({ name: "Domain", type: "input" });
    const score = await add({ name: "Score", type: "input", config: { dataType: "number" } });
    const email = await add({ name: "Email", type: "input", config: { dataType: "email" } });
    const phone = (extra: Record<string, unknown>, label = "Phone") =>
      add({ name: label, type: "enrichment", operation: "find_phone", config: { inputs: { fullName: { columnId: name }, companyDomain: { columnId: domain } }, ...extra } });
    const col = await phone(column);
    const specs = rows.map((r) => (typeof r === "string" ? { name: r, domain: "acme.com" } : r));
    const ids: number[] = [];
    for (let i = 0; i < specs.length; i += 500) {
      const res = await call(u, "POST", `/${id}/rows/bulk`, {
        rows: specs.slice(i, i + 500).map((r) => ({ cells: Object.fromEntries([[name, r.name], [domain, r.domain], [score, r.score], [email, r.email]].filter(([, v]) => v !== undefined)) })),
      });
      expect(res.statusCode, res.body).toBe(201);
      ids.push(...(res.json().data.rows as Array<{ id: number }>).map((r) => r.id));
    }
    for (const [i, r] of specs.entries()) {
      if (r.prospectId) await db.update(schema.workbookRows).set({ prospectId: r.prospectId }).where(and(eq(schema.workbookRows.workbookId, id), eq(schema.workbookRows.id, ids[i]!)));
    }
    return { id, name, domain, score, email, column: col, rows: ids, phone };
  }
  type Book = Awaited<ReturnType<typeof book>>;

  const preview = async (u: User, b: Book, extra: Record<string, unknown> = {}) => {
    const res = await call(u, "POST", `/${b.id}/runs/preview`, { columnId: b.column, ...extra });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data;
  };
  const start = async (u: User, b: Book, extra: Record<string, unknown> = {}) => {
    const seen = await preview(u, b, extra);
    const res = await call(u, "POST", `/${b.id}/runs`, { columnId: b.column, ...extra, previewToken: seen.previewToken });
    expect(res.statusCode, res.body).toBe(202);
    return { runId: res.json().data.id as string, preview: seen };
  };
  const newHolds = () => createStubWorkbookCreditHolds(db, { nodeEnv: "test" });
  const engine = (over: Partial<EngineDeps> = {}): EngineDeps => ({ db, config, holds: newHolds(), ...over });
  /** Works a run until it stops, as the queue would. */
  async function work(u: User, runId: string, deps = engine()): Promise<ChunkOutcome> {
    for (let i = 0; i < 500; i += 1) {
      const outcome = await processRunChunk(deps, u.workspaceId, runId);
      if (outcome.state !== "more") return outcome;
    }
    throw new Error("the run never ended");
  }
  const runOf = async (u: User, b: Book, runId: string) => (await call(u, "GET", `/${b.id}/runs/${runId}`)).json().data;
  const cellsOf = async (b: Book, column = b.column) => {
    const cells = await db.select().from(workbookCells).where(and(eq(workbookCells.workbookId, b.id), eq(workbookCells.columnId, column)));
    return b.rows.map((rowId) => cells.find((c) => c.rowId === rowId));
  };
  /** What was charged (a new workspace also has its welcome grant). */
  const ledger = (u: User) => db.select().from(creditTransactions).where(and(eq(creditTransactions.workspaceId, u.workspaceId), eq(creditTransactions.kind, "consume"))).orderBy(asc(creditTransactions.seq));
  const balance = async (u: User) => (await db.select().from(creditBalances).where(eq(creditBalances.workspaceId, u.workspaceId)))[0]!.balance;
  /** Every found cell charged exactly once, and nothing else charged. */
  async function expectChargedOnce(u: User, b: Book, perValue = 10) {
    const found = (await cellsOf(b)).filter((c) => c?.state === "found" && c.foundVia !== "cache");
    const entries = await ledger(u);
    expect(new Set(entries.map((e) => e.referenceId)).size).toBe(entries.length);
    expect(entries.map((e) => e.referenceId!.split(":")[5]).sort()).toEqual(found.map((c) => String(c!.rowId)).sort());
    expect(await balance(u)).toBe(100_000 - found.length * perValue);
  }
  const names = (count: number) => Array.from({ length: count }, (_, i) => `P${i}`);

  // ── Preview (WB2-051) ──────────────────────────────────────────────────────

  describe("preview", () => {
    it("breaks the rows down, costs nothing, writes nothing and calls nobody", async () => {
      const u = await user();
      await db.insert(suppressions).values({ workspaceId: u.workspaceId, email: "out@acme.com" });
      const b = await book(
        u,
        [
          { name: "Ada", domain: "acme.com", score: 90 },
          { name: "Bo", score: 90 },
          { name: "Cy", domain: "acme.com", score: 10 },
          { name: "Di", domain: "acme.com", score: 90, email: "out@acme.com" },
          { name: "Ed", domain: "acme.com", score: 90 },
          { score: 5 },
        ],
        {}
      );
      await db.update(schema.workbookColumns).set({ config: { inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: b.domain } }, condition: { match: "all", rules: [{ columnId: b.score, op: "gt", value: 50 }] } } }).where(eq(schema.workbookColumns.id, b.column));
      await db.insert(workbookCells).values({ workbookId: b.id, rowId: b.rows[4]!, columnId: b.column, state: "found", value: "+1 555", foundVia: "skout" });
      const before = await db.select().from(workbookCells).where(eq(workbookCells.workbookId, b.id));

      const all = await preview(u, b);
      expect(all).toMatchObject({
        columnId: b.column,
        scope: "all",
        rows: { selected: 6, toRun: 2, fromCache: 0, rerun: 1, skipped: { missingInput: 2, condition: 1, suppressed: 1, maxCredits: 0, alreadyFilled: 0 } },
        missingInputs: expect.arrayContaining([{ reason: "Needs: company domain", rows: 1 }, { reason: "Needs: a LinkedIn URL, or a name and a company domain", rows: 1 }]),
        dataCredits: { max: 20, typical: null, hitRate: null, perValue: { skout: 10, ownKey: 8 }, available: 100_000 },
        aiActions: { expected: 0 },
        sourcesAvailable: true,
      });
      expect(await preview(u, b, { scope: "empty" })).toMatchObject({ rows: { selected: 5, toRun: 1, rerun: 0, skipped: { alreadyFilled: 1 } }, dataCredits: { max: 10 } });
      expect(await preview(u, b, { scope: "selected", rowIds: [b.rows[0], b.rows[1]] })).toMatchObject({ rows: { selected: 2, toRun: 1 }, dataCredits: { max: 10 } });
      expect((await preview(u, b)).previewToken).toBe(all.previewToken);
      expect(JSON.stringify(all).toLowerCase()).not.toContain("lusha");

      expect(await ledger(u)).toEqual([]);
      expect(await balance(u)).toBe(100_000);
      expect(provider.calls).toEqual([]);
      expect(await db.select().from(workbookCells).where(eq(workbookCells.workbookId, b.id))).toEqual(before);
      expect(await db.select().from(workbookRuns).where(eq(workbookRuns.workbookId, b.id))).toEqual([]);
    });

    it("covers more rows than one window, and the first ten", async () => {
      const u = await user();
      const b = await book(u, names(1_203));
      expect(await preview(u, b)).toMatchObject({ rows: { selected: 1_203, toRun: 1_203 }, dataCredits: { max: 12_030 } });
      expect(await preview(u, b, { scope: "first10" })).toMatchObject({ rows: { selected: 10 }, dataCredits: { max: 100 } });
    });

    it("prices own keys, mixed sources and a column's maximum", async () => {
      const u = await user();
      vi.stubGlobal("fetch", async () => Response.json({}));
      await createIntegrationService(db, config).save(u.workspaceId, "lusha", "own-lusha-key-1234");
      vi.stubGlobal("fetch", fakeFetch(provider));
      const own = { source: "own_key", provider: "lusha", enabled: true };
      const only = await book(u, names(3), { waterfall: { steps: [own, { source: "skout", enabled: false }] } });
      expect((await preview(u, only)).dataCredits.max).toBe(24);
      const mixed = await book(u, names(3), { waterfall: { steps: [own, { source: "skout", enabled: true }] } });
      expect((await preview(u, mixed)).dataCredits.max).toBe(30);
      const capped = await book(u, names(3), { waterfall: { steps: [own, { source: "skout", enabled: true }] }, maxCreditsPerRow: 9 });
      expect((await preview(u, capped)).dataCredits.max).toBe(24);
      const none = await book(u, names(3), { maxCreditsPerRow: 9 });
      expect(await preview(u, none)).toMatchObject({ rows: { toRun: 0, skipped: { maxCredits: 3 } }, dataCredits: { max: 0 } });
      // The own-key run is charged the own-key price, by the own key.
      const { runId } = await start(u, only);
      await work(u, runId);
      expect(provider.calls.every((c) => c.key === "own-lusha-key-1234")).toBe(true);
      expect((await ledger(u)).map((e) => e.amount)).toEqual([-8, -8, -8]);
      expect((await cellsOf(only))[0]).toMatchObject({ foundVia: "own_key:lusha", creditsCharged: 8 });
    });

    it("estimates typical spend from recent results, below the maximum", async () => {
      const u = await user();
      const b = await book(u, [...names(15), ...Array.from({ length: 5 }, (_, i) => `Miss${i}`)]);
      const { runId } = await start(u, b);
      await work(u, runId);
      const next = await preview(u, b);
      expect(next.dataCredits).toMatchObject({ max: 200, hitRate: 0.75, typical: 150 });
    });

    it("counts AI actions apart from Data Credits, and doesn't start AI runs", async () => {
      const u = await user();
      const b = await book(u, names(4));
      const ai = (await call(u, "POST", `/${b.id}/columns`, { name: "AI", type: "ai", config: { prompt: "Say hello", output: { type: "text" } } })).json().data.id;
      const res = await call(u, "POST", `/${b.id}/runs/preview`, { columnId: ai });
      expect(res.json().data).toMatchObject({ rows: { toRun: 4 }, dataCredits: { max: 0, perValue: null }, aiActions: { expected: 4 } });
      expect((await call(u, "POST", `/${b.id}/runs`, { columnId: ai, previewToken: res.json().data.previewToken })).statusCode).toBe(501);
    });
  });

  // ── Starting ───────────────────────────────────────────────────────────────

  describe("starting a run", () => {
    it("reserves, chunk by chunk, exactly the maximum the preview showed", async () => {
      const u = await user();
      const b = await book(u, [...names(7), { name: "NoDomain" }]);
      const reserved: number[] = [];
      const holds = newHolds();
      const watched: WorkbookCreditHolds = { ...holds, reserve: async (input) => (reserved.push(input.amount), holds.reserve(input)) };
      const { runId, preview: seen } = await start(u, b);
      expect(await runOf(u, b, runId)).toMatchObject({ status: "queued", maxCredits: seen.dataCredits.max, rows: 8, creditsUsed: 0 });
      expect(await ledger(u)).toEqual([]);
      expect(queued).toEqual([{ runId, workspaceId: u.workspaceId, delayMs: undefined }]);
      await work(u, runId, engine({ holds: watched, rowsPerChunk: 3 }));
      expect(seen.dataCredits.max).toBe(70);
      expect(reserved.reduce((a, c) => a + c, 0)).toBe(70);
      expect(reserved.length).toBe(3);
    });

    it("starts nothing when anything changed since the preview, and shows the new one", async () => {
      const u = await user();
      const b = await book(u, names(2));
      const stale = async (change: () => Promise<unknown>) => {
        const seen = await preview(u, b);
        await change();
        const res = await call(u, "POST", `/${b.id}/runs`, { columnId: b.column, previewToken: seen.previewToken });
        expect([res.statusCode, res.json().code], res.body).toEqual([409, "PREVIEW_STALE"]);
        expect(res.json().details.preview.previewToken).not.toBe(seen.previewToken);
        return res.json().details.preview;
      };
      expect((await stale(() => call(u, "POST", `/${b.id}/rows`, { cells: { [b.name]: "New", [b.domain]: "acme.com" } }))).dataCredits.max).toBe(30);
      await stale(() => call(u, "PATCH", `/${b.id}/rows/${b.rows[0]}`, { cells: { [b.domain]: "other.com" } }));
      expect((await stale(() => db.insert(entitlements).values({ workspaceId: u.workspaceId, key: "api.price.contacts.phone_find", value: 12, source: "test" }))).dataCredits.max).toBe(36);
      await stale(() => db.update(schema.workbookColumns).set({ config: { inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: b.domain } }, maxCreditsPerRow: 50 } }).where(eq(schema.workbookColumns.id, b.column)));
      expect(await db.select().from(workbookRuns).where(eq(workbookRuns.workbookId, b.id))).toEqual([]);
      expect(await db.select().from(workbookRunRows).innerJoin(workbookRuns, eq(workbookRuns.id, workbookRunRows.runId)).where(eq(workbookRuns.workbookId, b.id))).toEqual([]);
    });

    it("needs a preview, one run per column at a time, something to run, and billing", async () => {
      const u = await user();
      const b = await book(u, names(2));
      expect((await call(u, "POST", `/${b.id}/runs`, { columnId: b.column })).json().code).toBe("PREVIEW_REQUIRED");
      const seen = await preview(u, b);
      const both = await Promise.all([1, 2].map(() => call(u, "POST", `/${b.id}/runs`, { columnId: b.column, previewToken: seen.previewToken })));
      expect(both.map((r) => r.statusCode).sort()).toEqual([202, 409]);
      expect(both.find((r) => r.statusCode === 409)!.json().code).toBe("RUN_ALREADY_ACTIVE");
      const empty = await book(u, [{ name: "NoDomain" }]);
      const nothing = await preview(u, empty);
      expect((await call(u, "POST", `/${empty.id}/runs`, { columnId: empty.column, previewToken: nothing.previewToken })).json().code).toBe("NOTHING_TO_RUN");
      // In production there are no workbook credit holds yet: nothing starts.
      expect(workbookCreditHolds(db, "production")).toBeNull();
      await expect(startRun(db, config, { queue, holds: null }, { workspaceId: u.workspaceId, userId: u.userId }, empty.id, { columnId: empty.column, scope: "all", previewToken: nothing.previewToken })).rejects.toMatchObject({ code: "RUNS_UNAVAILABLE" });
    });
  });

  // ── Running (WB2-050) ──────────────────────────────────────────────────────

  describe("processing", () => {
    it("works in chunks, charges found values only, and keeps going past errors", async () => {
      const u = await user();
      const b = await book(u, ["Ada", "Miss", "Err", "Bo", { name: "NoDomain" }, "Cy", "Dee"]);
      const { runId } = await start(u, b);
      expect(await work(u, runId, engine({ rowsPerChunk: 3 }))).toEqual({ state: "completed" });
      const run = await runOf(u, b, runId);
      expect(run).toMatchObject({ status: "completed", creditsUsed: 40, counts: { queued: 0, running: 0, found: 4, notFound: 1, skipped: 1, error: 1 } });
      expect(JSON.stringify(run).toLowerCase()).not.toContain("lusha");
      const cells = await cellsOf(b);
      expect(cells.map((c) => c!.state)).toEqual(["found", "not_found", "error", "found", "needs_input", "found", "found"]);
      expect(cells[0]).toMatchObject({ value: phoneFor("Ada"), foundVia: "skout", creditsCharged: 10, errorCode: null });
      expect(cells[4]).toMatchObject({ errorCode: "needs_company_domain", creditsCharged: 0 });
      expect(provider.calls).toHaveLength(6);
      await expectChargedOnce(u, b);
      const rows = (await call(u, "GET", `/${b.id}/rows`)).json().data;
      expect(rows[4].cells[b.column]).toMatchObject({ state: "needs_input", reason: "Needs: company domain" });
      expect((await call(u, "GET", `/${b.id}/rows`)).body.toLowerCase()).not.toContain("lusha");
      const events = await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, b.id), inArray(auditLogs.action, ["workbook.run.started", "workbook.run.finished"])));
      expect(events).toHaveLength(2);
      expect((await call(u, "GET", `/${b.id}/runs`)).json().data.map((r: { id: string }) => r.id)).toEqual([runId]);
    });

    it("skips rows failing the condition without calling or charging, judged as the row is now", async () => {
      const u = await user();
      const b = await book(u, [{ name: "Hi", domain: "acme.com", score: 90 }, { name: "Lo", domain: "acme.com", score: 10 }, { name: "Later", domain: "acme.com", score: 90 }, { name: "Cleared", domain: "acme.com", score: 90 }]);
      await db.update(schema.workbookColumns).set({ config: { inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: b.domain } }, condition: { match: "all", rules: [{ columnId: b.score, op: "gte", value: 50 }] } } }).where(eq(schema.workbookColumns.id, b.column));
      const { runId, preview: seen } = await start(u, b);
      expect(seen.rows).toMatchObject({ toRun: 3, skipped: { condition: 1 } });
      await call(u, "PATCH", `/${b.id}/rows/${b.rows[2]}`, { cells: { [b.score]: 1 } });
      await call(u, "PATCH", `/${b.id}/rows/${b.rows[3]}`, { cells: { [b.domain]: "" } });
      await work(u, runId);
      expect((await cellsOf(b)).map((c) => [c!.state, c!.errorCode])).toEqual([["found", null], ["skipped", "condition"], ["skipped", "condition"], ["needs_input", "needs_company_domain"]]);
      expect(provider.calls.map((c) => c.name)).toEqual(["hi"]);
      await expectChargedOnce(u, b);
    });

    it("never calls or charges for someone who opted out, before or during the run", async () => {
      const u = await user();
      await db.insert(suppressions).values({ workspaceId: u.workspaceId, email: "before@acme.com" });
      const b = await book(u, [{ name: "Before", domain: "acme.com", email: "before@acme.com" }, { name: "During", domain: "acme.com", email: "during@acme.com" }, "Fine"]);
      const { runId } = await start(u, b);
      await db.insert(suppressions).values({ workspaceId: u.workspaceId, email: "during@acme.com" });
      await work(u, runId);
      expect(provider.calls.map((c) => c.name)).toEqual(["fine"]);
      expect((await cellsOf(b)).map((c) => [c!.state, c!.errorCode])).toEqual([["skipped", "suppressed"], ["skipped", "suppressed"], ["found", null]]);
      await expectChargedOnce(u, b);
    });

    it("keeps the provider order and prices it started with", async () => {
      const u = await user();
      const b = await book(u, names(4));
      const { runId } = await start(u, b);
      await db.insert(entitlements).values({ workspaceId: u.workspaceId, key: "api.price.contacts.phone_find", value: 99, source: "test" });
      await db.update(schema.workbookColumns).set({ config: { inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: b.domain } }, waterfall: { steps: [{ source: "skout", enabled: false }] } } }).where(eq(schema.workbookColumns.id, b.column));
      await work(u, runId, engine({ rowsPerChunk: 2 }));
      expect((await ledger(u)).map((e) => e.amount)).toEqual([-10, -10, -10, -10]);
    });

    it("replaces a filled value only with a different one, and charges only for that", async () => {
      const u = await user();
      const b = await book(u, ["Same", "Old", "Miss"]);
      await db.insert(workbookCells).values([
        { workbookId: b.id, rowId: b.rows[0]!, columnId: b.column, state: "found", value: phoneFor("Same"), foundVia: "skout" },
        { workbookId: b.id, rowId: b.rows[1]!, columnId: b.column, state: "found", value: "+1000", foundVia: "skout" },
        { workbookId: b.id, rowId: b.rows[2]!, columnId: b.column, state: "found", value: "+2000", foundVia: "skout" },
      ]);
      const { runId } = await start(u, b);
      await work(u, runId);
      expect((await cellsOf(b)).map((c) => [c!.state, c!.value])).toEqual([["found", phoneFor("Same")], ["found", phoneFor("Old")], ["found", "+2000"]]);
      expect((await ledger(u)).map((e) => e.referenceId!.split(":")[5])).toEqual([String(b.rows[1])]);
    });

    it("runs several columns and workbooks side by side", async () => {
      const u = await user();
      const first = await book(u, names(6));
      const second = await book(u, names(5));
      const other = await first.phone({}, "Phone 2");
      const a = await start(u, first);
      const c = await start(u, second);
      const seen = await preview(u, first, { columnId: other });
      const d = (await call(u, "POST", `/${first.id}/runs`, { columnId: other, previewToken: seen.previewToken })).json().data.id as string;
      const holds = newHolds();
      const done = await Promise.all([a.runId, c.runId, d].map((id) => work(u, id, engine({ holds, rowsPerChunk: 2 }))));
      expect(done.map((o) => o.state)).toEqual(["completed", "completed", "completed"]);
      expect(await ledger(u)).toHaveLength(17);
      expect(await balance(u)).toBe(100_000 - 170);
    });

    it("does nothing with another workspace's run", async () => {
      const u = await user();
      const stranger = await user();
      const b = await book(u, names(2));
      const { runId } = await start(u, b);
      expect(await processRunChunk(engine(), stranger.workspaceId, runId)).toEqual({ state: "stopped" });
      expect(provider.calls).toEqual([]);
      expect((await call(stranger, "GET", `/${b.id}/runs/${runId}`)).statusCode).toBe(404);
      expect((await call(stranger, "POST", `/${b.id}/runs/${runId}/cancel`, {})).statusCode).toBe(404);
      expect((await runOf(u, b, runId)).status).toBe("queued");
    });

    it("pauses, with the reason, when the starter loses permission or a limit is reached", async () => {
      const u = await user();
      const b = await book(u, names(5));
      const { runId } = await start(u, b);
      await setWorkbookCreditLimit(db, { workspaceId: u.workspaceId, userId: u.userId }, null, 25);
      expect(await work(u, runId, engine({ rowsPerChunk: 2 }))).toMatchObject({ state: "paused" });
      let run = await runOf(u, b, runId);
      expect(run).toMatchObject({ status: "paused", creditsUsed: 20, counts: { found: 2, queued: 3 } });
      expect(run.pauseReason).toContain("monthly workbook limit of 25");
      expect(await processRunChunk(engine(), u.workspaceId, runId)).toEqual({ state: "stopped" });
      await setWorkbookCreditLimit(db, { workspaceId: u.workspaceId, userId: u.userId }, null, null);

      await db.update(creditBalances).set({ balance: 15 }).where(eq(creditBalances.workspaceId, u.workspaceId));
      await call(u, "POST", `/${b.id}/runs/${runId}/resume`, {});
      expect(await work(u, runId, engine({ rowsPerChunk: 2 }))).toMatchObject({ state: "paused" });
      expect((await runOf(u, b, runId)).pauseReason).toContain("Not enough Data Credits");
      await db.update(creditBalances).set({ balance: 100_000 - 20 }).where(eq(creditBalances.workspaceId, u.workspaceId));

      const roles = await db.select().from(workspaceMemberRoles).where(and(eq(workspaceMemberRoles.workspaceId, u.workspaceId), eq(workspaceMemberRoles.userId, u.userId)));
      await call(u, "POST", `/${b.id}/runs/${runId}/resume`, {});
      await db.delete(workspaceMemberRoles).where(and(eq(workspaceMemberRoles.workspaceId, u.workspaceId), eq(workspaceMemberRoles.userId, u.userId)));
      expect(await work(u, runId)).toMatchObject({ state: "paused" });
      await db.insert(workspaceMemberRoles).values(roles);
      invalidateWorkspaceAccess(u.workspaceId);
      await call(u, "POST", `/${b.id}/runs/${runId}/resume`, {});
      expect(await work(u, runId)).toEqual({ state: "completed" });
      expect(provider.calls).toHaveLength(5);
      await expectChargedOnce(u, b);
      run = await runOf(u, b, runId);
      expect(run).toMatchObject({ status: "completed", creditsUsed: 50, pauseReason: null });
    });
  });

  describe("pause, resume and cancel", () => {
    it("stops where it is on pause, delivers kept answers on resume without asking again", async () => {
      const u = await user();
      const b = await book(u, names(6));
      const { runId } = await start(u, b);
      let paused = false;
      const outcome = await processRunChunk(
        engine({ concurrency: 1, hooks: { afterAnswer: async () => {
          if (provider.calls.length === 3 && !paused) { paused = true; await call(u, "POST", `/${b.id}/runs/${runId}/pause`, {}); }
        } } }),
        u.workspaceId,
        runId
      );
      expect(outcome).toEqual({ state: "stopped" });
      expect(await runOf(u, b, runId)).toMatchObject({ status: "paused", creditsUsed: 20, counts: { found: 2, running: 1 } });
      expect((await call(u, "POST", `/${b.id}/runs/${runId}/pause`, {})).statusCode).toBe(200);
      queued.length = 0;
      expect((await call(u, "POST", `/${b.id}/runs/${runId}/resume`, {})).json().data.status).toBe("queued");
      expect(queued.map((j) => j.delayMs)).toEqual([undefined, 15_000]);
      await work(u, runId);
      expect(provider.calls).toHaveLength(6);
      await expectChargedOnce(u, b);
    });

    it("without a queue, refuses to resume a paused run, and answers other states as they are", async () => {
      const u = await user();
      const b = await book(u, names(2));
      const { runId } = await start(u, b);
      const resume = () => call(u, "POST", `/${b.id}/runs/${runId}/resume`, {});
      useWorkbookV2RunQueue({ ...queue, ready: async () => false });
      try {
        // Queued already: nothing to do.
        expect((await resume()).statusCode).toBe(200);
        await call(u, "POST", `/${b.id}/runs/${runId}/pause`, {});
        expect((await resume()).json().code).toBe("RUNS_UNAVAILABLE");
        expect((await runOf(u, b, runId)).status).toBe("paused");
        // Cancelling needs no queue.
        expect((await call(u, "POST", `/${b.id}/runs/${runId}/cancel`, {})).statusCode).toBe(200);
        expect((await resume()).json().code).toBe("RUN_STATE_CONFLICT");
        const seen = await preview(u, b);
        expect((await call(u, "POST", `/${b.id}/runs`, { columnId: b.column, previewToken: seen.previewToken })).json().code).toBe("RUNS_UNAVAILABLE");
      } finally {
        useWorkbookV2RunQueue(queue);
      }
    });

    it("keeps finished cells on cancel, releases the rest and charges nothing more", async () => {
      const u = await user();
      const b = await book(u, names(6));
      const { runId } = await start(u, b);
      const holds = newHolds();
      const released: number[] = [];
      const watched: WorkbookCreditHolds = { ...holds, release: async (id) => { const r = await holds.release(id); released.push(r.released); return r; } };
      await processRunChunk(
        engine({ holds: watched, concurrency: 1, hooks: { afterAnswer: async () => {
          if (provider.calls.length === 3) await call(u, "POST", `/${b.id}/runs/${runId}/cancel`, {});
        } } }),
        u.workspaceId,
        runId
      );
      expect(await runOf(u, b, runId)).toMatchObject({ status: "cancelled", creditsUsed: 20, counts: { found: 2, queued: 0, cancelled: 4 } });
      expect(released).toEqual([40]);
      expect((await cellsOf(b)).map((c) => c?.state)).toEqual(["found", "found", undefined, undefined, undefined, undefined]);
      expect(await processRunChunk(engine(), u.workspaceId, runId)).toEqual({ state: "stopped" });
      expect((await call(u, "POST", `/${b.id}/runs/${runId}/resume`, {})).json().code).toBe("RUN_STATE_CONFLICT");
      await expectChargedOnce(u, b);
      // The column is free for a new run.
      await start(u, b, { scope: "empty" });
    });
  });

  // ── Crashes, retries and duplicates ────────────────────────────────────────

  const expire = (runId: string) => db.update(workbookRuns).set({ leaseExpiresAt: daysAgo(1), updatedAt: daysAgo(1) }).where(eq(workbookRuns.id, runId));

  describe("stopping at the worst moments", () => {
    it.each(["afterAnswer", "beforeCommit"] as const)("%s: finishes on retry without asking or charging twice", async (moment) => {
      const u = await user();
      const b = await book(u, names(5));
      const { runId } = await start(u, b);
      let crashed = false;
      const dies = (rowId: number) => {
        if (!crashed && rowId === b.rows[2]) { crashed = true; throw new Error("worker died"); }
      };
      await expect(work(u, runId, engine({ concurrency: 1, hooks: { [moment]: dies } }))).rejects.toThrow("worker died");
      expect(await ledger(u)).toHaveLength(2);
      expect((await cellsOf(b))[2]!.state).toBe("running");
      await work(u, runId);
      expect(provider.calls).toHaveLength(5);
      await expectChargedOnce(u, b);
      expect(await runOf(u, b, runId)).toMatchObject({ status: "completed", creditsUsed: 50, counts: { found: 5, queued: 0 } });
    });

    it("asks again only for a row whose answer was never kept", async () => {
      const u = await user();
      const b = await book(u, names(3));
      const { runId } = await start(u, b);
      await db.update(workbookRunRows).set({ status: "calling", attempts: 1 }).where(and(eq(workbookRunRows.runId, runId), eq(workbookRunRows.rowId, b.rows[1]!)));
      await work(u, runId);
      expect(provider.calls).toHaveLength(3);
      await expectChargedOnce(u, b);
    });

    it("leaves a run to the worker still on it when resumed at once", async () => {
      const u = await user();
      const b = await book(u, names(2));
      const { runId } = await start(u, b);
      await db.update(workbookRuns).set({ status: "paused", leaseOwner: "still-here", leaseExpiresAt: new Date(Date.now() + 60_000) }).where(eq(workbookRuns.id, runId));
      await call(u, "POST", `/${b.id}/runs/${runId}/resume`, {});
      expect(await processRunChunk(engine(), u.workspaceId, runId)).toEqual({ state: "stopped" });
      expect(provider.calls).toEqual([]);
    });

    it("gives up, without charging, on an answer that can never be stored", async () => {
      const u = await user();
      const b = await book(u, names(2));
      const { runId } = await start(u, b);
      const poison = (rowId: number) => { if (rowId === b.rows[0]) throw new Error("cannot store"); };
      const deps = engine({ concurrency: 1, hooks: { beforeCommit: poison } });
      let outcome: ChunkOutcome | undefined;
      for (let i = 0; i < 10 && outcome?.state !== "completed"; i += 1) outcome = await work(u, runId, deps).catch(() => undefined);
      // The give-up goes through the same store, which here always fails for that row.
      const healed = await work(u, runId);
      expect(healed).toEqual({ state: "completed" });
      expect((await cellsOf(b))[0]).toMatchObject({ state: "error", creditsCharged: 0 });
      expect(provider.calls).toHaveLength(2);
      await expectChargedOnce(u, b);
    });

    it("gives up on a row that keeps killing its worker", async () => {
      const u = await user();
      const b = await book(u, names(2));
      const { runId } = await start(u, b);
      await db.update(workbookRunRows).set({ status: "calling", attempts: 5 }).where(and(eq(workbookRunRows.runId, runId), eq(workbookRunRows.rowId, b.rows[0]!)));
      await work(u, runId);
      expect((await cellsOf(b))[0]).toMatchObject({ state: "error", errorCode: "provider_error" });
      expect(provider.calls).toHaveLength(1);
    });

    it("lets one worker at a time have a run, however often its job is delivered", async () => {
      const u = await user();
      const b = await book(u, names(8));
      const { runId } = await start(u, b);
      provider.delayMs = 20;
      const outcomes = await Promise.all(Array.from({ length: 5 }, () => processRunChunk(engine(), u.workspaceId, runId)));
      expect(outcomes.map((o) => o.state).sort()).toEqual(["completed", "stopped", "stopped", "stopped", "stopped"]);
      expect(await processRunChunk(engine(), u.workspaceId, runId)).toEqual({ state: "stopped" });
      expect(provider.calls).toHaveLength(8);
      await expectChargedOnce(u, b);
    });

    it("is taken over only after the lease runs out, and the sweeper queues it again", async () => {
      const u = await user();
      const b = await book(u, names(2));
      const { runId } = await start(u, b);
      await db.update(workbookRuns).set({ status: "running", leaseOwner: "gone", leaseExpiresAt: new Date(Date.now() + 60_000), updatedAt: daysAgo(1) }).where(eq(workbookRuns.id, runId));
      expect(await processRunChunk(engine(), u.workspaceId, runId)).toEqual({ state: "stopped" });
      queued.length = 0;
      await sweepWorkbookV2Runs(engine(), queue);
      expect(queued.some((j) => j.runId === runId)).toBe(false);
      await expire(runId);
      await sweepWorkbookV2Runs(engine(), queue);
      expect(queued.some((j) => j.runId === runId && j.workspaceId === u.workspaceId)).toBe(true);
      expect(await handleWorkbookV2RunJob(engine(), queue, { runId, workspaceId: u.workspaceId })).toEqual({ state: "completed" });
      await expectChargedOnce(u, b);
    });

    it("finishes a run whose worker process was killed midway, charging no row twice", async () => {
      const u = await user();
      const b = await book(u, names(40));
      const { runId } = await start(u, b);
      const script = fileURLToPath(new URL("../test/workbook-run-crash-worker.ts", import.meta.url));
      const child = spawn(process.execPath, ["--import", "tsx", script, u.workspaceId, runId], { env: process.env, cwd: fileURLToPath(new URL("../..", import.meta.url)) });
      let calls = 0;
      let errors = "";
      child.stderr.on("data", (d) => (errors += d));
      const killed = new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, signal) => resolve(signal)));
      child.stdout.on("data", (d) => {
        calls += String(d).split("\n").filter((l) => l.startsWith("CALL")).length;
        if (calls >= 17) child.kill("SIGKILL");
      });
      expect(await killed, errors).toBe("SIGKILL");
      const midway = await runOf(u, b, runId);
      expect(midway.status).toBe("running");
      expect(midway.counts.found).toBeGreaterThan(0);
      expect(midway.counts.found).toBeLessThan(40);

      await expire(runId);
      expect(await work(u, runId, engine({ rowsPerChunk: 7 }))).toEqual({ state: "completed" });
      expect(await runOf(u, b, runId)).toMatchObject({ creditsUsed: 400, counts: { found: 40, queued: 0, running: 0 } });
      await expectChargedOnce(u, b);
      // Only rows that were being asked about when it died could be asked again.
      expect(calls + provider.calls.length).toBeLessThanOrEqual(40 + 3);
    }, 60_000);
  });

  // ── Rate limits ────────────────────────────────────────────────────────────

  describe("provider rate limits", () => {
    it("waits for a turn when a provider's minute is used up", async () => {
      const u = await user();
      const b = await book(u, names(5));
      const { runId } = await start(u, b);
      let now = new Date("2026-11-30T10:00:00Z");
      const waits: number[] = [];
      const throttle = await createProviderThrottle({ ...config, WORKBOOK_PROVIDER_RATE_LIMITS: '{"lusha":2}' }, {
        limiter: createMemoryRateLimiter(),
        now: () => now,
        sleep: async (ms) => { waits.push(ms); now = new Date(now.getTime() + ms); },
      });
      await work(u, runId, engine({ throttle, concurrency: 1 }));
      expect(provider.calls).toHaveLength(5);
      expect(waits).toEqual([60_000, 60_000]);
    });

    it("tries a row again later when the provider says it is too fast, then settles it", async () => {
      const u = await user();
      const b = await book(u, ["Busy", "Ada"]);
      const { runId } = await start(u, b);
      provider.busy = 1;
      const first = await processRunChunk(engine(), u.workspaceId, runId);
      expect(first).toMatchObject({ state: "delayed" });
      expect((first as { delayMs: number }).delayMs).toBeGreaterThan(20_000);
      expect(await ledger(u)).toHaveLength(1);
      await db.update(workbookRunRows).set({ notBefore: daysAgo(1) }).where(eq(workbookRunRows.runId, runId));
      expect(await work(u, runId)).toEqual({ state: "completed" });
      expect((await cellsOf(b))[0]).toMatchObject({ state: "found" });
      await expectChargedOnce(u, b);

      const never = await book(u, ["Busy"]);
      const again = await start(u, never);
      provider.busy = 99;
      for (let i = 0; i < 3; i += 1) {
        await processRunChunk(engine(), u.workspaceId, again.runId);
        await db.update(workbookRunRows).set({ notBefore: daysAgo(1) }).where(eq(workbookRunRows.runId, again.runId));
      }
      expect((await runOf(u, never, again.runId)).status).toBe("completed");
      expect((await cellsOf(never))[0]).toMatchObject({ state: "error", creditsCharged: 0 });
    });
  });

  // ── Reuse (WB2-046) ────────────────────────────────────────────────────────

  describe("reusing what Skout holds", () => {
    /** A prospect of the workspace with a stored phone number, `age` days old. */
    async function prospect(u: User, name: string, age: number | null, number = "+14155550000") {
      const prospectId = `run-${randomUUID()}`;
      await db.insert(prospectActivations).values({ workspaceId: u.workspaceId, prospectId, companyId: prospectId, snapshot: { fullName: name, companyDomain: "acme.com" } });
      if (age !== null) {
        const [job] = await db.insert(enrichmentJobs).values({ workspaceId: u.workspaceId, prospectId, status: "completed", completedAt: daysAgo(age) }).returning();
        await db.insert(enrichmentResults).values({ enrichmentJobId: job!.id, workspaceId: u.workspaceId, prospectId, fieldName: "phone", fieldValue: number, sourceProvider: "datagma", createdAt: daysAgo(age) });
      }
      return prospectId;
    }

    it("copies a fresh value for free, without calling or reserving", async () => {
      const u = await user();
      const id = await prospect(u, "Fresh", 5);
      const b = await book(u, [{ name: "Fresh", domain: "acme.com", prospectId: id }]);
      const reserved: number[] = [];
      const holds = newHolds();
      const { runId, preview: seen } = await start(u, b);
      expect(seen).toMatchObject({ rows: { toRun: 0, fromCache: 1 }, dataCredits: { max: 0 } });
      await work(u, runId, engine({ holds: { ...holds, reserve: async (i) => (reserved.push(i.amount), holds.reserve(i)) } }));
      const [cell] = await cellsOf(b);
      expect(cell).toMatchObject({ state: "found", value: "+14155550000", foundVia: "cache", creditsCharged: 0 });
      expect(cell!.internalProvenance).toMatchObject({ reusedFrom: "contact_data", provider: "datagma", observedAt: expect.any(String) });
      expect(provider.calls).toEqual([]);
      expect(await ledger(u)).toEqual([]);
      expect(reserved).toEqual([0]);
      expect((await call(u, "GET", `/${b.id}/rows`)).body.toLowerCase()).not.toContain("datagma");
    });

    it("looks up as usual for anything stale, someone else's, another workspace's or missing", async () => {
      const u = await user();
      const other = await user();
      const stale = await prospect(u, "Stale", 31);
      const person = await prospect(u, "Real Person", 2);
      const elsewhere = await prospect(other, "Elsewhere", 2);
      await db.insert(prospectActivations).values({ workspaceId: u.workspaceId, prospectId: elsewhere, companyId: elsewhere, snapshot: { fullName: "Elsewhere", companyDomain: "acme.com" } });
      const none = await prospect(u, "Nothing", null);
      const b = await book(u, [
        { name: "Stale", domain: "acme.com", prospectId: stale },
        { name: "Someone Else", domain: "acme.com", prospectId: person },
        { name: "Elsewhere", domain: "acme.com", prospectId: elsewhere },
        { name: "Nothing", domain: "acme.com", prospectId: none },
        { name: "Unlinked", domain: "acme.com" },
      ]);
      const { runId, preview: seen } = await start(u, b);
      expect(seen.rows).toMatchObject({ toRun: 5, fromCache: 0 });
      await work(u, runId);
      expect(provider.calls).toHaveLength(5);
      expect((await cellsOf(b)).every((c) => c!.foundVia === "skout")).toBe(true);
    });

    it("copies what an earlier workbook paid for, for the same person", async () => {
      const u = await user();
      const id = await prospect(u, "Twice", null);
      const first = await book(u, [{ name: "Twice", domain: "acme.com", prospectId: id }]);
      await work(u, (await start(u, first)).runId);
      const second = await book(u, [{ name: "Twice", domain: "acme.com", prospectId: id }]);
      const { runId, preview: seen } = await start(u, second);
      expect(seen.rows).toMatchObject({ fromCache: 1 });
      await work(u, runId);
      expect((await cellsOf(second))[0]).toMatchObject({ foundVia: "cache", value: phoneFor("Twice"), creditsCharged: 0 });
      expect(provider.calls).toHaveLength(1);
      expect(await ledger(u)).toHaveLength(1);
      // Once it is older than 30 days it is looked up again.
      await db.update(workbookCells).set({ internalProvenance: { retrievedAt: daysAgo(31).toISOString() } }).where(eq(workbookCells.workbookId, first.id));
      const third = await book(u, [{ name: "Twice", domain: "acme.com", prospectId: id }]);
      expect((await preview(u, third)).rows).toMatchObject({ toRun: 1, fromCache: 0 });
    });

    it("reuses a company's domain only for the company that was asked about", async () => {
      const u = await user();
      const id = await prospect(u, "Corp", null);
      const b = await book(u, [{ name: "Corp", domain: "acme.com", prospectId: id }]);
      const column = (await call(u, "POST", `/${b.id}/columns`, { name: "Site", type: "enrichment", operation: "company_domain", config: { inputs: { companyName: { columnId: b.name } } } })).json().data.id as string;
      await db.insert(workbookCells).values({ workbookId: b.id, rowId: b.rows[0]!, columnId: column, state: "found", value: "corp.com", foundVia: "skout", internalProvenance: { retrievedAt: new Date().toISOString(), inputs: { companyName: "Corp" } } });
      /** A new workbook asking about `company` for the same prospect. */
      const asking = async (company: string) => {
        const w = await book(u, [{ name: company, prospectId: id }]);
        const col = (await call(u, "POST", `/${w.id}/columns`, { name: "Site", type: "enrichment", operation: "company_domain", config: { inputs: { companyName: { columnId: w.name } } } })).json().data.id as string;
        return (await preview(u, w, { columnId: col })).rows;
      };
      expect(await asking("Corp")).toMatchObject({ fromCache: 1, toRun: 0 });
      expect(await asking("Other Corp")).toMatchObject({ fromCache: 0, toRun: 1 });
    });

    it("carries on as usual when the lookup fails", async () => {
      const u = await user();
      const id = await prospect(u, "Fresh", 5);
      const b = await book(u, [{ name: "Fresh", domain: "acme.com", prospectId: id }]);
      reuseBroken.on = true;
      const { runId, preview: seen } = await start(u, b);
      expect(seen.rows).toMatchObject({ toRun: 1, fromCache: 0 });
      expect(await work(u, runId)).toEqual({ state: "completed" });
      expect(provider.calls).toHaveLength(1);
      await expectChargedOnce(u, b);
    });
  });

  // ── Mapping suggestions (WB2-047) ──────────────────────────────────────────

  it("suggests a mapping from the workbook's columns", async () => {
    const u = await user();
    const b = await book(u, []);
    const res = await call(u, "GET", `/${b.id}/columns/input-suggestions?operation=find_phone`);
    expect(res.json().data).toEqual({ inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: b.domain } }, ambiguous: [] });
    expect((await call(u, "GET", `/${b.id}/columns/input-suggestions?operation=nope`)).statusCode).toBe(422);
    const blocked = await call(u, "DELETE", `/${b.id}/columns/${b.name}`);
    expect([blocked.statusCode, blocked.json().code]).toEqual([409, "COLUMN_IN_USE"]);
  });
});
