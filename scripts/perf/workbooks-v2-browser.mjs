// WB2-110: the Workbooks V2 grid in a real browser, on a 100,000-row workbook of a LOCAL stack with stand-in providers.
// Frame rate (requestAnimationFrame), long tasks, a CPU profile, memory after forced collection, window requests, jumps
// to far rows, search, live updates while a run works, and export as the person sees it.
//
//   PLAYWRIGHT=<path to @playwright/test/index.mjs> node scripts/perf/workbooks-v2-browser.mjs <account.json> <out dir> [gpu|software] [run]
//
// account.json: { email, password, workbookId, columns } of a throwaway account. Web on :3300/app, API on :3301.
import { readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "@playwright/test");
const [accountFile, out, mode = "gpu", withRun] = process.argv.slice(2);
const web = process.env.WEB_URL ?? "http://127.0.0.1:3300/app";
const api = process.env.API_URL ?? "http://127.0.0.1:3301/api/v1";
if (![web, api].every((u) => ["127.0.0.1", "localhost"].includes(new URL(u).hostname))) throw new Error("Local stacks only: this starts runs.");
const who = JSON.parse(readFileSync(accountFile, "utf8"));
mkdirSync(out, { recursive: true });
const label = `${mode}${withRun ? "-run" : ""}`;
const report = { mode, concurrentRun: Boolean(withRun), viewport: "1440x900", rows: 100_000 };

const login = await (await fetch(`${api}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: who.email, password: who.password }) })).json();
const token = login.data?.accessToken ?? login.accessToken;
const call = async (method, path, body) => {
  const r = await fetch(`${api}${path}`, { method, headers: { authorization: `Bearer ${token}`, "idempotency-key": randomUUID(), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const json = await r.json().catch(() => ({}));
  if (r.status >= 300) throw new Error(`${method} ${path} ${r.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.data ?? json;
};

const args = mode === "gpu" ? ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"] : ["--use-angle=swiftshader", "--disable-gpu-compositing"];
const browser = await chromium.launch({ args: [...args, "--enable-precise-memory-info"] });
report.browser = `Chromium ${browser.version()} (headless)`;
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send("Performance.enable");
await cdp.send("Profiler.enable");
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 200)));

// Every read of rows and of changes, with how long it took.
const reads = [];
const sentAt = new Map();
const live = [];
page.on("request", (r) => /\/workbooks-v2\/[^/]+\/(rows|changes)/.test(r.url()) && sentAt.set(r, Date.now()));
page.on("requestfinished", async (r) => {
  if (!sentAt.has(r)) return;
  const kind = r.url().includes("/changes") ? "changes" : r.url().includes("/rows/query") ? "query" : "window";
  reads.push({ kind, ms: Date.now() - sentAt.get(r), url: r.url() });
  if (kind === "changes") {
    const received = Date.now();
    const body = await (await r.response())?.json().catch(() => null);
    for (const c of body?.data?.cells ?? []) if (c.cell?.updatedAt && Date.parse(c.cell.updatedAt) > runStartedAt) live.push(received - Date.parse(c.cell.updatedAt));
  }
});
page.on("requestfailed", (r) => sentAt.delete(r));
let runStartedAt = Number.MAX_SAFE_INTEGER;

await page.goto(`${web}/sign-in`);
await page.locator('input[type="email"]').fill(who.email);
await page.getByRole("button", { name: "Continue", exact: true }).click();
await page.locator('input[type="password"]').fill(who.password);
await page.getByRole("button", { name: /^(sign in|continue|log in)$/i }).click();
await page.waitForURL((u) => !u.pathname.includes("sign-in"), { timeout: 90_000 });
await page.waitForTimeout(1500);
const welcome = page.getByRole("button", { name: "Skip for now" });
if (await welcome.count()) await welcome.first().click();
await page.evaluate(() => localStorage.setItem("skout.workbooks_v2.tour", "dismissed"));

let runId;
if (withRun) {
  const c = who.columns;
  const column = await call("POST", `/workbooks-v2/${who.workbookId}/columns`, { name: `Work email ${randomUUID().slice(0, 4)}`, type: "enrichment", operation: "find_email", config: { inputs: { firstName: { columnId: c.firstName }, lastName: { columnId: c.lastName }, companyDomain: { columnId: c.domain } } } });
  const preview = await call("POST", `/workbooks-v2/${who.workbookId}/runs/preview`, { columnId: column.id, scope: "all" });
  runStartedAt = Date.now();
  const run = await call("POST", `/workbooks-v2/${who.workbookId}/runs`, { columnId: column.id, scope: "all", previewToken: preview.previewToken, ...(preview.confirmation?.required ? { confirmationToken: preview.confirmation.token } : {}), ...(preview.requiresConfirmation ? { confirmOverwrite: true } : {}) });
  runId = run.id;
}

const opened = Date.now();
const first = page.waitForResponse((r) => /\/rows(\?offset=|\/query)/.test(r.url()), { timeout: 60_000 });
await page.goto(`${web}/enrichment/workbooks-v2/${who.workbookId}`);
const canvas = page.locator('[data-testid="data-grid-canvas"]').first();
await canvas.waitFor({ timeout: 90_000 });
await first;
report.openToFirstRowsMs = Date.now() - opened;
await page.waitForTimeout(2500);
report.renderer = await page.evaluate(() => {
  const gl = document.createElement("canvas").getContext("webgl");
  const x = gl?.getExtension("WEBGL_debug_renderer_info");
  return x ? gl.getParameter(x.UNMASKED_RENDERER_WEBGL) : "unknown";
});
await canvas.scrollIntoViewIfNeeded();
const box = await canvas.boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 300));

const memory = async (at) => {
  await cdp.send("HeapProfiler.collectGarbage");
  const metrics = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
  return { at, heapUsedMB: Math.round(metrics.JSHeapUsedSize / 1048576), domNodes: metrics.Nodes, listeners: metrics.JSEventListeners };
};
report.memory = [await memory("opened")];
const scroller = () => page.evaluate(() => { const e = document.querySelector(".dvn-scroller"); return e ? { top: e.scrollTop, left: e.scrollLeft } : null; });
const pct = (list, q) => (list.length ? [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(q * list.length))] : null);

const phase = async (name, ms, every, dx, dy, profile = false) => {
  const from = reads.length;
  await page.evaluate(() => {
    window.__f = [];
    window.__long = [];
    window.__po = new PerformanceObserver((list) => list.getEntries().forEach((e) => window.__long.push(e.duration)));
    window.__po.observe({ entryTypes: ["longtask"] });
    const tick = (t) => { window.__f.push(t); window.__r = requestAnimationFrame(tick); };
    window.__r = requestAnimationFrame(tick);
  });
  if (profile) { await cdp.send("Profiler.setSamplingInterval", { interval: 1000 }); await cdp.send("Profiler.start"); }
  const before = await scroller();
  const start = Date.now();
  let i = 0;
  while (Date.now() - start < ms) {
    if (dx || dy) await page.mouse.wheel(typeof dx === "function" ? dx(i) : dx, dy);
    i += 1;
    await page.waitForTimeout(every);
  }
  const cpu = profile ? (await cdp.send("Profiler.stop")).profile : null;
  const { frames, long } = await page.evaluate(() => { cancelAnimationFrame(window.__r); window.__po.disconnect(); return { frames: window.__f, long: window.__long }; });
  const after = await scroller();
  const d = frames.slice(1).map((t, k) => t - frames[k]);
  const mine = reads.slice(from);
  const windows = mine.filter((r) => r.kind !== "changes");
  const result = {
    seconds: ms / 1000,
    frames: d.length,
    fps: Number((d.length / ((frames.at(-1) - frames[0]) / 1000)).toFixed(1)),
    frameMs: { p50: Number(pct(d, 0.5).toFixed(1)), p95: Number(pct(d, 0.95).toFixed(1)), p99: Number(pct(d, 0.99).toFixed(1)), max: Number(Math.max(...d).toFixed(1)) },
    framesOver25msPct: Number(((100 * d.filter((x) => x > 25).length) / d.length).toFixed(2)),
    longTasks: { count: long.length, totalMs: Math.round(long.reduce((a, b) => a + b, 0)), maxMs: Math.round(Math.max(0, ...long)) },
    rowsScrolled: before && after ? Math.round(Math.abs(after.top - before.top) / 44) : null,
    windowRequests: windows.length,
    windowRequestMs: { p50: pct(windows.map((r) => r.ms), 0.5), p95: pct(windows.map((r) => r.ms), 0.95), max: pct(windows.map((r) => r.ms), 1) },
    changeRequests: mine.length - windows.length,
  };
  if (cpu) {
    const file = `${out}/browser-${label}-${name.replace(/ /g, "-")}.cpuprofile.gz`;
    writeFileSync(file, gzipSync(JSON.stringify(cpu)));
    const byId = new Map(cpu.nodes.map((n) => [n.id, n]));
    const self = new Map();
    let total = 0;
    cpu.samples.forEach((id, k) => {
      const f = byId.get(id).callFrame;
      const key = f.url ? `${f.functionName || "(anonymous)"} ${f.url.split("/").pop()}:${f.lineNumber}` : f.functionName || "(anonymous)";
      const t = cpu.timeDeltas[k] ?? 0;
      total += t;
      self.set(key, (self.get(key) ?? 0) + t);
    });
    result.cpuProfile = { file: file.split("/").pop(), kB: Math.round(statSync(file).size / 1024), topSelfPct: [...self].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name_, t]) => [name_, Number(((100 * t) / total).toFixed(1))]) };
  }
  report[name] = result;
  console.log(name, JSON.stringify({ ...result, cpuProfile: undefined }));
};

await phase("idle", 3000, 500, 0, 0);
await phase("steady scroll", 15_000, 100, 0, 120);
await phase("fast scroll", 20_000, 50, 0, 500);
await phase("fling", 30_000, 50, 0, 3500, true);
report.memory.push(await memory("after flinging"));
await phase("sideways", 10_000, 50, (i) => (Math.floor(i / 60) % 2 ? -60 : 60), 0);

// Jumps: how long a far part of the workbook takes to have its rows.
const jumps = [];
for (const row of [50_000, 99_000, 200, 75_000, 25_000, 90_000, 10_000, 60_000]) {
  const offset = Math.floor(row / 100) * 100;
  const cached = reads.some((r) => r.url.includes(`offset=${offset}&`));
  const t = Date.now();
  const answered = cached ? null : page.waitForResponse((r) => r.url().includes(`/rows?offset=${offset}&`), { timeout: 20_000 }).catch(() => null);
  await page.evaluate((top) => { document.querySelector(".dvn-scroller").scrollTop = top; }, row * 44);
  if (answered) await answered;
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  jumps.push({ row, ms: Date.now() - t, wasCached: cached });
  await page.waitForTimeout(400);
}
report.jumps = jumps;
report.memory.push(await memory("after jumps"));

// Search, as typed: from the last key to the filtered rows' answer.
const box_ = page.getByRole("searchbox", { name: "Search this workbook" });
const searched = [];
for (const word of ["Acme", "Sharma", "Berlin"]) {
  await box_.fill("");
  await page.waitForTimeout(1200);
  const answered = page.waitForResponse((r) => r.url().includes("/rows/query") && (r.request().postData() ?? "").includes(word), { timeout: 30_000 });
  const t = Date.now();
  await box_.fill(word);
  await answered;
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  searched.push({ word, ms: Date.now() - t });
}
await box_.fill("");
report.searchTypedToRowsMs = searched;
await page.waitForTimeout(1500);

// Export as the person sees it: click, something visible, file ready, file in hand.
await page.getByRole("button", { name: "Export", exact: true }).first().click();
const dialog = page.getByRole("dialog").last();
await dialog.getByText("All rows").waitFor({ timeout: 30_000 });
const t0 = Date.now();
await dialog.getByRole("button", { name: "Export", exact: true }).click();
await dialog.getByText(/A link will be emailed|rows are ready|Waiting|Preparing/).first().waitFor({ timeout: 60_000 });
const visibleMs = Date.now() - t0;
const exportWait = dialog.getByText(/rows are ready/).first();
await exportWait.waitFor({ timeout: 240_000 });
const readyMs = Date.now() - t0;
const clicked = Date.now();
const download = page.waitForEvent("download", { timeout: 120_000 });
await dialog.getByRole("button", { name: "Download", exact: true }).click();
const file = await download;
const path = await file.path();
report.export = { clickToVisibleProgressMs: visibleMs, clickToReadyShownMs: readyMs, downloadClickToFileSavedMs: Date.now() - clicked, clickToFileSavedWithImmediateDownloadMs: Date.now() - t0, megabytes: Number((statSync(path).size / 1048576).toFixed(1)), shownPolledEveryMs: 2000 };
console.log("export", JSON.stringify(report.export));

report.memory.push(await memory("end"));
if (runId) {
  const r = await call("GET", `/workbooks-v2/${who.workbookId}/runs/${runId}`);
  report.run = { status: r.status, counts: r.counts };
  report.liveUpdateMs = { n: live.length, p50: pct(live, 0.5), p95: pct(live, 0.95), max: pct(live, 1) };
  await call("POST", `/workbooks-v2/${who.workbookId}/runs/${runId}/cancel`, {});
}
report.pageErrors = pageErrors;
await page.screenshot({ path: `${out}/browser-${label}.png` });
writeFileSync(`${out}/browser-${label}.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ openMs: report.openToFirstRowsMs, renderer: report.renderer, memory: report.memory, jumps, searched, run: report.run, live: report.liveUpdateMs, errors: pageErrors.slice(0, 3) }));
await browser.close();
