import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { createDb, schema } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { WORKBOOK_PROVIDERS_BY_OPERATION, OWN_KEY_DATA_PROVIDERS } from "@skout/shared";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";
import { isPublicRoute } from "../plugins/auth.js";
import { useLegacyConversionQueue } from "../workers/legacy-workbook-conversion.queue.js";
import { useWorkbookExportQueue } from "../workers/workbook-export.queue.js";
import { useWorkbookV2RunQueue } from "../workers/workbook-run.queue.js";
import { liveTiming } from "./workbook-v2-live.routes.js";

/**
 * The automated security scan of every workbook route (WB2-112; Workbooks PRD §8). Routes are discovered from the
 * running app, so a new one is scanned without being listed here. For each, it checks that it needs a sign-in, needs a
 * permission, answers nothing about another workspace, never returns server-only fields or managed provider names, and
 * fails cleanly on hostile input.
 *
 * `pnpm --filter @skout/api security:workbooks` runs this with the other workbook security suites.
 */
const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);
const PREFIX = "/api/v1";

/** Provider names Skout manages. A customer's own connected providers may be named to them; none is connected here. */
const MANAGED = [...new Set(Object.values(WORKBOOK_PROVIDERS_BY_OPERATION).flat())];
const SERVER_ONLY = ["internalProvenance", "internal_provenance", "providerPlan", "provider_plan", "tokenHash", "token_hash", "encryptedApiKey", "encrypted_api_key", "sourceProvider", "leaseOwner"];

interface Route {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
}

describe.skipIf(!hasDatabase)("Workbook routes security scan", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = randomUUID().slice(0, 8);
  /** Planted where only the server may read. */
  const SECRET = `server-only-${suffix}`;
  const routes: Route[] = [];
  let app: FastifyInstance;
  let strict: FastifyInstance;
  let dir: string;
  let requests = 0;
  let n = 0;
  const previousDir = process.env.WORKBOOK_IMPORTS_LOCAL_DIR;

  type Person = { email: string; userId: string; workspaceId: string };
  type Ids = Record<string, string>;

  const send = (who: Person | null, method: Route["method"], url: string, options: Partial<InjectOptions> = {}, on = app) =>
    on.inject({
      method,
      url,
      remoteAddress: `10.${(requests += 1) >> 8}.${requests % 256}.3`,
      ...options,
      headers: { ...(who ? { "x-stub-user-email": who.email } : {}), ...(options.headers ?? {}) },
    });

  async function person(v2 = true): Promise<Person> {
    const email = `wb2-scan-${suffix}-${++n}@test.com`;
    await app.inject({ method: "GET", url: `${PREFIX}/me`, headers: { "x-stub-user-email": email } });
    const [u] = await db.select().from(schema.users).where(eq(schema.users.email, email));
    const [m] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, u!.id));
    await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, m!.workspaceId));
    await db.insert(schema.entitlements).values({ workspaceId: m!.workspaceId, key: "feature.workbooks_v2", value: v2, source: "test" });
    invalidateWorkspaceAccess(m!.workspaceId);
    return { email, userId: u!.id, workspaceId: m!.workspaceId };
  }

  /** A workspace with one of everything a workbook route names, and secrets planted in every server-only place. */
  async function seed(who: Person): Promise<{ ids: Ids; marker: string }> {
    const marker = `marker-${randomUUID()}`;
    const call = async (method: Route["method"], url: string, payload?: object) => {
      const res = await send(who, method, `${PREFIX}${url}`, payload ? { payload } : {});
      expect(res.statusCode, `${method} ${url} ${res.body}`).toBeLessThan(300);
      return res.json();
    };
    const id = (await call("POST", "/workbooks-v2", { name: `${marker} book` })).data.id as string;
    const columnId = (await call("POST", `/workbooks-v2/${id}/columns`, { name: `${marker} column`, type: "input", config: { dataType: "text" } })).data.id as string;
    const rowId = String((await call("POST", `/workbooks-v2/${id}/rows`, { cells: { [columnId]: marker } })).data.id);
    const viewId = (await call("POST", `/workbooks-v2/${id}/views`, { name: `${marker} view` })).data.id as string;
    const webhook = (await call("POST", `/workbooks-v2/${id}/webhook`)).data;
    const exportId = (await call("POST", `/workbooks-v2/${id}/exports`, { scope: "all", columnIds: [columnId] })).data.id as string;
    await sql`update workbook_cells set internal_provenance = ${JSON.stringify({ provider: MANAGED[0], note: SECRET })}::text::jsonb, found_via = 'skout' where workbook_id = ${id}`;
    const [run] = await db
      .insert(schema.workbookRuns)
      .values({ workbookId: id, columnId, scope: "all", status: "completed", settings: { kind: "enrichment", operation: "find_email", mapping: {}, note: SECRET }, providerPlan: { steps: [{ provider: MANAGED[0]! }], note: SECRET }, leaseOwner: SECRET, startedBy: who.userId, finishedAt: new Date() })
      .returning();
    await db.insert(schema.workbookRunRows).values({ runId: run!.id, rowId: Number(rowId), seq: 0, plannedAs: "run", status: "done", result: { provider: MANAGED[0]!, note: SECRET } });
    await db.update(schema.workbookWebhooks).set({ tokenHash: `${SECRET}-${randomUUID()}` }).where(eq(schema.workbookWebhooks.workbookId, id));
    const [imported] = await db
      .insert(schema.workbookImports)
      .values({ workbookId: id, sourceType: "csv", status: "completed", fileName: `${marker}.csv`, createdBy: who.userId, plan: { note: SECRET } })
      .returning();
    const [legacy] = await db.insert(schema.enrichmentWorkbooks).values({ workspaceId: who.workspaceId, name: `${marker} old`, fields: ["email"] }).returning();
    const [legacyRun] = await db.insert(schema.enrichmentWorkbookRuns).values({ workbookId: legacy!.id, workspaceId: who.workspaceId, listId: legacy!.id, mode: "sample", targetProspectIds: [marker], status: "completed" }).returning();
    const [legacyColumn] = await db.insert(schema.workbookColumnDefinitions).values({ workspaceId: who.workspaceId, workbookId: legacy!.id, key: "k", label: `${marker} extra`, columnType: "derived", config: { template: "{{email}}" } }).returning();
    await db.insert(schema.workbookColumnValues).values({ workspaceId: who.workspaceId, workbookRunId: legacyRun!.id, columnDefinitionId: legacyColumn!.id, prospectId: marker, status: "failed", error: `${MANAGED[0]} said ${SECRET}` });
    await db.insert(schema.workspaceIntegrations).values({ workspaceId: who.workspaceId, provider: "kaspr", encryptedApiKey: SECRET, keyHint: "••••", status: "unverified" }).onConflictDoNothing();
    return {
      marker,
      ids: { id, columnId, rowId, viewId, runId: run!.id, importId: imported!.id, exportId, webhookId: webhook.webhook?.id ?? webhook.id, legacyId: legacy!.id, sourceId: randomUUID(), userId: who.userId, legacyRunId: legacyRun!.id, legacyColumnId: legacyColumn!.id },
    };
  }

  const isLegacy = (url: string) => url.startsWith(`${PREFIX}/workbooks/`) || url === `${PREFIX}/workbooks`;
  const isInbound = (url: string) => url.startsWith(`${PREFIX}/webhooks/workbooks/`);

  /** The route's address with real ids in it. */
  function address(url: string, ids: Ids): string {
    const legacy = isLegacy(url);
    return url
      .replace(":id", legacy ? ids.legacyId! : ids.id!)
      .replace(":runId", legacy ? ids.legacyRunId! : ids.runId!)
      .replace(":columnId", legacy ? ids.legacyColumnId! : ids.columnId!)
      .replace(":provider", "hubspot")
      .replace(":object", "contact")
      .replace(/:(\w+)/g, (_all, name: string) => ids[name] ?? randomUUID());
  }

  /** A body that gets past validation often enough for the checks behind it to be reached. */
  function body(url: string, ids: Ids): object {
    if (url.endsWith("/rows/query")) return {};
    if (url.endsWith("/exports")) return { scope: "all", columnIds: [ids.columnId] };
    if (url.endsWith("/rows/delete")) return { rowIds: [Number(ids.rowId)] };
    if (url.endsWith("/columns") && isLegacy(url)) return { key: "x", label: "X", columnType: "derived", template: "{{email}}" };
    if (url.endsWith("/runs") && isLegacy(url)) return { listId: ids.legacyId, mode: "sample" };
    if (url.endsWith("/workbooks")) return { name: "x", fields: ["email"] };
    return { name: "x", columnId: ids.columnId };
  }

  async function snapshot(workspaceId: string) {
    const [state] = await sql`
      with books as (select id from workbooks where workspace_id = ${workspaceId})
      select md5(concat_ws('|',
        (select string_agg(x::text, ',' order by x.id) from workbooks x where x.workspace_id = ${workspaceId}),
        (select string_agg(x::text, ',' order by x.row_id, x.column_id) from workbook_cells x where x.workbook_id in (select id from books)),
        (select string_agg(x::text, ',' order by x.id) from workbook_rows x where x.workbook_id in (select id from books)),
        (select string_agg(x::text, ',' order by x.id) from workbook_runs x where x.workbook_id in (select id from books)),
        (select string_agg(x::text, ',' order by x.id) from enrichment_workbooks x where x.workspace_id = ${workspaceId}),
        (select string_agg(x::text, ',' order by x.id) from enrichment_workbook_runs x where x.workspace_id = ${workspaceId}),
        (select string_agg(x::text, ',' order by x.id) from credit_transactions x where x.workspace_id = ${workspaceId})
      )) as state`;
    return state!.state as string;
  }

  /** No stack, no SQL, no file paths. */
  function expectClean(res: LightMyRequestResponse, label: string) {
    expect(res.statusCode, `${label}: ${res.body.slice(0, 300)}`).toBeLessThan(500);
    if (res.statusCode >= 400) expect(res.body, label).not.toMatch(/\bat .+:\d+:\d+|node_modules|PostgresError|syntax error at|insert into |select .+ from /i);
  }

  beforeAll(async () => {
    liveTiming.streamMs = 0;
    liveTiming.checkMs = 1;
    dir = await mkdtemp(path.join(os.tmpdir(), "wb2-scan-"));
    process.env.WORKBOOK_IMPORTS_LOCAL_DIR = dir;
    useWorkbookV2RunQueue({ ready: async () => true, enqueue: async () => {} });
    useWorkbookExportQueue({ ready: async () => true, enqueue: async () => {} });
    useLegacyConversionQueue({ ready: async () => true, enqueue: async () => {} });
    const collect = (message: unknown) =>
      (message as { fastify: FastifyInstance }).fastify.addHook("onRoute", (route) => {
        if (!/\/workbooks(-v2)?(\/|$)/.test(route.url)) return;
        for (const method of [route.method].flat()) {
          if (method !== "HEAD" && method !== "OPTIONS" && !routes.some((r) => r.method === method && r.url === route.url)) routes.push({ method: method as Route["method"], url: route.url });
        }
      });
    subscribe("fastify.initialization", collect);
    const config = { ...base, CLERK_SECRET_KEY: undefined, LOG_LEVEL: "fatal" as const, OPENSEARCH_URL: undefined, EXPORTS_BUCKET: undefined, EARLY_ACCESS_GATE_ENABLED: "true" as const, RATE_LIMIT_MAX: 100_000 };
    try {
      app = await buildApp(config);
      await app.ready();
    } finally {
      unsubscribe("fastify.initialization", collect);
    }
    // Real sign-in is required here, so a request without one is refused.
    strict = await buildApp({ ...config, CLERK_SECRET_KEY: "sk_test_unused", CLERK_JWT_ISSUER: "https://clerk.example.test" });
    await strict.ready();
  }, 120_000);

  afterAll(async () => {
    useWorkbookV2RunQueue(null);
    useWorkbookExportQueue(null);
    useLegacyConversionQueue(null);
    await app?.close();
    await strict?.close();
    await sql.end();
    if (previousDir === undefined) delete process.env.WORKBOOK_IMPORTS_LOCAL_DIR;
    else process.env.WORKBOOK_IMPORTS_LOCAL_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
    await writeReport();
  });

  const report: Record<string, number> = {};
  async function writeReport() {
    if (process.env.SECURITY_SCAN_REPORT) await writeFile(process.env.SECURITY_SCAN_REPORT, JSON.stringify({ routes: routes.map((r) => `${r.method} ${r.url}`).sort(), requests: report }, null, 2));
  }
  const counted = (check: string) => (report[check] = (report[check] ?? 0) + 1);

  it("finds every family of workbook route", () => {
    expect(routes.length).toBeGreaterThan(80);
    for (const family of [`${PREFIX}/workbooks`, `${PREFIX}/workbooks-v2`, `${PREFIX}/webhooks/workbooks`]) expect(routes.some((r) => r.url.startsWith(family)), family).toBe(true);
    // The one route a person doesn't sign in to is the inbound webhook, which takes a token.
    expect(routes.filter((r) => isPublicRoute(r.url, r.method)).map((r) => `${r.method} ${r.url}`)).toEqual([`POST ${PREFIX}/webhooks/workbooks/:webhookId`]);
  });

  it("answers nothing without a sign-in, or without the webhook's token", async () => {
    const owner = await person();
    const { ids, marker } = await seed(owner);
    for (const route of routes) {
      const res = await send(null, route.method, address(route.url, ids), {}, strict);
      counted("anonymous");
      expect(res.statusCode, `${route.method} ${route.url} ${res.body}`).toBe(401);
      expect(res.body).not.toContain(marker);
    }
    for (const authorization of [undefined, "Bearer skwh_wrong", `Bearer ${SECRET}`]) {
      const res = await send(null, "POST", `${PREFIX}/webhooks/workbooks/${ids.webhookId}`, { payload: { rows: [{}] }, headers: authorization ? { authorization } : {} }, strict);
      counted("anonymous");
      expect(res.statusCode, String(authorization)).toBe(401);
    }
  });

  it("refuses a member whose role has no workbook permission, on every route", async () => {
    const owner = await person();
    const { ids, marker } = await seed(owner);
    // A legacy workspace too, where the old routes can still change things.
    const oldOwner = await person(false);
    const [legacy] = await db.insert(schema.enrichmentWorkbooks).values({ workspaceId: oldOwner.workspaceId, name: "old", fields: ["email"] }).returning();
    const outsider = async (workspaceOwner: Person) => {
      const who = await person();
      await db.delete(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, who.userId));
      await db.delete(schema.workspaceMemberRoles).where(eq(schema.workspaceMemberRoles.userId, who.userId));
      await db.insert(schema.workspaceMembers).values({ workspaceId: workspaceOwner.workspaceId, userId: who.userId, role: "member" });
      await sql`insert into workspace_member_roles (workspace_id, user_id, role_id) select ${workspaceOwner.workspaceId}, ${who.userId}, id from roles where workspace_id is null and key = 'finance'`;
      invalidateWorkspaceAccess(workspaceOwner.workspaceId);
      return who;
    };
    const inV2 = await outsider(owner);
    const inLegacy = await outsider(oldOwner);
    const before = [await snapshot(owner.workspaceId), await snapshot(oldOwner.workspaceId)];
    for (const route of routes) {
      // The status route only says the switch is on, which any member of the workspace may know.
      if (isInbound(route.url) || route.url.endsWith("/workbooks-v2/status")) continue;
      const cases: Array<[Person, Ids]> = [[inV2, ids]];
      if (isLegacy(route.url)) cases.push([inLegacy, { ...ids, legacyId: legacy!.id }]);
      for (const [who, target] of cases) {
        const res = await send(who, route.method, address(route.url, target), route.method === "GET" || route.method === "DELETE" ? {} : { payload: body(route.url, target) });
        counted("no permission");
        expect(res.statusCode, `${route.method} ${route.url} ${res.body.slice(0, 200)}`).toBe(403);
        expect(res.body).not.toContain(marker);
      }
    }
    expect([await snapshot(owner.workspaceId), await snapshot(oldOwner.workspaceId)]).toEqual(before);
  }, 120_000);

  it("gives another workspace nothing, and changes nothing of the victim's", async () => {
    const victim = await person();
    const { ids, marker } = await seed(victim);
    const attackers = [await person(true), await person(false)];
    const before = await snapshot(victim.workspaceId);
    for (const route of routes) {
      if (isInbound(route.url)) continue;
      for (const attacker of attackers) {
        // Without the switch the new routes are refused outright, which the permission check covers.
        const res = await send(attacker, route.method, address(route.url, ids), route.method === "GET" || route.method === "DELETE" ? {} : { payload: body(route.url, ids) });
        counted("other workspace");
        const label = `${route.method} ${route.url} -> ${res.statusCode} ${res.body.slice(0, 200)}`;
        expectClean(res, label);
        const answer = `${res.body}\n${JSON.stringify(res.headers)}`;
        expect(answer, label).not.toContain(marker);
        expect(answer, label).not.toContain(SECRET);
        // A route that names something of the victim's must refuse. One that names nothing answers for the caller only.
        if (route.url.includes(":") && !route.url.includes(":provider")) {
          const emptyList = res.statusCode === 200 && /"data":\[\]/.test(res.body);
          expect(emptyList || [400, 403, 404, 409, 422].includes(res.statusCode), label).toBe(true);
        }
      }
    }
    expect(await snapshot(victim.workspaceId)).toBe(before);
  }, 120_000);

  it("never returns server-only fields, planted secrets or managed provider names, in answers or live updates", async () => {
    const owner = await person();
    const { ids } = await seed(owner);
    const own = new Set<string>(OWN_KEY_DATA_PROVIDERS);
    const look = (res: LightMyRequestResponse, url: string) => {
      counted("sensitive output");
      expectClean(res, url);
      const answer = `${res.body}\n${JSON.stringify(res.headers)}`;
      expect(answer, url).not.toContain(SECRET);
      for (const field of SERVER_ONLY) expect(answer, `${url} returns ${field}`).not.toContain(`"${field}"`);
      // Settings screens name the providers a customer may connect their own key for; that is not who Skout uses.
      const mayNameConnectable = /data-sources|columns|input-suggestions|\/workbooks-v2\/[0-9a-f-]+$/.test(url);
      for (const provider of MANAGED) if (!(mayNameConnectable && own.has(provider))) expect(answer.toLowerCase(), `${url} names ${provider}`).not.toMatch(new RegExp(`\\b${provider.replace(/[-.]/g, "\\$&")}\\b`, "i"));
    };
    const first = await send(owner, "GET", `${PREFIX}/workbooks-v2/${ids.id}/changes`);
    await sql`insert into workbook_cell_changes (workbook_id, row_id, column_id) values (${ids.id!}, ${Number(ids.rowId)}, ${ids.columnId!}) on conflict (workbook_id, row_id, column_id) do update set xid = pg_current_xact_id()`;
    look(await send(owner, "GET", `${PREFIX}/workbooks-v2/${ids.id}/changes?cursor=${encodeURIComponent(first.json().data.cursor)}`), "live changes");
    for (const route of routes) {
      if (route.method !== "GET" && !route.url.endsWith("/rows/query")) continue;
      const url = address(route.url, ids);
      look(await send(owner, route.method, url, route.method === "GET" ? {} : { payload: {} }), url);
    }
  }, 120_000);

  it("fails cleanly on hostile ids and bodies", async () => {
    // The old routes are read only where the switch is on, so a workspace without it exercises their writes.
    const owners = [await person(true), await person(false)];
    const { ids } = await seed(owners[0]!);
    const [legacy] = await db.insert(schema.enrichmentWorkbooks).values({ workspaceId: owners[1]!.workspaceId, name: "old", fields: ["email"] }).returning();
    const badIds = ["abc", "1%27%20OR%201%3D1--", "%00", "..%2F..%2Fetc%2Fpasswd", "9".repeat(80)];
    let deep: unknown = "x";
    for (let i = 0; i < 2_000; i++) deep = [deep];
    const badBodies = [
      "{",
      "null",
      '"text"',
      '{"__proto__":{"polluted":true}}',
      '{"constructor":{"prototype":{"polluted":true}}}',
      JSON.stringify({ name: "a\u0000b", fields: ["a\u0000"], columnIds: ["'; drop table workbooks;--"] }),
      JSON.stringify({ name: "x".repeat(100_000) }),
      JSON.stringify({ filters: deep, rows: deep, values: deep, config: deep }),
      JSON.stringify({ rowIds: [-1, 1e308], limit: -5, offset: "NaN", scope: {} }),
    ];
    for (const route of routes) {
      if (isInbound(route.url)) continue;
      const legacyRoute = isLegacy(route.url);
      const owner = owners[legacyRoute ? 1 : 0]!;
      const target = legacyRoute ? { ...ids, legacyId: legacy!.id } : ids;
      for (const bad of route.url.includes(":") ? badIds : []) {
        const res = await send(owner, route.method, route.url.replace(/:\w+/g, bad), route.method === "GET" || route.method === "DELETE" ? {} : { payload: {} });
        counted("hostile input");
        expectClean(res, `${route.method} ${route.url} id=${bad}`);
      }
      if (route.method === "GET" || route.method === "DELETE") continue;
      for (const bad of badBodies) {
        const res = await send(owner, route.method, address(route.url, target), { payload: bad, headers: { "content-type": "application/json" } });
        counted("hostile input");
        expectClean(res, `${route.method} ${route.url} body=${bad.slice(0, 60)}`);
      }
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    for (const authorization of ["Bearer x", `Bearer ${"a".repeat(10_000)}`]) {
      for (const bad of badIds) expectClean(await send(null, "POST", `${PREFIX}/webhooks/workbooks/${bad}`, { payload: "{", headers: { authorization, "content-type": "application/json" } }), `webhook ${bad}`);
    }
  }, 300_000);
});
