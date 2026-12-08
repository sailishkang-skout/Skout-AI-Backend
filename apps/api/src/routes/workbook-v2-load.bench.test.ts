import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createDb, reconcileWorkbookCredits, schema } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { loadEnv, type Env } from "../config/env.js";
import { buildApp } from "../app.js";
import { seedBenchWorkbook } from "../test/workbook-rows-dataset.js";
import { RUN_TEST_PROVIDERS, fakeFetch, phoneFor, type FakeProvider } from "../test/workbook-run-providers.js";
import { createSharedWorkbookCreditHolds } from "../services/workbook-shared-holds.js";
import { processRunChunk } from "../services/workbook-run-engine.js";
import { EXPORT_ACCEPT_TARGET_MS, csvChunks, runExportJob } from "../services/workbook-exports.service.js";
import { importStorage } from "../services/workbook-import-storage.js";
import { startWorkbookRunWorker } from "../workers/workbook-run.worker.js";
import { startWorkbookImportWorker } from "../workers/workbook-import.worker.js";
import { useWorkbookExportQueue } from "../workers/workbook-export.queue.js";

/**
 * WB2-110: a 100,000-row workbook with three enrichment columns running at once while five people scroll, search and
 * filter it, against the PRD §10 targets. Real HTTP, a real queue and the real run workers (in this process, as they are
 * deployed); the data provider is a stand-in at its address, and credits are held in the shared reservation table.
 *
 * Skipped unless asked for. Use a throwaway database and a throwaway Redis:
 *   LOAD_BENCHMARK=1 WORKBOOK_LOAD_REDIS_URL=redis://localhost:56379 DATABASE_URL=postgresql://.../wb_load \
 *     npx vitest run src/routes/workbook-v2-load.bench.test.ts
 * LOAD_BENCHMARK_REPORT=<file> writes the results as JSON. LOAD_SECONDS (default 180) is how long the runs are watched.
 * LOAD_ROWS and LOAD_USERS change the size. LOAD_IMPORT=1 also imports a 100,000-row CSV into a second workbook while all
 * of that is going on, and holds it to the import target; the other measurements then include its load.
 * LOAD_EXPORT_SAMPLES=1 also asks for an export every few seconds throughout, through the real queue, for the p50, p95 and
 * p99 of acceptance: queued ones (cancelled once accepted) apart from small ones answered for direct download, which are
 * not queued. Use a long run: 600 seconds gives about 90 samples.
 */
const base = loadEnv();
const redisUrl = process.env.WORKBOOK_LOAD_REDIS_URL;
const enabled = process.env.LOAD_BENCHMARK === "1" && Boolean(base.DATABASE_URL) && Boolean(redisUrl);
const ROWS = Number(process.env.LOAD_ROWS ?? 100_000);
const USERS = Number(process.env.LOAD_USERS ?? 5);
const SECONDS = Number(process.env.LOAD_SECONDS ?? 180);
const PROVIDER_LATENCY_MS = Number(process.env.LOAD_PROVIDER_LATENCY_MS ?? 100);
/** The provider's limit for the run, calls a minute: respected if no minute holds more. */
const PROVIDER_PER_MINUTE = Number(process.env.LOAD_PROVIDER_PER_MINUTE ?? 3_000);
const IMPORT = process.env.LOAD_IMPORT === "1";
const IMPORT_ROWS = 100_000;
const EXPORT_SAMPLES = process.env.LOAD_EXPORT_SAMPLES === "1";
/** Creating an export is limited to ten a minute for each caller. */
const EXPORT_SAMPLE_EVERY_MS = 6_500;
const TARGETS = { windowP95: 300, queryP95: 1_500, liveP95: 2_000, exportAccepted: EXPORT_ACCEPT_TARGET_MS, overheadPerRow: 50, import: 120_000 };

describe.skipIf(!enabled)("WB2-110 load: three enrichment columns and five users on 100,000 rows", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = Math.random().toString(36).slice(2, 10);
  const email = `wb2-load-${suffix}@test.com`;
  const report: Record<string, unknown> = {};
  const realFetch = globalThis.fetch;
  const provider: FakeProvider = { calls: [], busy: 0, delayMs: PROVIDER_LATENCY_MS };
  const callTimes: number[] = [];
  const config = {
    ...base,
    ...RUN_TEST_PROVIDERS,
    REDIS_URL: redisUrl!,
    CLERK_SECRET_KEY: undefined,
    LOG_LEVEL: "fatal" as const,
    OPENSEARCH_URL: undefined,
    EXPORTS_BUCKET: undefined,
    EARLY_ACCESS_GATE_ENABLED: "true" as const,
    RATE_LIMIT_MAX: 10_000_000,
    WORKBOOK_PROVIDER_RATE_LIMITS: JSON.stringify({ lusha: PROVIDER_PER_MINUTE }),
  } as unknown as Env;
  const previousDir = process.env.WORKBOOK_IMPORTS_LOCAL_DIR;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let origin: string;
  let dir: string;
  let workspaceId: string;
  let userId: string;
  let workbookId: string;
  let col: Record<string, string>;
  /** Each enrichment column and the input column whose value it looks up. */
  const enrich: Array<{ id: string; reads: string }> = [];

  const api = async (method: string, p: string, body?: unknown) => {
    const started = performance.now();
    const res = await realFetch(`${origin}/api/v1/workbooks-v2/${workbookId}${p}`, {
      method,
      headers: { "x-stub-user-email": email, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const ms = performance.now() - started;
    if (!res.ok) throw new Error(`${method} ${p} ${res.status} ${text.slice(0, 300)}`);
    return { ms, json: JSON.parse(text) as any, kb: text.length / 1024 };
  };
  const stats = (times: number[]) => {
    const sorted = [...times].sort((a, z) => a - z);
    const at = (p: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? 0);
    return { n: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
  };

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "wb2-load-"));
    process.env.WORKBOOK_IMPORTS_LOCAL_DIR = dir;
    // Only the provider's address is stood in for; everything else goes out as usual.
    const stand = fakeFetch(provider, () => callTimes.push(Date.now()));
    globalThis.fetch = (async (url: any, init?: any) => (String(url?.url ?? url).startsWith("https://api.lusha.com") ? stand(url, init) : realFetch(url, init))) as typeof fetch;
    useWorkbookExportQueue({ ready: async () => true, enqueue: async () => {} });
    app = await buildApp(config);
    origin = await app.listen({ port: 0, host: "127.0.0.1" });
    await realFetch(`${origin}/api/v1/me`, { headers: { "x-stub-user-email": email } });
    const [u] = await db.select().from(schema.users).where(eq(schema.users.email, email));
    const [m] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, u!.id));
    userId = u!.id;
    workspaceId = m!.workspaceId;
    await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, workspaceId));
    await db.insert(schema.entitlements).values([
      { workspaceId, key: "feature.workbooks_v2", value: true, source: "test" },
      { workspaceId, key: "workbooks.row_limit", value: Math.max(200_000, ROWS), source: "test" },
    ]);
    await db.insert(schema.creditBalances).values({ workspaceId, balance: 100_000_000 }).onConflictDoUpdate({ target: schema.creditBalances.workspaceId, set: { balance: 100_000_000 } });
    invalidateWorkspaceAccess(workspaceId);
    // Neighbours, so no query can rely on this workbook being alone.
    for (let i = 0; i < 3; i++) {
      const [ws] = await sql`insert into workspaces (name, slug) values ('Load neighbour', ${`wb2-load-${suffix}-${i}`}) returning id`;
      await seedBenchWorkbook(sql, ws!.id as string, null, 20_000);
    }
    const seeded = await seedBenchWorkbook(sql, workspaceId, userId, ROWS);
    workbookId = seeded.workbookId;
    col = seeded.columns;
    for (const [label, reads] of [["Phone A", col.firstName!], ["Phone B", col.lastName!], ["Phone C", col.company!]] as const) {
      const made = await api("POST", "/columns", { name: label, type: "enrichment", operation: "find_phone", config: { inputs: { fullName: { columnId: reads }, companyDomain: { columnId: col.domain! } } } });
      enrich.push({ id: made.json.data.id, reads });
    }
    await sql`analyze`;
    const [facts] = await sql`select version() as postgres, current_setting('shared_buffers') as shared_buffers, current_setting('work_mem') as work_mem,
      (select count(*)::int from workbook_rows where workbook_id = ${workbookId}) as rows, (select count(*)::int from workbook_cells where workbook_id = ${workbookId}) as cells,
      (select count(*)::int from workbook_columns where workbook_id = ${workbookId}) as columns`;
    // Where the database's time goes, if it keeps statement statistics.
    await sql`select pg_stat_statements_reset()`.catch(() => {});
    report.environment = { ...facts, node: process.version, cpus: os.cpus().length, users: USERS, seconds: SECONDS, providerLatencyMs: PROVIDER_LATENCY_MS, providerPerMinute: PROVIDER_PER_MINUTE };
  }, 900_000);

  afterAll(async () => {
    globalThis.fetch = realFetch;
    useWorkbookExportQueue(null);
    if (process.env.LOAD_BENCHMARK_REPORT) writeFileSync(process.env.LOAD_BENCHMARK_REPORT, JSON.stringify(report, null, 2));
    process.stdout.write(`\nLOAD ${JSON.stringify(report)}\n`);
    await app?.close();
    await sql.end();
    if (previousDir === undefined) delete process.env.WORKBOOK_IMPORTS_LOCAL_DIR;
    else process.env.WORKBOOK_IMPORTS_LOCAL_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  }, 600_000);

  it("adds under 50 ms of Skout's own time to each row", async () => {
    const column = enrich[0]!.id;
    const ids = (await sql`select id from workbook_rows where workbook_id = ${workbookId} order by position desc limit 1000`).map((r) => Number(r.id));
    const preview = await api("POST", "/runs/preview", { columnId: column, scope: "selected", rowIds: ids });
    const started = await api("POST", "/runs", { columnId: column, scope: "selected", rowIds: ids, previewToken: preview.json.data.previewToken });
    const holds = createSharedWorkbookCreditHolds(db);
    // One row at a time with a provider that answers at once: what is left is Skout's own work.
    provider.delayMs = 0;
    const began = performance.now();
    for (;;) if ((await processRunChunk({ db, config, holds, concurrency: 1 }, workspaceId, started.json.data.id)).state !== "more") break;
    const perRow = (performance.now() - began) / ids.length;
    provider.delayMs = PROVIDER_LATENCY_MS;
    report.overhead = { rows: ids.length, msPerRow: Number(perRow.toFixed(1)), targetMs: TARGETS.overheadPerRow, pass: perRow < TARGETS.overheadPerRow };
    expect(perRow).toBeLessThan(TARGETS.overheadPerRow);
  }, 600_000);

  it("keeps five users, live updates and export within target while three columns run, charging each cell once", async () => {
    const stopWorkers = [await startWorkbookRunWorker(config)];
    const runs: string[] = [];
    const startTimes: Record<string, number> = {};
    for (const [i, column] of enrich.entries()) {
      const preview = await api("POST", "/runs/preview", { columnId: column.id, scope: "empty" });
      const started = await api("POST", "/runs", { columnId: column.id, scope: "empty", previewToken: preview.json.data.previewToken });
      startTimes[`column${i + 1}`] = Math.round(preview.ms + started.ms);
      runs.push(started.json.data.id);
    }
    report.runStartMs = startTimes;
    callTimes.length = 0;
    const began = Date.now();
    const until = began + SECONDS * 1_000;
    const times: Record<string, number[]> = { window: [], sort: [], filter: [], search: [], heavy: [] };
    const errors: string[] = [];
    let peakRss = process.memoryUsage().rss;
    const progress: Array<{ at: number; done: number[] }> = [];

    const user = async (n: number) => {
      let i = 0;
      while (Date.now() < until) {
        const offset = ((n * 7919 + i * 4801) % (ROWS - 200) + (ROWS - 200)) % (ROWS - 200);
        // Mostly scrolling, with searching, sorting and filtering mixed in, and now and then the largest request allowed.
        const turn = (i + n) % 10;
        try {
          if (turn < 6) times.window!.push((await api("GET", `/rows?offset=${offset}&limit=200`)).ms);
          else if (turn === 6) times.sort!.push((await api("POST", "/rows/query", { offset: 0, limit: 200, sort: [{ columnId: col.employees!, direction: i % 2 ? "asc" : "desc" }] })).ms);
          else if (turn === 7) times.filter!.push((await api("POST", "/rows/query", { offset: 0, limit: 200, filters: [{ type: "value", columnId: col.employees!, op: "gt", value: 5_000 + (i % 7) * 1_000 }], sort: [{ columnId: col.company!, direction: "asc" }] })).ms);
          else if (turn === 8) times.search!.push((await api("POST", "/rows/query", { offset: 0, limit: 200, search: ["Acme", "Sharma", "Labs", "zzzz", "Berlin"][i % 5] })).ms);
          else if (i % 3 === 0) {
            const filters = [col.firstName, col.lastName, col.company, col.domain, col.location, col.workEmail, col.seniority, col.industry].map((columnId) => ({ type: "value", columnId, op: "has_value" }));
            filters.push({ type: "value", columnId: col.employees, op: "gt", value: 100 } as never, { type: "value", columnId: col.score, op: "gt", value: 10 } as never);
            times.heavy!.push((await api("POST", "/rows/query", { offset: 0, limit: 200, filters, sort: [{ columnId: col.company!, direction: "asc" }, { columnId: col.employees!, direction: "desc" }, { columnId: col.lastName!, direction: "asc" }] })).ms);
          } else times.window!.push((await api("GET", `/rows?offset=${offset}&limit=200`)).ms);
        } catch (error) {
          errors.push(String(error).slice(0, 200));
        }
        i += 1;
        // A person looks before the next action.
        await new Promise((resolve) => setTimeout(resolve, 250 + ((i * 131 + n * 57) % 500)));
      }
    };

    // One browser following the runs, as the grid does, by long polling.
    const delays: number[] = [];
    let resyncs = 0;
    let batches = 0;
    const watch = async () => {
      let cursor = (await api("GET", "/changes")).json.data.cursor as string;
      while (Date.now() < until) {
        const answer = (await api("GET", `/changes?wait=10&cursor=${encodeURIComponent(cursor)}`)).json.data;
        const received = Date.now();
        cursor = answer.cursor;
        batches += 1;
        if (answer.resync) resyncs += 1;
        for (const change of answer.cells) if (change.cell?.updatedAt && Date.parse(change.cell.updatedAt) >= began) delays.push(received - Date.parse(change.cell.updatedAt));
        // The grid's own pause between answers, which keeps it inside the request limit.
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    };

    // A worker is replaced half way, as a deployment or crash recovery would.
    const restart = async () => {
      await new Promise((resolve) => setTimeout(resolve, (SECONDS * 1_000) / 2));
      await stopWorkers.pop()!();
      stopWorkers.push(await startWorkbookRunWorker(config));
    };
    const sample = async () => {
      while (Date.now() < until) {
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
        const done = await sql`select run_id, count(*) filter (where status = 'done')::int as n from workbook_run_rows where run_id in ${sql(runs)} group by run_id`;
        progress.push({ at: Date.now() - began, done: runs.map((id) => Number(done.find((d) => d.run_id === id)?.n ?? 0)) });
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
    };

    // A CSV import into another workbook of the workspace while everything runs: from the first byte of the upload until
    // the import says it is complete.
    const importing = (async () => {
      if (!IMPORT) return null;
      const stop = await startWorkbookImportWorker(config);
      try {
        await new Promise((resolve) => setTimeout(resolve, Math.min(10_000, (SECONDS * 1_000) / 8)));
        const workbooksUrl = `${origin}/api/v1/workbooks-v2`;
        const headers = { "x-stub-user-email": email, "content-type": "application/json" };
        const target = ((await (await realFetch(workbooksUrl, { method: "POST", headers, body: JSON.stringify({ name: "Imported under load" }) })).json()) as any).data.id as string;
        const lines = ["First name,Last name,Email,Company,Company domain,Job title"];
        for (let i = 0; i < IMPORT_ROWS; i++) lines.push(`First${i},Last${i},person${i}@company${i % 9_000}.com,Company ${i % 9_000},company${i % 9_000}.com,Head of Operations`);
        const started = performance.now();
        const upload = await realFetch(`${workbooksUrl}/${target}/imports`, { method: "POST", headers: { "x-stub-user-email": email, "content-type": "text/csv", "x-file-name": "load.csv" }, body: `${lines.join("\n")}\n` });
        const uploaded = ((await upload.json()) as any).data;
        const mapping = uploaded.preview.suggestions.map((s: any) => ({ header: s.header, ...s.target }));
        const confirmed = await realFetch(`${workbooksUrl}/${target}/imports/${uploaded.id}/confirm`, { method: "POST", headers, body: JSON.stringify({ columns: mapping, dedupe: { key: "email" } }) });
        if (!confirmed.ok) throw new Error(`confirm ${confirmed.status} ${(await confirmed.text()).slice(0, 200)}`);
        for (;;) {
          const state = ((await (await realFetch(`${workbooksUrl}/${target}/imports/${uploaded.id}`, { headers })).json()) as any).data;
          if (state.status !== "queued" && state.status !== "processing") return { status: state.status as string, rows: state.counts.imported as number, ms: Math.round(performance.now() - started) };
          if (performance.now() - started > 600_000) return { status: "unfinished", rows: state.counts.imported as number, ms: Math.round(performance.now() - started) };
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      } finally {
        await stop();
      }
    })();

    // Export of all rows while everything runs: how soon the first rows are written, and the whole background file.
    const exporting = (async () => {
      await new Promise((resolve) => setTimeout(resolve, Math.min(20_000, (SECONDS * 1_000) / 4)));
      const all = [col.firstName!, col.lastName!, col.company!, col.domain!, col.workEmail!, ...enrich.map((e) => e.id)];
      let t = performance.now();
      const stream = csvChunks(db, workbookId, { scope: "all", columnIds: all });
      await stream.next();
      await stream.next();
      const firstRowsMs = performance.now() - t;
      await stream.return(undefined);
      // Accepted through the real queue: what the five-second target is about (EXPORT_ACCEPT_TARGET_MS).
      useWorkbookExportQueue(null);
      t = performance.now();
      const made = (await api("POST", "/exports", { scope: "all", columnIds: all })).json.data;
      const acceptedMs = performance.now() - t;
      if (!EXPORT_SAMPLES) useWorkbookExportQueue({ ready: async () => true, enqueue: async () => {} });
      await runExportJob(db, config, importStorage(config)!, made.id, true);
      const fileReadyMs = performance.now() - t;
      t = performance.now();
      const download = await realFetch(`${origin}/api/v1/workbooks-v2/${workbookId}/exports/${made.id}/download`, { headers: { "x-stub-user-email": email } });
      const reader = download.body!.getReader();
      await reader.read();
      const downloadFirstByteMs = performance.now() - t;
      let bytes = 0;
      for (let part = await reader.read(); !part.done; part = await reader.read()) bytes += part.value.length;
      return { firstRowsMs: Math.round(firstRowsMs), acceptedMs: Math.round(acceptedMs), fileReadyMs: Math.round(fileReadyMs), downloadFirstByteMs: Math.round(downloadFirstByteMs), megabytes: Number((bytes / 1024 / 1024).toFixed(1)) };
    })();

    // Acceptance only, many times over: every row, or the rows a sort and a search give, through the real queue.
    const accepting = (async () => {
      if (!EXPORT_SAMPLES) return null;
      const accepted: Record<"queued" | "direct", number[]> = { queued: [], direct: [] };
      // After the one export above, so that the two do not share a minute's limit at the start.
      await new Promise((resolve) => setTimeout(resolve, Math.min(60_000, (SECONDS * 1_000) / 3)));
      useWorkbookExportQueue(null);
      const columnIds = [col.firstName!, col.lastName!, col.company!, col.workEmail!];
      const kinds = [{ scope: "all" }, { scope: "all", sort: [{ columnId: col.company!, direction: "asc" }] }, { scope: "filtered", search: "Labs" }];
      for (let i = 0; Date.now() < until; i++) {
        const began = performance.now();
        try {
          const made = await api("POST", "/exports", { ...kinds[i % kinds.length], columnIds });
          // Over 10,000 rows is queued and emailed; fewer is ready at once, with nothing to cancel.
          const queued = made.json.data.delivery === "email";
          accepted[queued ? "queued" : "direct"].push(made.ms);
          if (queued) await api("POST", `/exports/${made.json.data.id}/cancel`, {});
        } catch (error) {
          errors.push(String(error).slice(0, 200));
        }
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, EXPORT_SAMPLE_EVERY_MS - (performance.now() - began))));
      }
      return { queued: stats(accepted.queued), direct: stats(accepted.direct) };
    })();

    const [, exported, imported, acceptance] = await Promise.all([Promise.all([...Array.from({ length: USERS }, (_, n) => user(n)), watch(), restart(), sample()]), exporting, importing, accepting]);
    if (imported) report.import = imported;
    if (acceptance) report.exportAcceptance = acceptance;
    for (const id of runs) await api("POST", `/runs/${id}/cancel`, {});
    // Let the workers finish the rows they hold.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    await stopWorkers.pop()!();

    const elapsed = (Date.now() - began) / 1_000;
    const processed = (await sql`select r.id, count(*) filter (where x.status = 'done')::int as done, count(*) filter (where x.outcome = 'found')::int as found
      from workbook_runs r join workbook_run_rows x on x.run_id = r.id where r.id in ${sql(runs)} group by r.id`) as unknown as Array<{ done: number; found: number }>;
    const total = processed.reduce((sum, r) => sum + r.done, 0);
    // The most calls in any 60-second window.
    callTimes.sort((a, z) => a - z);
    let peakPerMinute = 0;
    for (let a = 0, z = 0; z < callTimes.length; z++) {
      while (callTimes[z]! - callTimes[a]! >= 60_000) a++;
      peakPerMinute = Math.max(peakPerMinute, z - a + 1);
    }
    // The throttle counts calendar minutes, so that is the limit it can keep; the rolling figure shows bursts across a boundary.
    const minutes = new Map<number, number>();
    for (const at of callTimes) minutes.set(Math.floor(at / 60_000), (minutes.get(Math.floor(at / 60_000)) ?? 0) + 1);
    const peakCalendarMinute = Math.max(0, ...minutes.values());
    // Every found cell holds its own column's answer for its own row: no column overwrote another.
    const cells = (await sql`
      select c.column_id, c.value #>> '{}' as value, i.value #>> '{}' as input
      from workbook_cells c
      join workbook_run_rows x on x.row_id = c.row_id and x.status = 'done' and x.outcome = 'found'
      join workbook_runs r on r.id = x.run_id and r.column_id = c.column_id
      join workbook_cells i on i.workbook_id = c.workbook_id and i.row_id = c.row_id
        and i.column_id = case c.column_id when ${enrich[0]!.id}::uuid then ${enrich[0]!.reads}::uuid when ${enrich[1]!.id}::uuid then ${enrich[1]!.reads}::uuid else ${enrich[2]!.reads}::uuid end
      where c.workbook_id = ${workbookId} and r.id in ${sql(runs)}`) as unknown as Array<{ column_id: string; value: string; input: string }>;
    const wrong = cells.filter((c) => c.value !== phoneFor(c.input.split(" ")[0]!)).length;
    const [charges] = await sql`select count(*)::int as n, count(distinct reference_id)::int as cells from credit_transactions where workspace_id = ${workspaceId} and kind = 'consume'`;
    const reconciled = await reconcileWorkbookCredits(db, { workspaceId });
    const [open] = await sql`select count(*)::int as n from workbook_run_rows x join workbook_runs r on r.id = x.run_id where r.workbook_id = ${workbookId} and x.status = 'answered'`;

    const latency = Object.fromEntries(Object.entries(times).map(([kind, t]) => [kind, stats(t)]));
    const live = { ...stats(delays), batches, resyncs };
    report.users = { latency, errors: errors.length, firstErrors: errors.slice(0, 3) };
    report.live = live;
    report.export = exported;
    report.runs = {
      seconds: Math.round(elapsed),
      rowsProcessed: total,
      perColumn: processed.map((r) => r.done),
      rowsPerSecond: Math.round(total / elapsed),
      providerCalls: callTimes.length,
      peakCallsInACalendarMinute: peakCalendarMinute,
      peakCallsInAny60Seconds: peakPerMinute,
      providerLimitPerMinute: PROVIDER_PER_MINUTE,
      progress: progress.filter((_, i) => i % 6 === 0),
    };
    report.integrity = { foundCellsChecked: cells.length, wrongValues: wrong, charges: charges!.n, chargedCells: charges!.cells, reconciliationFindings: reconciled.findings.map((f) => f.problem), answeredLeft: open!.n };
    report.topQueries = await sql`select round(total_exec_time)::int as total_ms, calls::int, round(mean_exec_time::numeric, 1)::float as mean_ms, left(regexp_replace(query, '\\s+', ' ', 'g'), 220) as query
      from pg_stat_statements where dbid = (select oid from pg_database where datname = current_database()) order by total_exec_time desc limit 15`.catch(() => []);
    report.memory = { peakRssMB: Math.round(peakRss / 1024 / 1024) };
    report.targets = {
      window200p95: { target: TARGETS.windowP95, measured: latency.window!.p95, pass: latency.window!.p95 < TARGETS.windowP95 },
      sortFilterSearchP95: { target: TARGETS.queryP95, measured: Math.max(latency.sort!.p95, latency.filter!.p95, latency.search!.p95), pass: Math.max(latency.sort!.p95, latency.filter!.p95, latency.search!.p95) < TARGETS.queryP95 },
      largestRequestP95: { target: TARGETS.queryP95, measured: latency.heavy!.p95, pass: latency.heavy!.p95 < TARGETS.queryP95 },
      liveP95: { target: TARGETS.liveP95, measured: live.p95, pass: live.p95 < TARGETS.liveP95 },
      exportAccepted: { target: TARGETS.exportAccepted, measured: exported.acceptedMs, pass: exported.acceptedMs < TARGETS.exportAccepted },
      ...(acceptance ? { exportQueuedP99: { target: TARGETS.exportAccepted, measured: acceptance.queued.p99, pass: acceptance.queued.n > 0 && acceptance.queued.p99 < TARGETS.exportAccepted } } : {}),
      ...(imported ? { importMs: { target: TARGETS.import, measured: imported.ms, pass: imported.status === "completed" && imported.ms < TARGETS.import } } : {}),
    };

    expect(errors).toEqual([]);
    expect(processed.every((r) => r.done > 0), "all three columns made progress").toBe(true);
    expect(wrong).toBe(0);
    expect(charges!.n).toBe(charges!.cells);
    expect(reconciled.findings).toEqual([]);
    expect(peakCalendarMinute).toBeLessThanOrEqual(PROVIDER_PER_MINUTE);
    expect(Object.entries(report.targets as Record<string, { pass: boolean }>).filter(([, t]) => !t.pass).map(([name]) => name)).toEqual([]);
  }, SECONDS * 1_000 + 900_000);
});
