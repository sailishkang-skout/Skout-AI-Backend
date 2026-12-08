/**
 * Workbooks V2 billing against the shared reservation table, with real processes (WB2-030, WB2-052, WB2-111): the built
 * API with its queue workers as a process of its own, a real queue, a real database, killed outright part way through
 * runs. The data providers are stand-ins and every person is invented.
 *
 *   export DATABASE_URL=postgresql://…@localhost:…/wb_billing_usability REDIS_URL=redis://localhost:…   # throwaway, migrated, roles seeded
 *   pnpm build
 *   tsx scripts/workbook-billing-integration.ts [report.json]
 *
 * It refuses a database that isn't local and named "usability" (the session script's own guard), since it creates
 * accounts and sets balances. It takes about eight minutes: one scenario waits out a dead worker's real lease.
 */
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { createDb, reconcileCreditLedger, schema } from "@skout/db";
import { and, asc, eq } from "drizzle-orm";
import { createSharedWorkbookCreditHolds } from "../src/services/workbook-shared-holds.js";

const url = process.env.DATABASE_URL ?? "";
const { hostname, pathname } = new URL(url || "postgres://none/none");
if (!["localhost", "127.0.0.1"].includes(hostname) || !pathname.includes("usability")) throw new Error("Only a local throwaway database with 'usability' in its name.");

const here = import.meta.dirname;
const root = path.resolve(here, "..");
const API = "http://127.0.0.1:3301/api/v1";
const { db, sql } = createDb(url);
const { creditHolds, creditTransactions, creditBalances, workbookCells, users, workspaceMembers } = schema;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── The server, as a process group that can be killed outright ──────────────

let server: ChildProcess | null = null;
async function startServer() {
  server = spawn(process.execPath, ["--import", "tsx", "scripts/usability-session.ts", "serve"], { cwd: root, env: process.env, detached: true, stdio: "ignore" });
  for (let i = 0; i < 240; i++) {
    if (await fetch(`${API}/health`).then((r) => r.ok).catch(() => false)) return;
    await sleep(500);
  }
  throw new Error("the API did not start");
}
async function killServer() {
  if (!server?.pid) return;
  process.kill(-server.pid, "SIGKILL");
  while (await fetch(`${API}/health`).then(() => true).catch(() => false)) await sleep(100);
  server = null;
}

// ── Accounts and requests ───────────────────────────────────────────────────

interface Account { email: string; password: string; token: string; workspaceId: string }
async function account(label: string): Promise<Account> {
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/usability-session.ts", "participant", label], { cwd: root, env: process.env });
  const made = JSON.parse(stdout.slice(stdout.indexOf("{"))) as { email: string; password: string };
  const [user] = await db.select().from(users).where(eq(users.email, made.email));
  const [member] = await db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, user!.id));
  const me = { ...made, token: "", workspaceId: member!.workspaceId };
  await signIn(me);
  return me;
}
async function signIn(who: Account) {
  const res = await fetch(`${API}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: who.email, password: who.password }) });
  who.token = ((await res.json()) as { data: { accessToken: string } }).data.accessToken;
}
async function call(who: Account, method: string, route: string, body?: unknown) {
  const res = await fetch(`${API}${route}`, { method, headers: { authorization: `Bearer ${who.token}`, ...(body === undefined ? {} : { "content-type": "application/json", "idempotency-key": randomUUID() }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as any;
  return { status: res.status, data: json.data ?? json, code: json.code as string | undefined };
}
const must = async (who: Account, method: string, route: string, body?: unknown) => {
  const res = await call(who, method, route, body);
  if (res.status >= 300) throw new Error(`${method} ${route} answered ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  return res.data;
};

const people = readFileSync(path.resolve(root, "../../docs/reports/data/wb2-114-session-prospects.csv"), "utf8").trim().split("\n").slice(1).map((l) => l.split(","));
interface Book { id: string; column: string }
async function workbook(who: Account, rows: number): Promise<Book> {
  const book = await must(who, "POST", "/workbooks-v2", { name: `Billing ${randomUUID().slice(0, 8)}` });
  const name = await must(who, "POST", `/workbooks-v2/${book.id}/columns`, { name: "Full name", type: "input", config: { dataType: "text" } });
  const domain = await must(who, "POST", `/workbooks-v2/${book.id}/columns`, { name: "Company domain", type: "input", config: { dataType: "domain" } });
  const [nameId, domainId] = [name.id ?? name.column.id, domain.id ?? domain.column.id];
  // Every row its own person, or later workbooks copy what earlier ones paid for (free reuse) and their runs charge
  // nothing and end at once. The first name and domain stay as the stand-in knows them.
  const tag = randomUUID().slice(0, 6);
  await must(who, "POST", `/workbooks-v2/${book.id}/rows/bulk`, { rows: Array.from({ length: rows }, (_, i) => ({ cells: { [nameId]: `${people[i % people.length]![0]} ${tag}${i}`, [domainId]: people[i % people.length]![2] } })) });
  const column = await must(who, "POST", `/workbooks-v2/${book.id}/columns`, { name: "Find work email", type: "enrichment", operation: "find_email", config: { inputs: { fullName: { columnId: nameId }, companyDomain: { columnId: domainId } } } });
  return { id: book.id, column: column.id ?? column.column.id };
}
const preview = (who: Account, b: Book, scope = "all") => must(who, "POST", `/workbooks-v2/${b.id}/runs/preview`, { columnId: b.column, scope });
async function start(who: Account, b: Book, scope = "all") {
  const seen = await preview(who, b, scope);
  const run = await must(who, "POST", `/workbooks-v2/${b.id}/runs`, { columnId: b.column, scope, previewToken: seen.previewToken });
  return { runId: run.id as string, max: seen.dataCredits.max as number };
}
const runOf = (who: Account, b: Book, runId: string) => must(who, "GET", `/workbooks-v2/${b.id}/runs/${runId}`);
async function until(who: Account, b: Book, runId: string, wanted: (run: any) => boolean, seconds: number) {
  for (let i = 0; i < seconds * 4; i++) {
    const run = await runOf(who, b, runId);
    if (wanted(run)) return run;
    await sleep(250);
  }
  throw new Error(`the run did not get there in ${seconds} s: ${JSON.stringify(await runOf(who, b, runId)).slice(0, 300)}`);
}
const stopped = (run: any) => !["queued", "running"].includes(run.status);

// ── What the database says ──────────────────────────────────────────────────

const holdsOf = (runId: string) => db.select().from(creditHolds).where(eq(creditHolds.runId, runId)).orderBy(asc(creditHolds.chunk));
const charges = (workspaceId: string) => db.select().from(creditTransactions).where(and(eq(creditTransactions.workspaceId, workspaceId), eq(creditTransactions.kind, "consume")));
const balance = async (workspaceId: string) => (await db.select().from(creditBalances).where(eq(creditBalances.workspaceId, workspaceId)))[0]!.balance;
const openHolds = async (workspaceId: string) => (await createSharedWorkbookCreditHolds(db).openHolds()).filter((h) => h.workspaceId === workspaceId);
async function money(who: Account, runId: string, book: Book) {
  const holds = await holdsOf(runId);
  const entries = (await charges(who.workspaceId)).filter((e) => e.referenceId?.includes(`:run:${runId}:`));
  const found = (await db.select().from(workbookCells).where(and(eq(workbookCells.workbookId, book.id), eq(workbookCells.columnId, book.column), eq(workbookCells.state, "found")))).length;
  return {
    reserved: holds.reduce((a, h) => a + h.amount, 0),
    chargedOnHolds: holds.reduce((a, h) => a + h.charged, 0),
    ledger: -entries.reduce((a, e) => a + e.amount, 0),
    entries: entries.length,
    distinctCells: new Set(entries.map((e) => e.referenceId)).size,
    foundCells: found,
    stillHeld: holds.filter((h) => h.status === "held").length,
    holds: holds.length,
  };
}
const reconcile = async (workspaceId: string, now?: Date) => {
  const report = await reconcileCreditLedger(db, { workspaceId, now, openWorkbookHolds: await createSharedWorkbookCreditHolds(db).openHolds() });
  return { holds: report.workbookSummary.totals.holds, open: report.workbookSummary.open, problems: report.workbookFindings.map((f) => f.problem) };
};

// ── Scenarios ───────────────────────────────────────────────────────────────

const results: Array<{ scenario: string; passed: boolean; observed: Record<string, unknown>; failed: string[] }> = [];
async function scenario(name: string, work: (check: (what: string, ok: boolean) => void, observed: Record<string, unknown>) => Promise<void>) {
  const observed: Record<string, unknown> = {};
  const failed: string[] = [];
  try {
    await work((what, ok) => void (ok || failed.push(what)), observed);
  } catch (error) {
    failed.push(error instanceof Error ? error.message : String(error));
  }
  results.push({ scenario: name, passed: failed.length === 0, observed, failed });
  console.log(`${failed.length ? "FAIL" : "PASS"} ${name} ${JSON.stringify(observed)}${failed.length ? ` | ${failed.join("; ")}` : ""}`);
}

// A server or stand-in left from an earlier session would answer in this one's place.
for (const port of [3301, 3400]) {
  if (await fetch(`http://127.0.0.1:${port}/`).then(() => true).catch(() => false)) throw new Error(`port ${port} is already in use: stop what holds it first`);
}
const started = new Date();
await startServer();
let competing = "";
const alice = await account("P1");
const bob = await account("P2");

await scenario("preview maximum equals what is reserved; charges once; the rest released", async (check, seen) => {
  const b = await workbook(alice, 30);
  const before = await balance(alice.workspaceId);
  const { runId, max } = await start(alice, b);
  const run = await until(alice, b, runId, stopped, 90);
  const m = await money(alice, runId, b);
  Object.assign(seen, { previewMaximum: max, status: run.status, creditsUsed: run.creditsUsed, ...m, balanceBefore: before, balanceAfter: await balance(alice.workspaceId) });
  check("completed", run.status === "completed");
  check("reserved equals the preview maximum", m.reserved === max);
  check("holds, ledger and run agree", m.chargedOnHolds === m.ledger && m.ledger === run.creditsUsed);
  check("one entry a found cell", m.entries === m.distinctCells && m.entries === m.foundCells && m.foundCells > 0);
  check("nothing left held", m.stillHeld === 0);
  check("balance fell by exactly the charges", before - (await balance(alice.workspaceId)) === m.ledger);
});

await scenario("the same start sent twice makes one run and one set of reservations", async (check, seen) => {
  const b = await workbook(alice, 10);
  const shown = await preview(alice, b);
  const both = await Promise.all([1, 2].map(() => call(alice, "POST", `/workbooks-v2/${b.id}/runs`, { columnId: b.column, scope: "all", previewToken: shown.previewToken })));
  const runId = both.find((r) => r.status === 202)!.data.id as string;
  await until(alice, b, runId, stopped, 60);
  const made = await db.select().from(schema.workbookRuns).where(eq(schema.workbookRuns.workbookId, b.id));
  const forBook = await money(alice, runId, b);
  Object.assign(seen, { answers: both.map((r) => `${r.status}${r.code ? ` ${r.code}` : ""}`), runs: made.length, reserved: forBook.reserved, previewMaximum: shown.dataCredits.max, holds: forBook.holds });
  check("one accepted, one refused", both.map((r) => r.status).sort().join() === "202,409");
  check("one run", made.length === 1);
  check("reserved once", forBook.reserved === shown.dataCredits.max);
});

await scenario("two runs competing for one balance never spend more than it", async (check, seen) => {
  const poor = await account("P3");
  competing = poor.workspaceId;
  await db.update(creditBalances).set({ balance: 40 }).where(eq(creditBalances.workspaceId, poor.workspaceId));
  const books = [await workbook(poor, 30), await workbook(poor, 30)];
  const runs = await Promise.all(books.map((b) => start(poor, b)));
  const ends = await Promise.all(books.map((b, i) => until(poor, b, runs[i]!.runId, stopped, 90)));
  const spent = -(await charges(poor.workspaceId)).reduce((a, e) => a + e.amount, 0);
  const after = await balance(poor.workspaceId);
  Object.assign(seen, { balanceBefore: 40, asked: runs.map((r) => r.max), ends: ends.map((r) => r.status), spent, balanceAfter: after, stillHeld: (await openHolds(poor.workspaceId)).length, reconciliation: await reconcile(poor.workspaceId) });
  check("never overdrawn", after >= 0 && spent === 40 - after && spent > 0 && spent <= 40);
  check("one run went through and the other stopped for want of credits", ends.map((r) => r.status).sort().join() === "completed,paused");
  check("nothing left held", (await openHolds(poor.workspaceId)).length === 0);
  check("reconciles", (await reconcile(poor.workspaceId)).open === 0);
});

await scenario("cancel during execution releases the rest at once", async (check, seen) => {
  const b = await workbook(alice, 90);
  const { runId } = await start(alice, b);
  await until(alice, b, runId, (r) => r.creditsUsed >= 5, 60);
  const answer = await call(alice, "POST", `/workbooks-v2/${b.id}/runs/${runId}/cancel`, {});
  const heldAtOnce = (await openHolds(alice.workspaceId)).filter((h) => h.runId === runId).length;
  await sleep(4000);
  const run = await runOf(alice, b, runId);
  const m = await money(alice, runId, b);
  Object.assign(seen, { cancel: answer.status, heldRightAfter: heldAtOnce, status: run.status, creditsUsed: run.creditsUsed, ...m });
  check("cancelled", run.status === "cancelled");
  check("nothing held right after the cancel", heldAtOnce === 0 && m.stillHeld === 0);
  check("charged only what was delivered, once", m.ledger === run.creditsUsed && m.entries === m.foundCells);
});

await scenario("a provider failure is free, and free again when retried", async (check, seen) => {
  const b = await workbook(alice, 10);
  const first = await start(alice, b);
  const run1 = await until(alice, b, first.runId, stopped, 60);
  const second = await start(alice, b, "failed");
  const run2 = await until(alice, b, second.runId, stopped, 60);
  const m = await money(alice, second.runId, b);
  Object.assign(seen, { firstRun: run1.counts, retried: run2.counts, retryCharged: run2.creditsUsed, retryReserved: m.reserved, stillHeld: m.stillHeld });
  check("something failed", run1.counts.error > 0);
  check("the retry charged nothing and holds nothing", run2.creditsUsed === 0 && m.ledger === 0 && m.stillHeld === 0);
});

await scenario("another workspace can neither see nor stop a run, nor touch its credits", async (check, seen) => {
  const b = await workbook(alice, 60);
  const { runId } = await start(alice, b);
  const mine = await balance(bob.workspaceId);
  const answers = [(await call(bob, "GET", `/workbooks-v2/${b.id}/runs/${runId}`)).status, (await call(bob, "POST", `/workbooks-v2/${b.id}/runs/${runId}/cancel`, {})).status, (await call(bob, "POST", `/workbooks-v2/${b.id}/runs/${runId}/pause`, {})).status];
  const run = await until(alice, b, runId, stopped, 90);
  Object.assign(seen, { answers, ownerRun: run.status, otherBalance: [mine, await balance(bob.workspaceId)] });
  check("not found every time", answers.every((s) => s === 404));
  check("the owner's run was untouched", run.status === "completed");
  check("the other balance is unchanged", mine === (await balance(bob.workspaceId)));
});

await scenario("the API and workers killed outright mid-run: the reservation survives; the run finishes after its lease, charging once", async (check, seen) => {
  const b = await workbook(alice, 150);
  const { runId, max } = await start(alice, b);
  await until(alice, b, runId, (r) => r.creditsUsed >= 8, 60);
  await killServer();
  const dead = await money(alice, runId, b);
  const during = await reconcile(alice.workspaceId);
  const later = await reconcile(alice.workspaceId, new Date(Date.now() + 2 * 3_600_000));
  const killedAt = Date.now();
  await startServer();
  await signIn(alice);
  await signIn(bob);
  const run = await until(alice, b, runId, (r) => r.status === "completed", 480);
  const m = await money(alice, runId, b);
  const after = await reconcile(alice.workspaceId);
  Object.assign(seen, { atKill: dead, reconciliationAtKill: during.problems, ifNobodyCameBack: later.problems, secondsToFinishAfterKill: Math.round((Date.now() - killedAt) / 1000), previewMaximum: max, status: run.status, creditsUsed: run.creditsUsed, ...m, reconciliationAfter: after });
  check("a hold outlived the process", dead.stillHeld === 1);
  check("left alone it would have been reported", later.problems.includes("stalled_run") && later.problems.includes("hold_expired"));
  check("every found cell charged exactly once", m.entries === m.distinctCells && m.entries === m.foundCells && m.ledger === run.creditsUsed);
  check("never past the previewed maximum", m.ledger <= max);
  check("nothing left held", m.stillHeld === 0);
  check("reconciles", after.open === 0 && after.holds === "checked");
});

await scenario("killed mid-run and then cancelled: the dead worker's credits are free at once", async (check, seen) => {
  const b = await workbook(alice, 90);
  const { runId } = await start(alice, b);
  await until(alice, b, runId, (r) => r.creditsUsed >= 5, 60);
  await killServer();
  const dead = await money(alice, runId, b);
  await startServer();
  await signIn(alice);
  const answer = await call(alice, "POST", `/workbooks-v2/${b.id}/runs/${runId}/cancel`, {});
  const m = await money(alice, runId, b);
  const after = await reconcile(alice.workspaceId);
  Object.assign(seen, { heldAtKill: dead.stillHeld, cancel: answer.status, ...m, reconciliation: after });
  check("held when killed", dead.stillHeld === 1);
  check("free after the cancel", m.stillHeld === 0 && m.ledger === m.chargedOnHolds);
  check("reconciles", after.open === 0);
});

const whole = await reconcileCreditLedger(db, { openWorkbookHolds: await createSharedWorkbookCreditHolds(db).openHolds() });
await killServer();
const report = {
  measuredAt: started.toISOString(),
  environment: "local, non-production: built API with its queue workers as a separate process, PostgreSQL, Redis; stand-in data providers; invented people",
  passed: results.filter((r) => r.passed).length,
  failed: results.filter((r) => !r.passed).length,
  results,
  notes: [
    "reserved: the sum over all of a run's holds, released ones included, so after a takeover the same credits appear twice; at no moment do charged plus held pass the previewed maximum",
    "walletMismatches: the competing-runs account's balance is set directly to 40 by this script, past the ledger, and is the only one expected",
  ],
  reconciliationOfTheWholeDatabase: { ...whole.workbookSummary, walletMismatches: whole.mismatches.length, walletMismatchWorkspaces: whole.mismatches.map((m) => (m.workspace_id === competing ? "the competing-runs account (set by this script)" : "UNEXPECTED")), publicApiMismatches: whole.apiMismatches.length },
};
if (process.argv[2]) writeFileSync(process.argv[2], `${JSON.stringify(report, null, 2)}\n`);
console.log(`${report.passed} passed, ${report.failed} failed; whole database: ${JSON.stringify(report.reconciliationOfTheWholeDatabase)}`);
await sql.end();
process.exit(report.failed ? 1 : 0);
