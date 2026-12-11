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
import { createDb, reconcileWorkbookCredits, schema, type OpenWorkbookHold, type WorkbookFinding } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { loadEnv, type Env } from "../config/env.js";
import { buildApp } from "../app.js";
import { createMemoryRateLimiter } from "../lib/public-rate-limit.js";
import { workbookCreditHolds, type WorkbookCreditHolds } from "../services/workbook-credit-holds.js";
import { createSharedWorkbookCreditHolds } from "../services/workbook-shared-holds.js";
import { availableCredits } from "../services/api-credits.service.js";

import { setWorkbookCreditLimit } from "../services/workbook-credit-limits.service.js";
import { createProviderThrottle } from "../services/workbook-provider-throttle.js";
import { processRunChunk, startRun, type ChunkOutcome, type EngineDeps } from "../services/workbook-run-engine.js";
import { createIntegrationService } from "../services/integration.service.js";
import { RUN_TEST_PROVIDERS, fakeFetch, phoneFor, type FakeProvider } from "../test/workbook-run-providers.js";
import { switchWorkbooksV2Off } from "../test/workbooks-v2-off.js";
import { handleWorkbookV2RunJob, sweepWorkbookV2Runs } from "../workers/workbook-run.worker.js";
import { earlierCells, findReusable } from "../services/workbook-reuse.service.js";
import { PLAN_WINDOW } from "../services/workbook-run-planner.js";
import { useWorkbookV2RunQueue } from "../workers/workbook-run.queue.js";
import { CHANGE_RETENTION_MS, decodeCursor, encodeCursor, pruneCellChanges, recordCellChanges } from "../services/workbook-cell-changes.js";
import { CHANGE_LIMIT, readChanges } from "../services/workbook-live.service.js";
import { EMAIL_ATTEMPTS, NOTIFICATION_TYPE, notifyRunFinished, notifyUnannouncedRuns } from "../services/workbook-run-notifications.service.js";
import { MAX_OPEN_PER_USER, liveTiming } from "./workbook-v2-live.routes.js";

const reuseBroken = vi.hoisted(() => ({ on: false }));
vi.mock("../services/enrichment/contact-data.service.js", async (original) => {
  const real = await original<typeof import("../services/enrichment/contact-data.service.js")>();
  return { ...real, getReusableContacts: async (...args: Parameters<typeof real.getReusableContacts>) => {
    if (reuseBroken.on) throw new Error("lookup down");
    return real.getReusableContacts(...args);
  } };
});

const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string; text: string; html: string }>, answer: "send" as "send" | "fail" | "off" }));
vi.mock("../services/workbook-reuse.service.js", async (original) => {
  const real = await original<typeof import("../services/workbook-reuse.service.js")>();
  // Counted: how often a plan sets out to read the workspace's earlier cells.
  return { ...real, earlierCells: vi.fn(real.earlierCells) };
});
vi.mock("../services/mail.service.js", async (original) => ({
  ...(await original<typeof import("../services/mail.service.js")>()),
  sendMail: async (_config: unknown, options: { to: string; subject: string; text: string; html: string }) => {
    if (mail.answer === "fail") throw new Error("smtp down");
    if (mail.answer === "off") return { sent: false };
    mail.sent.push(options);
    return { sent: true };
  },
}));

/** WB2-046 to WB2-051: from a preview to charged cells, through workers that stop at every awkward moment. */
const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);
const { users, workspaceMembers, workspaceMemberRoles, entitlements, workbookCells, workbookRuns, workbookRunRows, creditBalances, creditTransactions, suppressions, contacts, prospectActivations, enrichmentJobs, enrichmentResults, auditLogs, workbooks, creditHolds } = schema;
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
  /** For the reconciliation at the end: every workspace made here, and fixtures. */
  const workspacesMade: string[] = [];
  /** Workspaces whose run history a test wrote by hand, with no charges behind it. */
  const handWritten = new Set<string>();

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
    workspacesMade.push(m!.workspaceId);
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
    const { confirmOverwrite, ...choice } = extra;
    const seen = await preview(u, b, choice);
    const res = await call(u, "POST", `/${b.id}/runs`, { columnId: b.column, ...choice, ...(confirmOverwrite !== undefined ? { confirmOverwrite } : {}), previewToken: seen.previewToken });
    expect(res.statusCode, res.body).toBe(202);
    return { runId: res.json().data.id as string, preview: seen };
  };
  /** The shared reservation table: what one instance holds, every other sees. */
  const newHolds = () => createSharedWorkbookCreditHolds(db);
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
  const holdsOf = (runId: string) => db.select().from(creditHolds).where(eq(creditHolds.runId, runId)).orderBy(asc(creditHolds.chunk));

  // ── Rollback: Workbooks V2 switched off while a run is working (WB2-116) ────

  describe("switching Workbooks V2 off mid-run", () => {
    const OFF = "Workbooks V2 is switched off for this workspace.";
    const setSwitch = async (u: User, on: boolean) => {
      if (on) await db.update(entitlements).set({ value: true }).where(and(eq(entitlements.workspaceId, u.workspaceId), eq(entitlements.key, "feature.workbooks_v2")));
      else await switchWorkbooksV2Off(db, u.workspaceId);
      invalidateWorkspaceAccess(u.workspaceId);
    };

    it("starts no further lookup and charges nothing more, then charges once when switched on and resumed", async () => {
      const u = await user();
      const b = await book(u, names(10));
      const { runId } = await start(u, b);
      let answered = 0;
      const deps = engine({ concurrency: 1, hooks: { afterAnswer: async () => void (++answered === 3 && (await setSwitch(u, false))) } });
      expect(await processRunChunk(deps, u.workspaceId, runId)).toEqual({ state: "paused", reason: OFF });
      // Two values were charged before the switch went off. The third answer arrived after it: kept, not charged.
      expect(provider.calls).toHaveLength(3);
      expect(await ledger(u)).toHaveLength(2);
      // Switching on starts nothing by itself.
      await setSwitch(u, true);
      expect(await processRunChunk(engine(), u.workspaceId, runId)).toEqual({ state: "stopped" });
      expect(provider.calls).toHaveLength(3);
      expect((await call(u, "POST", `/${b.id}/runs/${runId}/resume`, {})).statusCode).toBe(200);
      expect(await work(u, runId)).toEqual({ state: "completed" });
      // The kept answer is not asked for again, and every value is charged exactly once.
      expect(provider.calls).toHaveLength(10);
      await expectChargedOnce(u, b);
    });

    it("stops a block of rows at once, however many are left in it", async () => {
      const u = await user();
      const b = await book(u, names(60));
      const { runId } = await start(u, b);
      let stored = 0;
      let chargedAtSwitch = -1;
      const deps = engine({
        hooks: {
          afterAnswer: async () => {
            if (++stored !== 10) return;
            await setSwitch(u, false);
            chargedAtSwitch = (await ledger(u)).length;
          },
        },
      });
      expect(await processRunChunk(deps, u.workspaceId, runId)).toEqual({ state: "paused", reason: OFF });
      // Rows already being looked up may finish their lookup (five at once); none is charged after the switch, bar one
      // whose charge was committing as it went off.
      expect(provider.calls.length).toBeLessThanOrEqual(15);
      expect((await ledger(u)).length - chargedAtSwitch).toBeLessThanOrEqual(1);
    });
  });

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
      // Other people: the same ones would now be copied free from what this run found (WB2-046).
      const next = await preview(u, await book(u, Array.from({ length: 20 }, (_, i) => `Other${i}`)));
      expect(next.dataCredits).toMatchObject({ max: 200, hitRate: 0.75, typical: 150 });
    });

    it("counts AI actions apart from Data Credits", async () => {
      const u = await user();
      const b = await book(u, names(4));
      const ai = (await call(u, "POST", `/${b.id}/columns`, { name: "AI", type: "ai", config: { prompt: "Say hello", output: { type: "text" } } })).json().data.id;
      const res = await call(u, "POST", `/${b.id}/runs/preview`, { columnId: ai });
      expect(res.json().data).toMatchObject({ rows: { toRun: 4 }, dataCredits: { max: 0, perValue: null }, aiActions: { expected: 4 } });
      // This server has no AI access set up.
      expect((await call(u, "POST", `/${b.id}/runs`, { columnId: ai, previewToken: res.json().data.previewToken })).json().code).toBe("AI_UNAVAILABLE");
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
      // What the table kept: one settled hold a block, together exactly the previewed maximum, charged what the run used.
      const stored = await holdsOf(runId);
      expect(stored.map((h) => h.status)).toEqual(["committed", "committed", "committed"]);
      expect(stored.reduce((a, h) => a + h.amount, 0)).toBe(70);
      expect(stored.reduce((a, h) => a + h.charged, 0)).toBe((await runOf(u, b, runId)).creditsUsed);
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

  /**
   * Why "Running columns is not available yet" is what a live workspace sees (WB2-030): on a deployed server
   * `NODE_ENV` is production, and until `WORKBOOK_CREDIT_HOLDS=shared` is set there are no reservations, so a run is
   * refused before anything starts. Setting it is the billing owner's decision; this pins both sides of it.
   */
  describe("the production switch for runs that spend Data Credits", () => {
    const asDeployed = (holds?: "shared") => ({ ...config, NODE_ENV: "production" as const, WORKBOOK_CREDIT_HOLDS: holds });

    it("refuses a run where the switch is off, charging nothing and leaving the rows alone", async () => {
      const u = await user();
      const b = await book(u, ["Ada", "Bo"]);
      const deployed = asDeployed();
      expect(workbookCreditHolds(db, deployed.NODE_ENV, deployed.WORKBOOK_CREDIT_HOLDS)).toBeNull();

      const seen = await preview(u, b);
      // The preview still works, which is why a person only meets this after setting the run up.
      expect(seen.rows).toMatchObject({ toRun: 2 });
      const holds = workbookCreditHolds(db, deployed.NODE_ENV, deployed.WORKBOOK_CREDIT_HOLDS);
      await expect(
        startRun(db, deployed, { queue, holds }, { workspaceId: u.workspaceId, userId: u.userId }, b.id, { columnId: b.column, scope: "all", previewToken: seen.previewToken })
      ).rejects.toMatchObject({ code: "RUNS_UNAVAILABLE", statusCode: 503 });
      expect((await cellsOf(b)).filter(Boolean)).toEqual([]);
      expect(await ledger(u)).toHaveLength(0);
      expect(await db.select().from(workbookRuns).where(eq(workbookRuns.workbookId, b.id))).toHaveLength(0);
    });

    it("runs for real once the switch is on: cells filled, each found value charged once", async () => {
      const u = await user();
      const b = await book(u, ["Ada", "Miss", "Bo"]);
      const deployed = asDeployed("shared");
      const holds = workbookCreditHolds(db, deployed.NODE_ENV, deployed.WORKBOOK_CREDIT_HOLDS);
      expect(holds).not.toBeNull();

      const before = await balance(u);
      const seen = await preview(u, b);
      const run = await startRun(db, deployed, { queue, holds }, { workspaceId: u.workspaceId, userId: u.userId }, b.id, { columnId: b.column, scope: "all", previewToken: seen.previewToken });
      expect(await work(u, run.id, engine({ config: deployed, holds: holds! }))).toEqual({ state: "completed" });

      // The data itself, not just the answer: two values found and stored, one miss, nothing left reserved.
      const cells = await cellsOf(b);
      expect(cells.map((c) => c!.state)).toEqual(["found", "not_found", "found"]);
      expect([cells[0]!.value, cells[2]!.value]).toEqual([phoneFor("Ada"), phoneFor("Bo")]);
      expect(await runOf(u, b, run.id)).toMatchObject({ status: "completed", counts: { found: 2, notFound: 1, error: 0 } });
      await expectChargedOnce(u, b);
      expect(await balance(u)).toBe(before - 20);
      expect(await holds!.openHolds()).toEqual([]);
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

    it("runs only for people at or above a seniority, \"Seniority is VP or above\" (PRD D8)", async () => {
      const u = await user();
      const b = await book(u, ["Vee", "Chief", "Dee", "Nobody", "Odd"]);
      const level = (await call(u, "POST", `/${b.id}/columns`, { name: "Seniority", type: "input" })).json().data.id as string;
      for (const [i, value] of ["VP", "Founder", "Director", "", "Wizard"].entries()) if (value) await call(u, "PATCH", `/${b.id}/rows/${b.rows[i]}`, { cells: { [level]: value } });
      const condition = { match: "all", rules: [{ columnId: level, op: "seniority_at_least", value: "vp" }] };
      const inputs = { fullName: { columnId: b.name }, companyDomain: { columnId: b.domain } };
      // Through the API, which checks it: a level it doesn't know, or a number column, is refused.
      const set = (rule: Record<string, unknown>) => call(u, "PATCH", `/${b.id}/columns/${b.column}`, { config: { inputs, condition: { match: "all", rules: [rule] } } });
      expect((await set({ columnId: level, op: "seniority_at_least", value: "wizard" })).statusCode).toBe(422);
      expect((await set({ columnId: b.score, op: "seniority_at_least", value: "vp" })).statusCode).toBe(422);
      const saved = await call(u, "PATCH", `/${b.id}/columns/${b.column}`, { config: { inputs, condition } });
      expect(saved.statusCode, saved.body).toBe(200);
      const { runId, preview: seen } = await start(u, b);
      expect(seen.rows).toMatchObject({ toRun: 2, skipped: { condition: 3 } });
      await work(u, runId);
      expect(provider.calls.map((c) => c.name).sort()).toEqual(["chief", "vee"]);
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
      const { runId } = await start(u, b, { confirmOverwrite: true });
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

    it("ends a run stored without settings or rows instead of failing on it for ever", async () => {
      const u = await user();
      const b = await book(u, names(1));
      const [bare] = await db.insert(workbookRuns).values({ workbookId: b.id, columnId: b.column, scope: "all", startedBy: u.userId }).returning({ id: workbookRuns.id });
      expect(await processRunChunk(engine(), u.workspaceId, bare!.id)).toEqual({ state: "completed" });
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

  describe("a partial run on a short balance", () => {
    const startPartial = async (u: User, b: Book, allowPartial: boolean) => {
      const seen = await preview(u, b);
      const res = await call(u, "POST", `/${b.id}/runs`, { columnId: b.column, previewToken: seen.previewToken, ...(allowPartial ? { allowPartial: true } : {}) });
      expect(res.statusCode, res.body).toBe(202);
      return res.json().data.id as string;
    };

    it("runs, in order, as many rows as the balance covers, then pauses; resuming after a top-up finishes the rest", async () => {
      const u = await user(25);
      const b = await book(u, names(5));
      const runId = await startPartial(u, b, true);
      expect(await work(u, runId, engine({ rowsPerChunk: 100 }))).toMatchObject({ state: "paused" });
      expect(await runOf(u, b, runId)).toMatchObject({ creditsUsed: 20, counts: { found: 2, queued: 3 } });
      expect((await runOf(u, b, runId)).pauseReason).toContain("Not enough Data Credits");
      expect(await balance(u)).toBe(5);
      expect((await cellsOf(b)).slice(0, 2).map((c) => c!.state)).toEqual(["found", "found"]);
      await db.update(creditBalances).set({ balance: 1_000 }).where(eq(creditBalances.workspaceId, u.workspaceId));
      await call(u, "POST", `/${b.id}/runs/${runId}/resume`, {});
      expect(await work(u, runId)).toEqual({ state: "completed" });
      expect(await runOf(u, b, runId)).toMatchObject({ creditsUsed: 50, counts: { found: 5, queued: 0 } });
      expect(await balance(u)).toBe(970);
      expect(provider.calls).toHaveLength(5);
    });

    it("runs nothing on a short balance when the person did not choose a partial run", async () => {
      const u = await user(25);
      const b = await book(u, names(5));
      const runId = await startPartial(u, b, false);
      expect(await work(u, runId, engine({ rowsPerChunk: 100 }))).toMatchObject({ state: "paused" });
      expect(await runOf(u, b, runId)).toMatchObject({ creditsUsed: 0, counts: { found: 0, queued: 5 } });
      expect(await balance(u)).toBe(25);
    });

    it("pauses at once when not even one row is covered", async () => {
      const u = await user(9);
      const b = await book(u, names(3));
      const runId = await startPartial(u, b, true);
      expect(await work(u, runId)).toMatchObject({ state: "paused" });
      expect(provider.calls).toHaveLength(0);
      expect(await balance(u)).toBe(9);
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
      expect(await runOf(u, b, runId)).toMatchObject({ status: "cancelled", creditsUsed: 20, counts: { found: 2, queued: 0, running: 0, cancelled: 4 } });
      // The cancel itself freed the 40 credits not spent: the worker's release at the end of its block finds nothing left.
      expect(released).toEqual([0]);
      expect((await holdsOf(runId)).map((h) => [h.status, h.amount, h.charged])).toEqual([["committed", 60, 20]]);
      expect((await availableCredits(db, u.workspaceId)).held).toBe(0);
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

  // ── Billing under competition and interruption (WB2-030, WB2-052) ──────────

  describe("database connections under load (WB2-110)", () => {
    it("writes a run's rows one at a time, so they never queue in the database for the run's own row", async () => {
      const u = await user();
      const b = await book(u, names(10));
      const { runId } = await start(u, b);
      let open = 0;
      let most = 0;
      const watched = new Proxy(db, {
        get: (target, name) =>
          name !== "transaction"
            ? Reflect.get(target, name, target)
            : async (write: Parameters<typeof db.transaction>[0]) => {
                most = Math.max(most, (open += 1));
                try {
                  return await target.transaction(write);
                } finally {
                  open -= 1;
                }
              },
      });
      expect(await work(u, runId, engine({ db: watched, concurrency: 5 }))).toEqual({ state: "completed" });
      expect(most).toBe(1);
      await expectChargedOnce(u, b);
    });
  });

  describe("billing under competition and interruption", () => {
    const funds = (u: User, amount: number) => db.update(creditBalances).set({ balance: amount }).where(eq(creditBalances.workspaceId, u.workspaceId));
    const stillHeld = async (u: User) => (await db.select().from(creditHolds).where(and(eq(creditHolds.workspaceId, u.workspaceId), eq(creditHolds.status, "held")))).length;
    const reconcile = async (u: User, now?: Date) => (await reconcileWorkbookCredits(db, { workspaceId: u.workspaceId, now, openHolds: await newHolds().openHolds() })).findings.map((f) => f.problem).sort();
    /** A worker process of its own, killed outright once it has made `calls` provider calls. */
    async function killedWorker(u: User, runId: string, calls: number) {
      const script = fileURLToPath(new URL("../test/workbook-run-crash-worker.ts", import.meta.url));
      const child = spawn(process.execPath, ["--import", "tsx", script, u.workspaceId, runId], { env: process.env, cwd: fileURLToPath(new URL("../..", import.meta.url)) });
      let made = 0;
      let errors = "";
      child.stderr.on("data", (d) => (errors += d));
      const gone = new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, signal) => resolve(signal)));
      child.stdout.on("data", (d) => {
        made += String(d).split("\n").filter((l) => l.startsWith("CALL")).length;
        if (made >= calls) child.kill("SIGKILL");
      });
      expect(await gone, errors).toBe("SIGKILL");
    }

    it("lets two runs competing for one balance spend no more than it holds", async () => {
      const u = await user();
      const first = await book(u, names(10));
      const second = await book(u, names(10));
      const runs = [(await start(u, first)).runId, (await start(u, second)).runId];
      await funds(u, 100);
      const outcomes = await Promise.all(runs.map((runId) => work(u, runId, engine({ rowsPerChunk: 2 }))));
      const entries = await ledger(u);
      const spent = -entries.reduce((a, e) => a + e.amount, 0);
      expect(spent).toBe(100);
      expect(await balance(u)).toBe(0);
      expect(new Set(entries.map((e) => e.referenceId)).size).toBe(entries.length);
      // 200 credits of work on 100: at least one run stopped for want of them.
      expect(outcomes.filter((o) => o.state === "paused").length).toBeGreaterThanOrEqual(1);
      expect(await stillHeld(u)).toBe(0);
      expect(await reconcile(u)).toEqual([]);
    });

    it("reserves once when the same start is sent twice", async () => {
      const u = await user();
      const b = await book(u, names(4));
      const seen = await preview(u, b);
      const both = await Promise.all([1, 2].map(() => call(u, "POST", `/${b.id}/runs`, { columnId: b.column, previewToken: seen.previewToken })));
      expect(both.map((r) => r.statusCode).sort()).toEqual([202, 409]);
      const runId = both.find((r) => r.statusCode === 202)!.json().data.id as string;
      // The same job delivered twice at once.
      await Promise.all([work(u, runId), work(u, runId)]);
      const mine = await db.select().from(creditHolds).where(eq(creditHolds.workspaceId, u.workspaceId));
      expect(mine.map((h) => [h.runId, h.amount, h.charged, h.status])).toEqual([[runId, 40, 40, "committed"]]);
      await expectChargedOnce(u, b);
    });

    it("keeps a reservation across a worker killed before it stored anything, and reports it if nobody returns", async () => {
      const u = await user();
      const b = await book(u, names(12));
      const { runId } = await start(u, b);
      await killedWorker(u, runId, 1);
      expect((await holdsOf(runId)).map((h) => [h.status, h.amount, h.charged])).toEqual([["held", 70, 0]]);
      expect(await ledger(u)).toEqual([]);
      // Two hours on with no worker: the stalled run and its expired hold are findings.
      expect(await reconcile(u, new Date(Date.now() + 2 * 3_600_000))).toEqual(["hold_expired", "stalled_run"]);
      await expire(runId);
      expect(await work(u, runId, engine({ rowsPerChunk: 7 }))).toEqual({ state: "completed" });
      expect((await holdsOf(runId)).filter((h) => h.status === "held")).toEqual([]);
      await expectChargedOnce(u, b);
      expect(await reconcile(u)).toEqual([]);
    }, 60_000);

    it("frees a dead worker's credits the moment its run is cancelled, keeping what was charged", async () => {
      const u = await user();
      const b = await book(u, names(40));
      const { runId } = await start(u, b);
      await killedWorker(u, runId, 17);
      expect(await stillHeld(u)).toBe(1);
      expect((await call(u, "POST", `/${b.id}/runs/${runId}/cancel`, {})).statusCode).toBe(200);
      expect(await stillHeld(u)).toBe(0);
      const charged = -(await ledger(u)).reduce((a, e) => a + e.amount, 0);
      expect(charged).toBeGreaterThan(0);
      expect(await availableCredits(db, u.workspaceId)).toEqual({ balance: 100_000 - charged, held: 0, available: 100_000 - charged });
      expect(await reconcile(u)).toEqual([]);
    }, 60_000);

    it("keeps a working run's hold when paused, and frees it when cancelled", async () => {
      const u = await user();
      const b = await book(u, names(3));
      const { runId } = await start(u, b);
      await db.update(workbookRuns).set({ status: "running", leaseOwner: "busy", leaseExpiresAt: new Date(Date.now() + 60_000) }).where(eq(workbookRuns.id, runId));
      await newHolds().reserve({ workspaceId: u.workspaceId, runId, chunk: 1, amount: 30 });
      expect((await call(u, "POST", `/${b.id}/runs/${runId}/pause`, {})).statusCode).toBe(200);
      expect(await stillHeld(u)).toBe(1);
      expect((await call(u, "POST", `/${b.id}/runs/${runId}/cancel`, {})).statusCode).toBe(200);
      expect(await stillHeld(u)).toBe(0);
      const released = await db.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, u.workspaceId), eq(auditLogs.action, "workbook.credit_hold.released")));
      expect(released.map((r) => [r.actorId, r.afterState])).toEqual([[u.userId, { runId, chunk: 1, cause: "cancelled", reserved: 30, charged: 0, released: 30 }]]);
    });

    it("charges nothing for a failure however often it is retried, and once when it succeeds", async () => {
      const u = await user();
      const b = await book(u, ["Ada", "Err"]);
      await work(u, (await start(u, b)).runId);
      await work(u, (await start(u, b, { scope: "failed" })).runId);
      expect(await ledger(u)).toHaveLength(1);
      await call(u, "PATCH", `/${b.id}/rows/${b.rows[1]}`, { cells: { [b.name]: "Bea" } });
      await work(u, (await start(u, b, { scope: "failed" })).runId);
      expect(await ledger(u)).toHaveLength(2);
      expect(await stillHeld(u)).toBe(0);
      expect(await balance(u)).toBe(100_000 - 20);
      expect(await reconcile(u)).toEqual([]);
    });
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

      // Someone not looked up before: "Busy" would now be copied free from the first workbook (WB2-046).
      const never = await book(u, ["Busy Again"]);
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

    it("copies what was paid for into rows typed or imported again for the same person, and only the same person", async () => {
      const u = await user();
      const first = await book(u, [{ name: "Ada Lovelace", domain: "acme.com" }, { name: "Alan Turing", domain: "acme.com" }]);
      await work(u, (await start(u, first)).runId);
      expect(provider.calls).toHaveLength(2);
      // The same two people typed into another workbook, with the case and spacing a person might use, and two others.
      const second = await book(u, [
        { name: "ada  LOVELACE", domain: "ACME.com" },
        { name: "Alan Turing", domain: "acme.com" },
        { name: "Ada Lovelace", domain: "other.com" },
        { name: "Grace Hopper", domain: "acme.com" },
      ]);
      const { runId, preview: seen } = await start(u, second);
      expect(seen.rows).toMatchObject({ fromCache: 2, toRun: 2 });
      await work(u, runId);
      const cells = await cellsOf(second);
      expect(cells.map((c) => [c!.foundVia, c!.creditsCharged])).toEqual([["cache", 0], ["cache", 0], ["skout", 10], ["skout", 10]]);
      expect(cells[0]!.value).toBe(phoneFor("Ada"));
      expect(provider.calls).toHaveLength(4);
      expect(await ledger(u)).toHaveLength(4);
      // Another workspace with the same people pays for its own.
      const v = await user();
      const theirs = await book(v, [{ name: "Ada Lovelace", domain: "acme.com" }]);
      expect((await preview(v, theirs)).rows).toMatchObject({ fromCache: 0, toRun: 1 });
    });

    it("reads the workspace's earlier cells once for a preview of many windows of rows, not once for each", async () => {
      const u = await user(100_000);
      const first = await book(u, [{ name: "Ada Lovelace", domain: "acme.com" }]);
      await work(u, (await start(u, first)).runId);
      const people = Array.from({ length: PLAN_WINDOW + 1 }, (_, i) => ({ name: `Person ${i}`, domain: "acme.com" }));
      // One in the first window of rows and one in the second are people already paid for.
      people[0] = { name: "Ada Lovelace", domain: "acme.com" };
      people[PLAN_WINDOW] = { name: "ada lovelace", domain: "ACME.com" };
      const many = await book(u, people);
      vi.mocked(earlierCells).mockClear();
      expect((await preview(u, many)).rows).toMatchObject({ fromCache: 2, toRun: PLAN_WINDOW - 1 });
      expect(earlierCells).toHaveBeenCalledTimes(1);
    });

    it("also finds a value paid for after the earlier cells were read, and drops one that has gone since", async () => {
      const u = await user();
      const inputs = { fullName: "Ada Lovelace", companyDomain: "acme.com" };
      const first = await book(u, [{ name: "Ada Lovelace", domain: "acme.com" }]);
      const earlier = earlierCells(u.workspaceId, "find_phone");
      const ask = () => findReusable(db, { workspaceId: u.workspaceId, operation: "find_phone", rule: {}, rows: [{ rowId: 1, prospectId: null, inputs }], earlier });
      expect((await ask()).size).toBe(0);
      await work(u, (await start(u, first)).runId);
      // Read before the run: unknown until the run's own chunk says what it stored.
      expect((await ask()).size).toBe(0);
      await earlier.add(inputs, { workbookId: first.id, rowId: first.rows[0]!, columnId: first.column });
      expect((await ask()).get(1)?.value).toBe(phoneFor("Ada"));
      await db.delete(workbookCells).where(and(eq(workbookCells.workbookId, first.id), eq(workbookCells.columnId, first.column)));
      expect((await ask()).size).toBe(0);
    });

    it("works a run in the open beta for a workspace never switched on itself", async () => {
      const u = await user();
      await db.delete(entitlements).where(and(eq(entitlements.workspaceId, u.workspaceId), eq(entitlements.key, "feature.workbooks_v2")));
      invalidateWorkspaceAccess(u.workspaceId);
      const b = await book(u, ["Open"]);
      await work(u, (await start(u, b)).runId);
      expect((await cellsOf(b))[0]).toMatchObject({ foundVia: "skout", value: phoneFor("Open") });
    });

    it("reuses a company's domain only for the company that was asked about", async () => {
      const u = await user();
      const id = await prospect(u, "Corp", null);
      const b = await book(u, [{ name: "Corp", domain: "acme.com", prospectId: id }]);
      // This kind of column is no longer offered; workbooks that have one keep it.
      const site = async (workbookId: string, name: string) =>
        (await db.insert(schema.workbookColumns).values({ workbookId, name: "Site", type: "enrichment", operation: "company_domain", config: { inputs: { companyName: { columnId: name } }, waterfall: { steps: [{ source: "skout", enabled: true }] } }, position: 20 }).returning())[0]!.id;
      const column = await site(b.id, b.name);
      await db.insert(workbookCells).values({ workbookId: b.id, rowId: b.rows[0]!, columnId: column, state: "found", value: "corp.com", foundVia: "skout", internalProvenance: { retrievedAt: new Date().toISOString(), inputs: { companyName: "Corp" } } });
      /** A new workbook asking about `company` for the same prospect. */
      const asking = async (company: string) => {
        const w = await book(u, [{ name: company, prospectId: id }]);
        const col = await site(w.id, w.name);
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

  // ── Reservations (WB2-052) ─────────────────────────────────────────────────

  describe("reserving and charging", () => {
    /** The holds, noting what each chunk reserved, charged and gave back. */
    function watchedHolds() {
      const holds = newHolds();
      const seen = { reserved: [] as number[], charged: [] as number[], released: [] as number[] };
      const watched: WorkbookCreditHolds = {
        ...holds,
        reserve: async (input) => {
          seen.reserved.push(input.amount);
          return holds.reserve(input);
        },
        commit: async (holdId, input, tx) => {
          const charge = await holds.commit(holdId, input, tx);
          seen.charged.push(charge.charged);
          return charge;
        },
        release: async (holdId) => {
          const result = await holds.release(holdId);
          seen.released.push(result.released);
          return result;
        },
      };
      return { holds: watched, seen };
    }

    it("reserves each chunk's most, charges found values and gives back the rest of misses, errors and timeouts", async () => {
      const u = await user();
      const b = await book(u, ["Ada", "Miss", "Err", "Timeout"]);
      const { runId } = await start(u, b);
      const { holds, seen } = watchedHolds();
      expect(await work(u, runId, engine({ holds, rowsPerChunk: 2, concurrency: 1 }))).toEqual({ state: "completed" });
      expect(seen).toEqual({ reserved: [20, 20], charged: [10], released: [10, 20] });
      expect((await cellsOf(b)).map((c) => [c!.state, c!.creditsCharged])).toEqual([["found", 10], ["not_found", 0], ["error", 0], ["error", 0]]);
      expect(await runOf(u, b, runId)).toMatchObject({ creditsUsed: 10, counts: { found: 1, notFound: 1, error: 2 } });
      await expectChargedOnce(u, b);
    });
  });

  // ── Scopes and running filled cells again (WB2-053) ────────────────────────

  describe("scopes and re-running", () => {
    // Letters only: the provider is asked by first name, and digits don't survive splitting a name.
    const people = Array.from({ length: 12 }, (_, i) => `Per${String.fromCharCode(97 + i)}`);
    /** Twelve rows: the first holds a value, the second failed, the third holds blank text. */
    async function mixed(u: User) {
      const b = await book(u, people);
      await db.insert(workbookCells).values([
        { workbookId: b.id, rowId: b.rows[0]!, columnId: b.column, state: "found", value: "+1000", foundVia: "skout" },
        { workbookId: b.id, rowId: b.rows[1]!, columnId: b.column, state: "error", errorCode: "provider_error" },
        { workbookId: b.id, rowId: b.rows[2]!, columnId: b.column, state: "found", value: "", foundVia: "skout" },
      ]);
      return b;
    }

    it.each([
      ["all", {}, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]],
      ["empty", {}, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]],
      ["failed", {}, [1]],
      ["selected", { pick: [4, 0] }, [0, 4]],
      ["first10", {}, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
    ] as Array<[string, { pick?: number[] }, number[]]>)("%s: runs exactly the rows its preview counted", async (scope, { pick }, expected) => {
      const u = await user();
      const b = await mixed(u);
      const choice = { scope, ...(pick ? { rowIds: pick.map((i) => b.rows[i]!) } : {}) };
      const { runId, preview: seen } = await start(u, b, { ...choice, confirmOverwrite: true });
      expect(seen.rows).toMatchObject({ selected: expected.length, toRun: expected.length, rerun: expected.includes(0) ? 1 : 0 });
      expect(seen.requiresConfirmation).toBe(expected.includes(0));
      const planned = await db.select({ rowId: workbookRunRows.rowId }).from(workbookRunRows).where(eq(workbookRunRows.runId, runId)).orderBy(asc(workbookRunRows.seq));
      expect(planned.map((r) => r.rowId)).toEqual(expected.map((i) => b.rows[i]));
      await work(u, runId);
      expect(provider.calls.map((c) => c.name).sort()).toEqual(expected.map((i) => people[i]!.toLowerCase()));
      expect((await runOf(u, b, runId)).creditsUsed).toBe(expected.length * 10);
      if (!expected.includes(0)) expect((await cellsOf(b))[0]!.value).toBe("+1000");
    });

    it("refuses selected rows that aren't the workbook's", async () => {
      const u = await user();
      const b = await book(u, names(2));
      const other = await book(u, names(1));
      for (const rowIds of [[b.rows[0]!, other.rows[0]!], [999_999_999]]) {
        const res = await call(u, "POST", `/${b.id}/runs/preview`, { columnId: b.column, scope: "selected", rowIds });
        expect(res.statusCode, res.body).toBe(404);
        const run = await call(u, "POST", `/${b.id}/runs`, { columnId: b.column, scope: "selected", rowIds, previewToken: "0".repeat(64) });
        expect(run.statusCode, run.body).toBe(404);
      }
      expect(await db.select().from(workbookRuns).where(eq(workbookRuns.workbookId, b.id))).toEqual([]);
    });

    it("asks for confirmation before running filled cells, and does nothing without it", async () => {
      const u = await user();
      const b = await mixed(u);
      const seen = await preview(u, b);
      for (const extra of [{}, { confirmOverwrite: false }]) {
        const res = await call(u, "POST", `/${b.id}/runs`, { columnId: b.column, previewToken: seen.previewToken, ...extra });
        expect(res.statusCode, res.body).toBe(422);
        expect(res.json()).toMatchObject({ code: "OVERWRITE_CONFIRMATION_REQUIRED", details: { preview: { requiresConfirmation: true, rows: { rerun: 1 }, previewToken: seen.previewToken } } });
      }
      expect(await db.select().from(workbookRuns).where(eq(workbookRuns.workbookId, b.id))).toEqual([]);
      expect(await ledger(u)).toEqual([]);
      expect(provider.calls).toEqual([]);
    });

    it("keeps the old value, free, when the new one only looks different or there is none", async () => {
      const u = await user();
      const b = await book(u, ["Same", "Miss", "Err"]);
      const written = phoneFor("Same").replace(/^\+1(\d{3})/, "+1 ($1) ");
      // Cells written by hand as paid for, with no charge behind them: reconciliation rightly flags them.
      handWritten.add(u.workspaceId);
      await db.insert(workbookCells).values(
        [written, "+2000", "+3000"].map((value, i) => ({ workbookId: b.id, rowId: b.rows[i]!, columnId: b.column, state: "found" as const, value, foundVia: "skout" as const, creditsCharged: 7 }))
      );
      const { runId } = await start(u, b, { confirmOverwrite: true });
      await work(u, runId);
      expect((await cellsOf(b)).map((c) => [c!.value, c!.state, c!.creditsCharged])).toEqual([[written, "found", 7], ["+2000", "found", 7], ["+3000", "found", 7]]);
      expect(await ledger(u)).toEqual([]);
      expect(await runOf(u, b, runId)).toMatchObject({ creditsUsed: 0, counts: { found: 1, notFound: 1, error: 1 } });
    });

    it("leaves a cell filled after an unconfirmed start alone, without looking it up", async () => {
      const u = await user();
      const b = await book(u, ["Ada", "Bo"]);
      const { runId } = await start(u, b);
      await db.insert(workbookCells).values({ workbookId: b.id, rowId: b.rows[0]!, columnId: b.column, state: "found", value: "+typed", foundVia: "skout" });
      await work(u, runId);
      expect((await cellsOf(b)).map((c) => c!.value)).toEqual(["+typed", phoneFor("Bo")]);
      expect(provider.calls.map((c) => c.name)).toEqual(["bo"]);
      expect(await runOf(u, b, runId)).toMatchObject({ counts: { found: 1, skipped: 1 }, creditsUsed: 10 });
    });
  });

  // ── Columns that read other columns (WB2-054) ──────────────────────────────

  describe("dependent columns", () => {
    const settings = (id: string, config: Record<string, unknown>) => db.update(schema.workbookColumns).set({ config }).where(eq(schema.workbookColumns.id, id));
    /** The workbook's phone column, and a second one whose company domain is what the first one finds. */
    async function chain(u: User, rows: string[]) {
      const b = await book(u, rows);
      const second = await b.phone({}, "Second");
      await settings(second, { inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: b.column } } });
      const first = await start(u, b);
      return { b, second, first: first.runId };
    }
    const startSecond = async (u: User, b: Book, second: string) => start(u, { ...b, column: second });

    it("waits row by row, running each row as soon as its input is there", async () => {
      const u = await user();
      const { b, second, first } = await chain(u, ["Ada", "Bo"]);
      const { runId, preview: seen } = await startSecond(u, b, second);
      expect(seen.rows).toMatchObject({ selected: 2, toRun: 0, waiting: 2 });
      expect(seen.dataCredits.max).toBe(20);
      expect((await cellsOf(b, second)).map((c) => c!.state)).toEqual(["queued", "queued"]);

      expect(await processRunChunk(engine(), u.workspaceId, runId)).toEqual({ state: "delayed", delayMs: 2_000 });
      expect(provider.calls).toEqual([]);
      expect(await db.select().from(creditTransactions).where(eq(creditTransactions.workspaceId, u.workspaceId))).toHaveLength(1);

      await processRunChunk(engine({ rowsPerChunk: 1 }), u.workspaceId, first);
      // A worker started afresh carries on from what is stored.
      expect(await processRunChunk(engine(), u.workspaceId, runId)).toEqual({ state: "delayed", delayMs: 2_000 });
      expect((await cellsOf(b, second)).map((c) => c!.state)).toEqual(["found", "queued"]);
      expect(provider.calls.map((c) => c.name)).toEqual(["ada", "ada"]);

      expect(await work(u, first)).toEqual({ state: "completed" });
      expect(await work(u, runId)).toEqual({ state: "completed" });
      expect((await cellsOf(b, second)).map((c) => c!.state)).toEqual(["found", "found"]);
      expect(await ledger(u)).toHaveLength(4);
    });

    it("marks rows whose input never arrived as needing it, and lets paused inputs hold them", async () => {
      const u = await user();
      const { b, second, first } = await chain(u, ["Miss", "Err", "Bo"]);
      const { runId } = await startSecond(u, b, second);
      await processRunChunk(engine({ rowsPerChunk: 2 }), u.workspaceId, first);
      await call(u, "POST", `/${b.id}/runs/${first}/pause`, {});
      expect(await work(u, runId)).toEqual({ state: "delayed", delayMs: 30_000 });
      expect((await cellsOf(b, second)).map((c) => [c!.state, c!.errorCode])).toEqual([["needs_input", "needs_company_domain"], ["needs_input", "needs_company_domain"], ["queued", null]]);
      await call(u, "POST", `/${b.id}/runs/${first}/cancel`, {});
      expect(await work(u, runId)).toEqual({ state: "completed" });
      expect((await cellsOf(b, second))[2]).toMatchObject({ state: "needs_input" });
      expect(provider.calls.map((c) => c.name).sort()).toEqual(["err", "miss"]);
      expect(await ledger(u)).toEqual([]);
    });

    it("waits for a column its condition reads, and judges the condition afterwards", async () => {
      const u = await user();
      const b = await book(u, ["Ada", "Miss"]);
      const second = await b.phone({}, "Second");
      await settings(second, { inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: b.domain } }, condition: { match: "all", rules: [{ columnId: b.column, op: "has_value" }] } });
      const first = await start(u, b);
      const { runId } = await startSecond(u, b, second);
      expect(await work(u, runId)).toMatchObject({ state: "delayed" });
      await work(u, first.runId);
      await work(u, runId);
      expect((await cellsOf(b, second)).map((c) => [c!.state, c!.errorCode])).toEqual([["found", null], ["skipped", "condition"]]);
    });

    it("doesn't hold up columns that read nothing of each other", async () => {
      const u = await user();
      const b = await book(u, names(2));
      const other = await b.phone({}, "Other");
      await start(u, b);
      const { runId, preview: seen } = await startSecond(u, b, other);
      expect(seen.rows).toMatchObject({ toRun: 2, waiting: 0 });
      expect(await work(u, runId)).toEqual({ state: "completed" });
    });

    it("refuses columns that depend on themselves through each other", async () => {
      const u = await user();
      const b = await book(u, names(1));
      const second = await b.phone({}, "Second");
      await settings(second, { inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: b.column } } });
      await settings(b.column, { inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: second } } });
      for (const [path, body] of [["runs/preview", {}], ["runs", { previewToken: "0".repeat(64) }]] as const) {
        const res = await call(u, "POST", `/${b.id}/${path}`, { columnId: b.column, ...body });
        expect(res.statusCode, res.body).toBe(422);
        expect(res.json()).toMatchObject({ code: "DEPENDENCY_CYCLE" });
        expect(res.json().message).toContain('"Phone" depends on its own result');
      }
    });

    it("refuses a run that an unfinished one would end up waiting on, after settings changed", async () => {
      const u = await user();
      const b = await book(u, names(1));
      const second = await b.phone({}, "Second");
      await settings(second, { inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: b.column } } });
      await db.insert(workbookCells).values({ workbookId: b.id, rowId: b.rows[0]!, columnId: b.column, state: "found", value: "acme.com", foundVia: "skout" });
      const { runId } = await startSecond(u, b, second);
      // The second column no longer reads the first, and the first now reads it; the running run still reads the first.
      await settings(second, { inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: b.domain } } });
      await settings(b.column, { inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: second } } });
      const seen = await preview(u, b);
      const res = await call(u, "POST", `/${b.id}/runs`, { columnId: b.column, previewToken: seen.previewToken });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json()).toMatchObject({ code: "DEPENDENCY_CYCLE", details: { runId } });
      // With that run gone nothing waits on anything; there is just no input to read yet.
      await call(u, "POST", `/${b.id}/runs/${runId}/cancel`, {});
      const after = await call(u, "POST", `/${b.id}/runs`, { columnId: b.column, previewToken: (await preview(u, b)).previewToken });
      expect(after.json().code).toBe("NOTHING_TO_RUN");
    });
  });

  // ── Following a run (WB2-055) ──────────────────────────────────────────────

  describe("following a run", () => {
    const usual = { ...liveTiming };
    beforeAll(() => void Object.assign(liveTiming, { checkMs: 25, accessMs: 50, streamMs: 400 }));
    afterAll(() => void Object.assign(liveTiming, usual));

    const rowsOf = async (u: User, b: Book) => (await call(u, "GET", `/${b.id}/rows`)).json();
    const changes = async (u: User, b: Book, cursor?: string, wait = 0) => {
      const res = await call(u, "GET", `/${b.id}/changes?wait=${wait}${cursor ? `&cursor=${cursor}` : ""}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json().data as { cursor: string; resync: boolean; cells: Array<{ rowId: number; columnId: string; cell: Record<string, unknown> | null }>; runs: Array<Record<string, unknown>> };
    };
    const streamed = (body: string) =>
      body.split("\n\n").flatMap((block) => {
        const name = /^event: (.*)$/m.exec(block)?.[1];
        return name ? [{ name, id: /^id: (.*)$/m.exec(block)?.[1], data: JSON.parse(/^data: (.*)$/m.exec(block)![1]!) }] : [];
      });

    it("gives the cells a run changed, as the rows endpoint gives them, from the rows' cursor", async () => {
      const u = await user();
      const b = await book(u, ["Ada", "Miss", "Bo"]);
      const before = (await rowsOf(u, b)).cursor as string;
      const { runId } = await start(u, b);
      const queuedRun = await changes(u, b, before);
      expect(queuedRun).toMatchObject({ resync: false, cells: [], runs: [{ id: runId, status: "queued" }] });
      await work(u, runId);

      const after = await changes(u, b, queuedRun.cursor);
      const rows = (await rowsOf(u, b)).data as Array<{ id: number; cells: Record<string, unknown> }>;
      expect(after.resync).toBe(false);
      expect(after.cells.map((c) => c.rowId).sort()).toEqual([...b.rows].sort());
      for (const c of after.cells) {
        expect(c.columnId).toBe(b.column);
        expect(c.cell).toEqual(rows.find((r) => r.id === c.rowId)!.cells[b.column]);
      }
      expect(after.runs).toMatchObject([{ id: runId, status: "completed", creditsUsed: 20 }]);
      const text = JSON.stringify(after).toLowerCase();
      for (const secret of ["lusha", "platform-lusha-key", "provenance", "providerplan", "settings", "attempts"]) expect(text).not.toContain(secret);

      // Asking again from the same place gives the same cells; from the new place, nothing.
      expect((await changes(u, b, queuedRun.cursor)).cells).toEqual(after.cells);
      expect(await changes(u, b, after.cursor)).toMatchObject({ resync: false, cells: [] });
    });

    it("says what is no longer there", async () => {
      const u = await user();
      const b = await book(u, names(2));
      const before = (await rowsOf(u, b)).cursor as string;
      const { runId } = await start(u, b);
      await processRunChunk(engine({ hooks: { afterAnswer: async () => void (await call(u, "POST", `/${b.id}/runs/${runId}/cancel`, {})) }, concurrency: 1 }), u.workspaceId, runId);
      const seen = await changes(u, b, before);
      expect(seen.cells).toEqual([{ rowId: b.rows[0], columnId: b.column, cell: null }]);
    });

    it("never misses a change committed after the browser looked, however long its transaction was open", async () => {
      const u = await user();
      const b = await book(u, names(2));
      const first = (await rowsOf(u, b)).cursor as string;
      let release!: () => void;
      let written!: () => void;
      const mayCommit = new Promise<void>((resolve) => (release = resolve));
      const hasWritten = new Promise<void>((resolve) => (written = resolve));
      const slow = db.transaction(async (tx) => {
        await recordCellChanges(tx as unknown as typeof db, b.id, b.column, [b.rows[0]!]);
        written();
        await mayCommit;
      });
      await hasWritten;
      // A later transaction commits first, and the browser reads past it.
      await db.transaction((tx) => recordCellChanges(tx as unknown as typeof db, b.id, b.column, [b.rows[1]!]));
      const between = await changes(u, b, first);
      expect(between.cells.map((c) => c.rowId)).toEqual([b.rows[1]]);
      release();
      await slow;
      expect((await changes(u, b, between.cursor)).cells.map((c) => c.rowId)).toEqual([b.rows[0]]);
    });

    it("holds a request until there is news, and delivers it within two seconds", async () => {
      Object.assign(liveTiming, { checkMs: usual.checkMs });
      try {
        const u = await user();
        const b = await book(u, ["Ada"]);
        const { runId } = await start(u, b);
        const from = (await changes(u, b, (await rowsOf(u, b)).cursor)).cursor;
        const quiet = Date.now();
        expect((await changes(u, b, from, 1)).cells).toEqual([]);
        expect(Date.now() - quiet).toBeGreaterThanOrEqual(950);

        const waiting = changes(u, b, from, 20).then((seen) => ({ seen, at: Date.now() }));
        await new Promise((resolve) => setTimeout(resolve, 200));
        await work(u, runId);
        const done = Date.now();
        const { seen, at } = await waiting;
        expect(at - done).toBeLessThan(2_000);
        expect(seen.runs[0]).toMatchObject({ id: runId });
      } finally {
        Object.assign(liveTiming, { checkMs: 25 });
      }
    });

    it("batches many changes into one answer, and asks for a reload when there are too many or the cursor is no good", async () => {
      const u = await user();
      const b = await book(u, names(CHANGE_LIMIT + 1));
      const from = (await rowsOf(u, b)).cursor as string;
      await recordCellChanges(db, b.id, b.column, b.rows.slice(0, CHANGE_LIMIT));
      const batch = await changes(u, b, from);
      expect([batch.resync, batch.cells.length]).toEqual([false, CHANGE_LIMIT]);
      await recordCellChanges(db, b.id, b.column, [b.rows[CHANGE_LIMIT]!]);
      expect(await changes(u, b, from)).toMatchObject({ resync: true, cells: [] });

      const cursor = decodeCursor(batch.cursor)!;
      const stale = encodeCursor({ ...cursor, at: Date.now() - CHANGE_RETENTION_MS - 1 });
      const ahead = encodeCursor({ ...cursor, snapshot: "999999999999:999999999999:" });
      const forged = Buffer.from(JSON.stringify(["5:1:", Date.now(), ""])).toString("base64url");
      for (const bad of [stale, ahead, forged, "nonsense"]) expect(await changes(u, b, bad), bad).toMatchObject({ resync: true, cells: [] });
      // What it hands back carries on.
      expect(await changes(u, b, (await changes(u, b, "nonsense")).cursor)).toMatchObject({ resync: false });

      await db.update(schema.workbookCellChanges).set({ changedAt: daysAgo(2) }).where(eq(schema.workbookCellChanges.workbookId, b.id));
      await pruneCellChanges(db);
      expect(await db.select().from(schema.workbookCellChanges).where(eq(schema.workbookCellChanges.workbookId, b.id))).toEqual([]);
    }, 60_000);

    it("answers only people who may see the workbook", async () => {
      const u = await user();
      const stranger = await user();
      const b = await book(u, names(1));
      const own = await book(stranger, names(1));
      const cursor = (await rowsOf(u, b)).cursor as string;
      await recordCellChanges(db, b.id, b.column, [b.rows[0]!]);
      for (const path of ["changes", "events"]) {
        const other = await call(stranger, "GET", `/${b.id}/${path}?cursor=${cursor}`);
        expect([other.statusCode, other.json().code]).toEqual([404, "NOT_FOUND"]);
        const claimed = await app.inject({ method: "GET", url: `/api/v1/workbooks-v2/${b.id}/${path}`, headers: { ...stranger.headers, "x-workspace-id": u.workspaceId } });
        expect(claimed.statusCode).toBe(403);
      }
      // Another workspace's cursor shows nothing of this one.
      expect((await changes(stranger, own, cursor)).cells).toEqual([]);

      await db.delete(workspaceMemberRoles).where(and(eq(workspaceMemberRoles.workspaceId, u.workspaceId), eq(workspaceMemberRoles.userId, u.userId)));
      invalidateWorkspaceAccess(u.workspaceId);
      for (const path of ["changes", "events"]) expect((await call(u, "GET", `/${b.id}/${path}`)).statusCode).toBe(403);
    });

    it.each(["role", "feature"] as const)("cuts off a held request and an open stream when the %s goes", async (lost) => {
      Object.assign(liveTiming, { streamMs: 10_000 });
      try {
        const u = await user();
        const b = await book(u, names(1));
        const cursor = (await rowsOf(u, b)).cursor as string;
        const from = (await changes(u, b, cursor)).cursor;
        const polling = call(u, "GET", `/${b.id}/changes?wait=20&cursor=${from}`);
        const streaming = call(u, "GET", `/${b.id}/events?cursor=${from}`);
        const answers = Promise.all([polling, streaming]);
        // Both are open and quiet before the access goes.
        await new Promise((resolve) => setTimeout(resolve, 600));
        if (lost === "role") await db.delete(workspaceMemberRoles).where(and(eq(workspaceMemberRoles.workspaceId, u.workspaceId), eq(workspaceMemberRoles.userId, u.userId)));
        else await switchWorkbooksV2Off(db, u.workspaceId);
        await recordCellChanges(db, b.id, b.column, [b.rows[0]!]);
        const [poll, stream] = await answers;
        expect([poll.statusCode, poll.json().code]).toEqual([403, "ACCESS_REVOKED"]);
        const events = streamed(stream.body);
        expect(events.at(-1)).toMatchObject({ name: "closed", data: { reason: "access" } });
        expect(events.flatMap((e) => (e.name === "changes" ? e.data.cells : []))).toEqual([]);
      } finally {
        Object.assign(liveTiming, { streamMs: 400 });
      }
    });

    it("streams changes as events, and carries on from where a reconnecting browser got to", async () => {
      const u = await user();
      const b = await book(u, ["Ada"]);
      const cursor = (await rowsOf(u, b)).cursor as string;
      const { runId } = await start(u, b);
      // Open long enough for a slow machine to finish the run while it is.
      Object.assign(liveTiming, { streamMs: 4_000 });
      const answer = call(u, "GET", `/${b.id}/events?cursor=${cursor}`).then((res) => res);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await work(u, runId);
      const res = await answer;
      Object.assign(liveTiming, { streamMs: 400 });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("text/event-stream");
      expect(res.headers["cache-control"]).toContain("no-store");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      const events = streamed(res.body);
      expect(events.at(-1)!.name).toBe("reconnect");
      const batches = events.filter((e) => e.name === "changes");
      expect(batches.flatMap((e) => e.data.cells).at(-1)).toMatchObject({ rowId: b.rows[0], cell: { state: "found", value: phoneFor("Ada") } });
      expect(batches.every((e) => e.id === e.data.cursor)).toBe(true);
      expect(res.body.toLowerCase()).not.toContain("lusha");

      // Reconnecting with the last id gets what happened since, and nothing before it.
      await recordCellChanges(db, b.id, b.column, [b.rows[0]!]);
      const again = await app.inject({ method: "GET", url: `/api/v1/workbooks-v2/${b.id}/events?cursor=${cursor}`, headers: { ...u.headers, "last-event-id": batches.at(-1)!.id! } });
      const resumed = streamed(again.body).filter((e) => e.name === "changes");
      expect(resumed[0]!.data.cells).toHaveLength(1);
      expect(resumed.flatMap((e) => e.data.cells)).toHaveLength(1);
    });

    it("limits what one person holds open, frees it on disconnect and lets the server close", async () => {
      Object.assign(liveTiming, { streamMs: 60_000 });
      const server = await buildApp(config);
      try {
        const u = await user();
        const b = await book(u, names(1));
        const base = `${await server.listen({ port: 0, host: "127.0.0.1" })}/api/v1/workbooks-v2/${b.id}`;
        // The stub on globalThis stands in for providers; this reaches the real server.
        vi.unstubAllGlobals();
        const get = (path: string, signal?: AbortSignal) => fetch(`${base}/${path}`, { headers: u.headers, signal });
        const aborts = Array.from({ length: MAX_OPEN_PER_USER }, () => new AbortController());
        const streams = await Promise.all(aborts.map((a) => get("events", a.signal)));
        expect(streams.map((s) => s.status)).toEqual(Array(MAX_OPEN_PER_USER).fill(200));
        const refused = await get("events");
        expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([429, "TOO_MANY_SUBSCRIPTIONS"]);
        for (const a of aborts) a.abort();
        await vi.waitFor(async () => expect((await get("changes")).status).toBe(200), { timeout: 5_000 });
        const from = ((await (await get("changes")).json()) as { data: { cursor: string } }).data.cursor;
        const held = [get(`changes?wait=25&cursor=${from}`), get(`events?cursor=${from}`).then((r) => r.text())];
        await new Promise((resolve) => setTimeout(resolve, 150));
        const closing = Date.now();
        await server.close();
        await Promise.all(held);
        expect(Date.now() - closing).toBeLessThan(5_000);
      } finally {
        await server.close();
        Object.assign(liveTiming, { streamMs: 400 });
      }
    }, 30_000);

    it("reads a workbook only through its own workspace", async () => {
      const u = await user();
      const stranger = await user();
      const b = await book(u, names(1));
      await expect(readChanges(db, stranger.workspaceId, b.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
  });

  // ── Notifications (WB2-056) ────────────────────────────────────────────────

  describe("telling the person who started a run", () => {
    beforeEach(() => {
      mail.sent.length = 0;
      mail.answer = "send";
    });
    const told = (runId: string) => db.select().from(schema.notifications).where(eq(schema.notifications.sourceEventId, runId));
    const stateOf = async (runId: string) => (await db.select().from(workbookRuns).where(eq(workbookRuns.id, runId)))[0]!;
    const finishJob = (u: User, runId: string, deps = engine()) => handleWorkbookV2RunJob(deps, queue, { runId, workspaceId: u.workspaceId });
    /** A finished run that, as far as stored times say, took `minutes`. */
    async function finished(minutes: number, rows: Array<RowSpec | string> = ["Ada", "Miss", "Err", { name: "NoDomain" }]) {
      const u = await user();
      const b = await book(u, rows);
      const { runId } = await start(u, b);
      await processRunChunk(engine({ rowsPerChunk: 1 }), u.workspaceId, runId);
      await db.update(workbookRuns).set({ startedAt: new Date(Date.now() - minutes * 60_000) }).where(eq(workbookRuns.id, runId));
      return { u, b, runId };
    }

    it("notifies in the app with the stored summary and a link, without email for a short run", async () => {
      const { u, b, runId } = await finished(1);
      await finishJob(u, runId);
      const sent = await told(runId);
      expect(sent).toMatchObject([
        { workspaceId: u.workspaceId, userId: u.userId, type: NOTIFICATION_TYPE, entityType: "workbook_run", entityId: `${b.id}:${runId}`, title: "Run finished: Runs · Phone", body: "Found 1, not found 1, skipped 1, errors 1. Credits used: 10." },
      ]);
      expect(mail.sent).toEqual([]);
      expect(await stateOf(runId)).toMatchObject({ emailState: "not_needed" });
      const listed = await app.inject({ method: "GET", url: "/api/v1/notifications", headers: u.headers });
      expect(listed.body).toContain(`${b.id}:${runId}`);
      expect(JSON.stringify(sent).toLowerCase()).not.toContain("lusha");
    });

    it("also emails after more than ten minutes, once, whatever is delivered again", async () => {
      const { u, b, runId } = await finished(11);
      await Promise.all([finishJob(u, runId), finishJob(u, runId)]);
      await finishJob(u, runId);
      await Promise.all([notifyRunFinished(db, config, u.workspaceId, runId), sweepWorkbookV2Runs(engine(), queue)]);
      expect(await told(runId)).toHaveLength(1);
      const mine = mail.sent.filter((m) => m.text.includes(runId));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ to: u.headers["x-stub-user-email"], subject: "Run finished: Runs · Phone" });
      expect(mine[0]!.text).toContain("Found 1, not found 1, skipped 1, errors 1. Credits used: 10.");
      expect(mine[0]!.text).toContain(`/app/enrichment/workbooks-v2?workbook=${b.id}&run=${runId}`);
      expect(`${mine[0]!.text}${mine[0]!.html}`.toLowerCase()).not.toContain("lusha");
      expect(await stateOf(runId)).toMatchObject({ emailState: "sent", emailAttempts: 1 });
    });

    it("sends no email at exactly ten minutes or less, and none to someone who chose not to have it", async () => {
      const short = await finished(9);
      await finishJob(short.u, short.runId);
      const quiet = await finished(30);
      await db.insert(schema.notificationPreferences).values({ workspaceId: quiet.u.workspaceId, userId: quiet.u.userId, type: "*", channel: "in_app" });
      await finishJob(quiet.u, quiet.runId);
      expect(mail.sent).toEqual([]);
      expect(await told(quiet.runId)).toHaveLength(1);
      expect(await stateOf(quiet.runId)).toMatchObject({ emailState: "not_needed" });

      const wanted = await finished(30);
      await db.insert(schema.notificationPreferences).values([
        { workspaceId: wanted.u.workspaceId, userId: wanted.u.userId, type: "*", channel: "in_app" },
        { workspaceId: wanted.u.workspaceId, userId: wanted.u.userId, type: NOTIFICATION_TYPE, channel: "both" },
      ]);
      await finishJob(wanted.u, wanted.runId);
      expect(mail.sent).toHaveLength(1);
    });

    /** Sets the run-email choice the way Settings → Notifications does. */
    const choose = async (u: User, channel: "in_app" | "both") => {
      const res = await app.inject({ method: "PUT", url: "/api/v1/notifications/preferences", headers: u.headers, payload: { type: NOTIFICATION_TYPE, channel } });
      expect(res.statusCode, res.body).toBe(200);
    };

    it("emails by default, stops when turned off in settings, and starts again when turned back on", async () => {
      const first = await finished(11);
      await finishJob(first.u, first.runId);
      expect(mail.sent).toHaveLength(1);
      expect(mail.sent[0]!.text).toContain("/app/settings/notifications");
      expect(mail.sent[0]!.html).toContain("/app/settings/notifications");
      const another = async () => {
        const { runId } = await start(first.u, await book(first.u, ["Ada"]));
        await work(first.u, runId);
        await db.update(workbookRuns).set({ startedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(workbookRuns.id, runId));
        mail.sent.length = 0;
        await finishJob(first.u, runId);
        await finishJob(first.u, runId);
        return runId;
      };
      await choose(first.u, "in_app");
      const quiet = await another();
      expect(mail.sent).toEqual([]);
      expect(await told(quiet)).toHaveLength(1);
      await choose(first.u, "both");
      const loud = await another();
      expect(mail.sent).toHaveLength(1);
      expect(mail.sent[0]!.text).toContain(`run=${loud}`);
    });

    it("honours a choice made between a failed email and its retry", async () => {
      const { u, runId } = await finished(11);
      mail.answer = "fail";
      await finishJob(u, runId);
      await choose(u, "in_app");
      mail.answer = "send";
      await notifyUnannouncedRuns(db, config, 10_000);
      expect(mail.sent.filter((m) => m.text.includes(runId))).toEqual([]);
      expect(await stateOf(runId)).toMatchObject({ emailState: "not_needed" });
    });

    it("emails once about a long run however it ended", async () => {
      for (const status of ["completed", "cancelled", "failed"] as const) {
        const { u, runId } = await finished(11);
        await db.update(workbookRuns).set({ status, finishedAt: new Date() }).where(eq(workbookRuns.id, runId));
        mail.sent.length = 0;
        await Promise.all([notifyRunFinished(db, config, u.workspaceId, runId), notifyRunFinished(db, config, u.workspaceId, runId), notifyUnannouncedRuns(db, config, 10_000)]);
        await notifyRunFinished(db, config, u.workspaceId, runId);
        expect(mail.sent.filter((m) => m.text.includes(runId)), status).toHaveLength(1);
        expect(await told(runId), status).toHaveLength(1);
      }
    });

    it("tries a failed email again, a few times, without repeating the notification", async () => {
      const { u, runId } = await finished(11);
      mail.answer = "fail";
      await finishJob(u, runId);
      expect(await stateOf(runId)).toMatchObject({ emailState: "retry", emailAttempts: 1 });
      mail.answer = "send";
      await notifyUnannouncedRuns(db, config, 10_000);
      await notifyUnannouncedRuns(db, config, 10_000);
      expect(mail.sent.filter((m) => m.text.includes(runId))).toHaveLength(1);
      expect(await told(runId)).toHaveLength(1);

      const down = await finished(11);
      mail.answer = "fail";
      await work(down.u, down.runId);
      for (let i = 0; i < EMAIL_ATTEMPTS + 2; i += 1) await notifyRunFinished(db, config, down.u.workspaceId, down.runId);
      expect(await stateOf(down.runId)).toMatchObject({ emailState: "failed", emailAttempts: EMAIL_ATTEMPTS });
    });

    it("records that email isn't set up, and never resends one that may have gone", async () => {
      const off = await finished(11);
      mail.answer = "off";
      await finishJob(off.u, off.runId);
      expect(await stateOf(off.runId)).toMatchObject({ emailState: "unavailable" });

      const crashed = await finished(11);
      mail.answer = "send";
      await work(crashed.u, crashed.runId);
      // A process that died between claiming the email and recording that it went.
      await db.update(workbookRuns).set({ notifiedAt: new Date(), emailState: "sending", emailAttempts: 1 }).where(eq(workbookRuns.id, crashed.runId));
      await notifyUnannouncedRuns(db, config, 10_000);
      expect(mail.sent.filter((m) => m.text.includes(crashed.runId))).toEqual([]);
    });

    it("catches up after a restart on runs whose notification never went", async () => {
      const { u, runId } = await finished(11);
      await work(u, runId);
      expect(await told(runId)).toEqual([]);
      await sweepWorkbookV2Runs(engine(), queue);
      expect(await told(runId)).toHaveLength(1);
      expect(mail.sent.filter((m) => m.text.includes(runId))).toHaveLength(1);
    });

    it("tells of a cancelled run and a failed one as they stand, and of nothing unfinished", async () => {
      const cancelled = await finished(1);
      await notifyRunFinished(db, config, cancelled.u.workspaceId, cancelled.runId);
      expect(await told(cancelled.runId)).toEqual([]);
      queued.length = 0;
      await call(cancelled.u, "POST", `/${cancelled.b.id}/runs/${cancelled.runId}/cancel`, {});
      expect(queued).toMatchObject([{ runId: cancelled.runId }]);
      expect(await finishJob(cancelled.u, cancelled.runId)).toEqual({ state: "stopped" });
      expect(await told(cancelled.runId)).toMatchObject([{ title: "Run cancelled: Runs · Phone", body: "Found 1, not found 0, skipped 0, errors 0, not run 3. Credits used: 10." }]);

      // Nothing sets "failed" yet; a run stored that way is reported as such.
      const failed = await finished(1);
      await db.update(workbookRuns).set({ status: "failed", pauseReason: "internal detail", finishedAt: new Date() }).where(eq(workbookRuns.id, failed.runId));
      await finishJob(failed.u, failed.runId);
      const [message] = await told(failed.runId);
      expect(message!.title).toBe("Run failed: Runs · Phone");
      expect(JSON.stringify(message)).not.toContain("internal detail");
    });

    it("tells nobody who has left, and nothing across workspaces", async () => {
      const left = await finished(11);
      const stranger = await user();
      await work(left.u, left.runId);
      await notifyRunFinished(db, config, stranger.workspaceId, left.runId);
      expect(await told(left.runId)).toEqual([]);
      await db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, left.u.workspaceId), eq(workspaceMembers.userId, left.u.userId)));
      await notifyRunFinished(db, config, left.u.workspaceId, left.runId);
      expect(await told(left.runId)).toEqual([]);
      expect(mail.sent).toEqual([]);
    });
  });

  it("suggests a mapping from the workbook's columns", async () => {
    const u = await user();
    const b = await book(u, []);
    const res = await call(u, "GET", `/${b.id}/columns/input-suggestions?operation=find_phone`);
    expect(res.json().data).toEqual({ inputs: { fullName: { columnId: b.name }, companyDomain: { columnId: b.domain } }, ambiguous: [] });
    expect((await call(u, "GET", `/${b.id}/columns/input-suggestions?operation=nope`)).statusCode).toBe(422);
    const blocked = await call(u, "DELETE", `/${b.id}/columns/${b.name}`);
    expect([blocked.statusCode, blocked.json().code]).toEqual([409, "COLUMN_IN_USE"]);
  });

  // ── Nightly reconciliation (WB2-111) ───────────────────────────────────────
  // Last on purpose: it reconciles what every test above really did (found, missed, failed, skipped, reused, own-key,
  // paused, cancelled, killed and retried runs).

  describe("reconciliation of everything above", () => {
    it("finds nothing wrong with any run the engine worked, and charges nothing", async () => {
      const held: OpenWorkbookHold[] = await newHolds().openHolds();
      const ledgerSize = async () => Number((await sql`select count(*)::int as n, coalesce(sum(amount), 0)::int as total from credit_transactions where workspace_id in ${sql(workspacesMade)}`).map((r) => `${r.n}${String(r.total).padStart(12, "0")}`)[0]);
      const before = await ledgerSize();
      const found: WorkbookFinding[] = [];
      const totals = { runs: 0, charges: 0, creditsCharged: 0 };
      for (const workspaceId of workspacesMade) {
        const result = await reconcileWorkbookCredits(db, { workspaceId, openHolds: held });
        totals.runs += result.totals.runs;
        totals.charges += result.totals.charges;
        totals.creditsCharged += result.totals.creditsCharged;
        if (!handWritten.has(workspaceId)) found.push(...result.findings);
        else expect(result.findings.map((f) => f.problem)).toEqual(result.findings.map(() => "missing_ledger_entry"));
      }
      expect(found).toEqual([]);
      expect(totals.runs).toBeGreaterThan(40);
      expect(totals.charges).toBeGreaterThan(200);
      expect(await ledgerSize()).toBe(before);
      process.stdout.write(`\nRECONCILIATION ${JSON.stringify({ workspaces: workspacesMade.length, handWritten: handWritten.size, openHolds: held.filter((h) => workspacesMade.includes(h.workspaceId)).length, ...totals })}\n`);
    }, 120_000);
  });
});
