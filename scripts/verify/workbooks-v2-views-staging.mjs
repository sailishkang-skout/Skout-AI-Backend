#!/usr/bin/env node
/**
 * WB2-070 to WB2-072 against a deployed test environment: saved views, the deleted list, paste row ids and undo,
 * tenant isolation and permissions. Procedure: docs/ops/workbooks-v2-views-staging-verification.md.
 *
 *   I_AM_NOT_USING_PRODUCTION=yes API_URL=https://<staging api> TOKEN_A=... TOKEN_B=... [TOKEN_VIEWER=...] \
 *     node scripts/verify/workbooks-v2-views-staging.mjs
 *
 * TOKEN_A: an editor in test workspace A. TOKEN_B: an editor in a different test workspace B. TOKEN_VIEWER: someone
 * in workspace A with enrichment:read only. It creates its own workbooks, touches no other, and deletes them at the
 * end (deleted workbooks stay restorable for 30 days). Tokens are never printed.
 */
const { API_URL, TOKEN_A, TOKEN_B, TOKEN_VIEWER, I_AM_NOT_USING_PRODUCTION } = process.env;
if (I_AM_NOT_USING_PRODUCTION !== "yes" || !API_URL || !TOKEN_A || !TOKEN_B) {
  console.error("Set I_AM_NOT_USING_PRODUCTION=yes, API_URL, TOKEN_A and TOKEN_B. See docs/ops/workbooks-v2-views-staging-verification.md.");
  process.exit(2);
}
const root = `${API_URL.replace(/\/$/, "")}/api/v1/workbooks-v2`;
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
};
async function call(token, method, path, body) {
  const response = await fetch(root + path, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await response.json().catch(() => ({}));
  return { status: response.status, code: json.code, body: json };
}
async function must(token, method, path, body) {
  const r = await call(token, method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path.replace(/[0-9a-f-]{36}/g, ":id")} answered ${r.status} ${r.code ?? ""}`);
  return r.body;
}

const made = [];
const stamp = `verify-${Date.now()}`;
try {
  const book = (await must(TOKEN_A, "POST", "", { name: stamp })).data;
  made.push(book.id);
  const name = (await must(TOKEN_A, "POST", `/${book.id}/columns`, { name: "Name", type: "input" })).data.id;

  // Paste ids and undo
  const first = (await must(TOKEN_A, "POST", `/${book.id}/paste`, { columnIds: [name], values: [["keep"]] })).data;
  const pasted = (await must(TOKEN_A, "POST", `/${book.id}/paste`, { columnIds: [name], values: [["one"], [""], ["two"]] })).data;
  check("paste names the rows it made", pasted.added === 2 && pasted.addedRowIds?.length === 2);
  const read = (await must(TOKEN_A, "POST", `/${book.id}/rows/query`, { rowIds: pasted.addedRowIds, limit: 2 })).data;
  check("the ids are the pasted rows, in order", read.map((r) => r.cells[name]?.value).join() === "one,two");
  await must(TOKEN_A, "POST", `/${book.id}/rows/delete`, { rowIds: pasted.addedRowIds });
  const left = (await must(TOKEN_A, "GET", `/${book.id}/rows`)).data.map((r) => r.id);
  check("undo by those ids leaves the other rows", left.join() === first.addedRowIds.join());

  // Saved views
  const settings = { name: "Verify", filters: [{ type: "value", columnId: name, op: "equals", value: "keep" }], sorts: [{ columnId: name, direction: "asc" }], hiddenColumns: [] };
  const view = (await must(TOKEN_A, "POST", `/${book.id}/views`, settings)).data;
  check("a view is saved and listed", (await must(TOKEN_A, "GET", `/${book.id}/views`)).data.some((v) => v.id === view.id));
  const filtered = await must(TOKEN_A, "POST", `/${book.id}/rows/query`, { filters: view.filters, sort: view.sorts });
  check("its filters and sorts work in the rows query", filtered.window.matched === 1);
  check("a name in another case is refused", (await call(TOKEN_A, "POST", `/${book.id}/views`, { name: "VERIFY" })).code === "VIEW_NAME_TAKEN");
  check("a column from elsewhere is refused", (await call(TOKEN_A, "POST", `/${book.id}/views`, { name: "x", hiddenColumns: ["00000000-0000-4000-8000-000000000000"] })).code === "UNKNOWN_COLUMN");
  check("a view is renamed", (await must(TOKEN_A, "PATCH", `/${book.id}/views/${view.id}`, { name: "Verify 2" })).data.name === "Verify 2");

  // Another workspace
  for (const [method, path, body] of [
    ["GET", `/${book.id}/views`], ["POST", `/${book.id}/views`, { name: "intruder" }], ["PATCH", `/${book.id}/views/${view.id}`, { name: "intruder" }],
    ["DELETE", `/${book.id}/views/${view.id}`], ["POST", `/${book.id}/paste`, { columnIds: [name], values: [["intruder"]] }],
    ["POST", `/${book.id}/rows/delete`, { rowIds: first.addedRowIds }], ["POST", `/${book.id}/restore`, {}],
  ]) {
    const r = await call(TOKEN_B, method, path, body);
    check(`workspace B gets 404 for ${method} ${path.replace(/[0-9a-f-]{36}/g, ":id")}`, r.status === 404, `answered ${r.status}`);
  }

  // View-only
  if (TOKEN_VIEWER) {
    check("a viewer reads views", (await call(TOKEN_VIEWER, "GET", `/${book.id}/views`)).status === 200);
    for (const [method, path, body] of [["POST", `/${book.id}/views`, { name: "v" }], ["PATCH", `/${book.id}/views/${view.id}`, { name: "v" }], ["DELETE", `/${book.id}/views/${view.id}`], ["GET", "/deleted"], ["POST", `/${book.id}/paste`, { columnIds: [name], values: [["v"]] }]]) {
      const r = await call(TOKEN_VIEWER, method, path, body);
      check(`a viewer gets 403 for ${method} ${path.replace(/[0-9a-f-]{36}/g, ":id")}`, r.status === 403, `answered ${r.status}`);
    }
  } else console.log("SKIP  permission checks: TOKEN_VIEWER not set");

  check("a view is deleted", (await call(TOKEN_A, "DELETE", `/${book.id}/views/${view.id}`)).status === 200);

  // Deleted list
  await must(TOKEN_A, "DELETE", `/${book.id}`);
  const listed = (await must(TOKEN_A, "GET", "/deleted?pageSize=100")).data.find((w) => w.id === book.id);
  check("a deleted workbook is listed with a 30-day window", Boolean(listed) && Date.parse(listed.restorableUntil) - Date.parse(listed.deletedAt) === 30 * 86_400_000);
  check("workspace B's deleted list does not have it", !(await must(TOKEN_B, "GET", "/deleted?pageSize=100")).data.some((w) => w.id === book.id));
  await must(TOKEN_A, "POST", `/${book.id}/restore`, {});
  check("it is restored and leaves the list", !(await must(TOKEN_A, "GET", "/deleted?pageSize=100")).data.some((w) => w.id === book.id));
  console.log(`\nFor the 30-day boundary, see step 4 of the procedure (workbook ${book.id}).`);
} catch (error) {
  check("the checks ran to the end", false, error.message);
} finally {
  for (const id of made) await call(TOKEN_A, "DELETE", `/${id}`).catch(() => {});
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
