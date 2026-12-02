#!/usr/bin/env node
/**
 * WB2-090 and WB2-091 against a deployed test environment: small and large exports through the real queue, storage and
 * notifications, isolation, cancellation, CSV injection and erasure. Procedure, including the steps a person must check
 * (the email, the bucket, the spreadsheets): docs/ops/workbooks-v2-exports-staging-verification.md.
 *
 *   I_AM_NOT_USING_PRODUCTION=yes API_URL=https://<staging api> TOKEN_A=... TOKEN_B=... [TOKEN_COLLEAGUE=...] \
 *     [OUT_DIR=.] [LARGE_ROWS=10001] node scripts/verify/workbooks-v2-exports-staging.mjs
 *
 * TOKEN_A: an owner or admin in test workspace A (erasure needs it). TOKEN_B: an editor in a different test workspace.
 * TOKEN_COLLEAGUE: another editor in workspace A. Every person in the data is invented. It creates its own workbooks,
 * deletes them at the end, and records one erasure request for an invented address, which also adds that address to the
 * workspace's suppression list. Tokens are never printed.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";

const { API_URL, TOKEN_A, TOKEN_B, TOKEN_COLLEAGUE, I_AM_NOT_USING_PRODUCTION } = process.env;
if (I_AM_NOT_USING_PRODUCTION !== "yes" || !API_URL || !TOKEN_A || !TOKEN_B) {
  console.error("Set I_AM_NOT_USING_PRODUCTION=yes, API_URL, TOKEN_A and TOKEN_B. See docs/ops/workbooks-v2-exports-staging-verification.md.");
  process.exit(2);
}
const LARGE = Number(process.env.LARGE_ROWS ?? 10_001);
const out = process.env.OUT_DIR ?? ".";
const api = `${API_URL.replace(/\/$/, "")}/api/v1`;
const root = `${api}/workbooks-v2`;
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function call(token, method, url, body) {
  for (;;) {
    const response = await fetch(url.startsWith("http") ? url : root + url, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (response.status === 429) {
      await wait((Number(response.headers.get("retry-after")) || 10) * 1000);
      continue;
    }
    const text = await response.text();
    let json = {};
    try {
      json = JSON.parse(text);
    } catch {
      // A file.
    }
    return { status: response.status, code: json.code, body: json, text, headers: response.headers };
  }
}
async function must(token, method, url, body) {
  const r = await call(token, method, url, body);
  if (r.status >= 300) throw new Error(`${method} ${url.replace(/[0-9a-f-]{36}/g, ":id")} answered ${r.status} ${r.code ?? ""}`);
  return r.body;
}
const read = async (book, id) => (await must(TOKEN_A, "GET", `/${book}/exports/${id}`)).data;
async function until(book, id, done, seconds = 300) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(250)) {
    const e = await read(book, id);
    if (done(e)) return e;
  }
  throw new Error("the export did not get there in time; is the export worker running?");
}
const file = (book, id, token = TOKEN_A) => call(token, "GET", `/${book}/exports/${id}/download`);
const lines = (text) => text.replace(/\r\n$/, "").split("\r\n");

const made = [];
const stamp = `verify-${Date.now()}`;
const erased = `erase.${Date.now()}@example.com`;
async function workbook(name, columns) {
  const id = (await must(TOKEN_A, "POST", "", { name })).data.id;
  made.push(id);
  const col = [];
  for (const [label, dataType] of columns) col.push((await must(TOKEN_A, "POST", `/${id}/columns`, { name: label, type: "input", config: { dataType } })).data.id);
  return { id, col };
}
const add = (book, rows) => must(TOKEN_A, "POST", `/${book.id}/rows/bulk`, { rows: rows.map((values) => ({ cells: Object.fromEntries(values.map((v, i) => [book.col[i], v])) })) });

try {
  // CSV injection: invented values a spreadsheet would run, and ones it must leave alone.
  const risky = ["=1+1", "+14155550100", "-42", "@SUM(1,1)", " =1+1", "​=1+1", "͏=1+1", "⠀=1+1", "＝1+1", "＋1+1", "－1+1", "＠SUM(1,1)", "\n=1+1", '=HYPERLINK("https://example.com","x")', '=1+1",=2+2'];
  const plain = ["Ada Lovelace", "ada@example.com", "a=b", "x - y", 'say "hi", twice', "été 東京 😀", "'=quoted already", "007"];
  const probe = await workbook(`${stamp}-injection`, [["=Heading+1", "text"], ["Plain", "text"]]);
  await add(probe, risky.map((value, i) => [value, plain[i % plain.length]]));
  const small = (await must(TOKEN_A, "POST", `/${probe.id}/exports`, { scope: "all", columnIds: probe.col })).data;
  check("a small export is ready at once, for download", small.status === "ready" && small.delivery === "download", `${small.status}, ${small.delivery}`);
  const csv = await file(probe.id, small.id);
  await writeFile(path.join(out, "workbooks-v2-injection-probe.csv"), csv.text);
  const rows = (await must(TOKEN_A, "GET", `/${probe.id}/rows`)).data;
  const stored = rows.map((r) => r.cells[probe.col[0]]?.value ?? "");
  const unguarded = stored.filter((value) => value && !csv.text.includes(`"'${value.replace(/"/g, '""')}"`));
  check("every formula-like value and heading is prefixed with '", csv.status === 200 && !unguarded.length && csv.text.startsWith(`"'=Heading+1"`), `${unguarded.length} not prefixed of ${stored.length}`);
  check("ordinary values are written unchanged", plain.every((v) => !/^[=+\-@]/.test(v) && csv.text.includes(`"${v.replace(/"/g, '""')}"`)));
  const chosen = (await must(TOKEN_A, "POST", `/${probe.id}/exports`, { scope: "selected", rowIds: [rows[1].id], columnIds: [probe.col[1], probe.col[0]] })).data;
  const two = lines((await file(probe.id, chosen.id)).text);
  check("selected rows, in the chosen column order", two.length === 2 && two[0] === `"Plain","'=Heading+1"`, `${two.length} lines`);
  const filtered = (await must(TOKEN_A, "POST", `/${probe.id}/exports`, { scope: "filtered", filters: [{ type: "value", columnId: probe.col[1], op: "equals", value: "a=b" }], columnIds: [probe.col[1]] })).data;
  check("filtered rows only", lines((await file(probe.id, filtered.id)).text).slice(1).every((l) => l === `"a=b"`) && filtered.rows > 0);

  // A large export through the real queue and storage.
  const big = await workbook(`${stamp}-large`, [["Name", "text"]]);
  const names = Array.from({ length: LARGE }, (_, i) => [i === 0 ? "Grace Gone" : `p${i + 1}`]);
  for (let i = 0; i < names.length; i += 500) await add(big, names.slice(i, i + 500));
  const mail = await workbook(`${stamp}-person`, [["Name", "text"], ["Email", "email"]]);
  await add(mail, [["Grace Gone", erased]]);
  const request = { scope: "all", columnIds: big.col };
  const [first, again] = await Promise.all([must(TOKEN_A, "POST", `/${big.id}/exports`, request), must(TOKEN_A, "POST", `/${big.id}/exports`, request)]);
  check("asking twice at once makes one large export", first.data.id === again.data.id && first.data.delivery === "email");
  const started = Date.now();
  const ready = await until(big.id, first.data.id, (e) => ["ready", "failed"].includes(e.status) && (e.status === "failed" || e.emailed !== null));
  check("the large export is made by the worker", ready.status === "ready" && ready.rows === LARGE, `${ready.status}, ${ready.rows} rows, ${((Date.now() - started) / 1000).toFixed(1)} s`);
  check("the mail server accepted the email (check the inbox as well)", ready.emailed === true);
  const download = await file(big.id, first.data.id);
  const body = lines(download.text);
  check("its requester downloads every row, in order", download.status === 200 && body.length === LARGE + 1 && body.at(-1) === `"p${LARGE}"`, `${body.length} lines`);
  check("the download is not cached", /no-store/.test(download.headers.get("cache-control") ?? ""));
  check("without signing in: 401", (await call(null, "GET", `/${big.id}/exports/${first.data.id}/download`)).status === 401);
  check("another workspace: 404", (await file(big.id, first.data.id, TOKEN_B)).status === 404);
  if (TOKEN_COLLEAGUE) check("a colleague in the same workspace: 404", (await file(big.id, first.data.id, TOKEN_COLLEAGUE)).status === 404);
  else console.log("SKIP  a colleague in the same workspace: TOKEN_COLLEAGUE not set");
  const told = async (id) => (await must(TOKEN_A, "GET", `${api}/notifications?limit=100`)).data.filter((n) => String(n.entityId).endsWith(id));
  const notes = await told(first.data.id);
  check("one in-app notification, naming the export", notes.length === 1 && notes[0].entityId === `${big.id}:${first.data.id}`, `${notes.length}`);

  // Cancellation
  const doomed = (await must(TOKEN_A, "POST", `/${big.id}/exports`, { ...request, sort: [{ columnId: big.col[0], direction: "desc" }] })).data;
  const cancel = await call(TOKEN_A, "POST", `/${big.id}/exports/${doomed.id}/cancel`);
  await wait(5_000);
  const after = await read(big.id, doomed.id);
  if (cancel.status === 409) console.log("SKIP  cancellation: the export finished first; use a larger LARGE_ROWS");
  else check("a cancelled export stays cancelled, has no file and tells nobody", after.status === "cancelled" && (await file(big.id, doomed.id)).status === 409 && !(await told(doomed.id)).length, after.status);

  // Erasure: the large file names the person only by name, which does not identify anyone; the row is linked by e-mail
  // in another workbook. A file of a workbook that holds the person goes even without such a column.
  const bigWith = await workbook(`${stamp}-erase`, [["Name", "text"], ["Email", "email"]]);
  const people = Array.from({ length: LARGE }, (_, i) => (i === 0 ? ["Grace Gone", erased] : [`q${i + 1}`, `q${i + 1}@example.com`]));
  for (let i = 0; i < people.length; i += 500) await add(bigWith, people.slice(i, i + 500));
  const names2 = (await must(TOKEN_A, "POST", `/${bigWith.id}/exports`, { scope: "all", columnIds: [bigWith.col[0]] })).data;
  await until(bigWith.id, names2.id, (e) => e.status === "ready" && e.emailed !== null);
  check("before erasure the file holds the person", (await file(bigWith.id, names2.id)).text.includes("Grace Gone"));
  const dsar = (await must(TOKEN_A, "POST", `${api}/dsar`, { requestType: "erasure", subjectEmail: erased })).data;
  const done = await must(TOKEN_A, "PATCH", `${api}/dsar/${dsar.id}`, { status: "completed" });
  check("the erasure completes and reports the files removed", done.data.status === "completed" && done.erasure.exportsRemoved >= 1, `exportsRemoved ${done.erasure?.exportsRemoved}`);
  const gone = await file(bigWith.id, names2.id);
  check("the erased person's export can no longer be downloaded", gone.status !== 200 && (await read(bigWith.id, names2.id)).status === "failed", `${gone.status} ${gone.code}`);
  check("an export of a workbook without the person is kept", (await file(big.id, first.data.id)).status === 200);
  console.log(`\nCheck in the bucket that no version remains of: workbook-exports/<workspace>/${names2.id}.csv and ${doomed.id}.csv`);
  console.log(`Still downloadable, for the expiry step: workbook ${big.id}, export ${first.data.id}`);
} catch (error) {
  check("the script ran to the end", false, error.message);
} finally {
  if (!process.env.KEEP_WORKBOOKS) for (const id of made) await call(TOKEN_A, "DELETE", `/${id}`).catch(() => {});
}
console.log(`\n${results.filter(Boolean).length} passed, ${results.filter((r) => !r).length} failed`);
process.exit(results.every(Boolean) ? 0 : 1);
