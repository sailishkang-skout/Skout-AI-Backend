import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { WORKBOOK_PROVIDERS_BY_OPERATION } from "@skout/shared";
import { loadEnv, type Env } from "../config/env.js";
import { buildApp } from "../app.js";
import { createIntegrationService } from "../services/integration.service.js";
import { cellFromResult, publicCellProvenance } from "../services/workbook-cell-provenance.js";
import { buildRunProviders, managedOrder, resolveRunProviderPlan, runWorkbookCell, type ProviderPlan } from "../services/workbook-waterfall.service.js";

/** WB2-041, WB2-042, WB2-044, WB2-045: from CustomerOps' order and a column's settings to a cell a browser reads. */
const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);
const { users, workspaceMembers, workspaceMemberRoles, roles, entitlements, workbookColumns, workbookRows, workbookRuns, workbookCells, auditLogs, providerCostEvents } = schema;
const MANAGED = [...new Set(Object.values(WORKBOOK_PROVIDERS_BY_OPERATION).flat())];
const OWN_KEY = "own-key-secret-4321";
const PLATFORM = "platform-secret-8765";

describe.skipIf(!hasDatabase)("Workbooks V2 waterfall configuration", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = Math.random().toString(36).slice(2, 10);
  let n = 0;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let config: Env;
  let staff: Who;

  interface Who {
    userId: string;
    workspaceId: string;
    headers: Record<string, string>;
  }

  async function user(of: typeof app): Promise<Who> {
    const email = `wb2-fall-${suffix}-${++n}@test.com`;
    await of.inject({ method: "GET", url: "/api/v1/me", headers: { "x-stub-user-email": email } });
    const [u] = await db.select().from(users).where(eq(users.email, email));
    const [m] = await db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, u!.id));
    await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, m!.workspaceId));
    await db.insert(entitlements).values({ workspaceId: m!.workspaceId, key: "feature.workbooks_v2", value: true, source: "test" });
    invalidateWorkspaceAccess(m!.workspaceId);
    return { userId: u!.id, workspaceId: m!.workspaceId, headers: { "x-stub-user-email": email } };
  }

  beforeAll(async () => {
    const open = await buildApp({ ...base, CLERK_SECRET_KEY: undefined, LOG_LEVEL: "fatal", OPENSEARCH_URL: undefined });
    staff = await user(open);
    await open.close();
    const [ops] = await db.select().from(roles).where(and(eq(roles.key, "ops_access"), eq(roles.isSystem, true)));
    await db.insert(workspaceMemberRoles).values({ workspaceId: staff.workspaceId, userId: staff.userId, roleId: ops!.id }).onConflictDoNothing();
    config = {
      ...base,
      CLERK_SECRET_KEY: undefined,
      LOG_LEVEL: "fatal",
      OPENSEARCH_URL: undefined,
      EARLY_ACCESS_GATE_ENABLED: "true",
      RATE_LIMIT_MAX: 100_000,
      INTERNAL_WORKSPACE_ID: staff.workspaceId,
      EMAIL_INTEL_SERVICE_URL: undefined,
      HUNTER_API_KEY: `${PLATFORM}-hunter`,
      WIZA_API_KEY: undefined,
      DATAGMA_API_KEY: `${PLATFORM}-datagma`,
      LUSHA_API_KEY: `${PLATFORM}-lusha`,
      KASPR_API_KEY: undefined,
      CONTACTOUT_API_KEY: undefined,
      COGNISM_API_KEY: undefined,
      ZEROBOUNCE_API_KEY: `${PLATFORM}-zerobounce`,
      MILLIONVERIFIER_API_KEY: undefined,
      NEVERBOUNCE_API_KEY: undefined,
      PDL_API_KEY: `${PLATFORM}-pdl`,
    } as Env;
    app = await buildApp(config);
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    await app.close();
    await sql.end();
  });

  const admin = (who: Who, method: "GET" | "PUT" | "POST", path: string, body?: object) =>
    app.inject({ method, url: `/api/v1/admin/config/workbook_waterfall${path}`, headers: { ...who.headers, ...(method === "GET" ? {} : { "idempotency-key": randomUUID() }) }, ...(body ? { payload: body } : {}) });
  const setOrder = async (operation: string, providers: string[]) => {
    const res = await admin(staff, "PUT", `/${operation}`, { value: { providers }, reason: "tuning" });
    expect(res.statusCode, res.body).toBe(201);
  };
  const reset = async () => {
    for (const op of ["find_phone", "find_email", "verify_email"] as const) await setOrder(op, [...WORKBOOK_PROVIDERS_BY_OPERATION[op]]);
  };

  const connect = (who: Who, provider: string) => {
    // Saved without a test call: that is covered by the key tests.
    vi.stubGlobal("fetch", async () => Response.json({ status: "success" }));
    return createIntegrationService(db, config).save(who.workspaceId, provider, `${OWN_KEY}-${provider}`).finally(() => vi.unstubAllGlobals());
  };

  const api = (who: Who, method: "GET" | "POST" | "PATCH", path: string, body?: object) => app.inject({ method, url: `/api/v1/workbooks-v2${path}`, headers: who.headers, ...(body ? { payload: body } : {}) });

  /** A workbook with one enrichment column of `operation`, two rows and the inputs it reads. */
  async function workbook(who: Who, operation = "find_phone", waterfall?: unknown, extra: Record<string, unknown> = {}) {
    const book = (await api(who, "POST", "", { name: "Leads" })).json().data.id as string;
    const input = async (name: string) => (await api(who, "POST", `/${book}/columns`, { name, type: "input" })).json().data.id as string;
    const name = await input("Name");
    const domain = await input("Domain");
    const score = await input("Score");
    const made = await api(who, "POST", `/${book}/columns`, {
      name: "Phone",
      type: "enrichment",
      operation,
      config: { inputs: operation === "company_data" ? { companyDomain: { columnId: domain } } : { fullName: { columnId: name }, companyDomain: { columnId: domain } }, ...(waterfall ? { waterfall } : {}), ...extra },
    });
    expect(made.statusCode, made.body).toBe(201);
    const column = made.json().data.id as string;
    const rows = (await api(who, "POST", `/${book}/rows/bulk`, { rows: ["Ada Lovelace", "Alan Turing"].map((person) => ({ cells: { [name]: person, [domain]: "acme.com", [score]: "10" } })) })).json().data.rows as Array<{ id: number }>;
    return { book, column, score, rows: rows.map((r) => r.id) };
  }
  type Book = Awaited<ReturnType<typeof workbook>>;

  const startRun = async (who: Who, b: Book) => {
    const [run] = await db.insert(workbookRuns).values({ workbookId: b.book, columnId: b.column, scope: "all", status: "running", startedBy: who.userId }).returning();
    return run!.id;
  };
  const order = (plan: ProviderPlan) => plan.steps.map((s) => `${s.source === "workspace" ? "own:" : ""}${s.provider}`);
  const own = (provider: string, enabled = true) => ({ source: "own_key", provider, enabled });
  const skout = (enabled = true) => ({ source: "skout", enabled });

  describe("managed order (WB2-042)", () => {
    it("is kept per operation, and a change is what the next read gets", async () => {
      await reset();
      await setOrder("find_phone", ["lusha", "datagma"]);
      await setOrder("verify_email", ["neverbounce", "zerobounce"]);
      expect(await managedOrder(db, config, "find_phone")).toEqual(["lusha", "datagma"]);
      expect(await managedOrder(db, config, "verify_email")).toEqual(["neverbounce", "zerobounce"]);
      expect(await managedOrder(db, config, "company_data")).toEqual(WORKBOOK_PROVIDERS_BY_OPERATION.company_data);
      await setOrder("find_phone", ["datagma"]);
      expect(await managedOrder(db, config, "find_phone")).toEqual(["datagma"]);
    });

    it("can be changed only by CustomerOps", async () => {
      const customer = await user(app);
      for (const res of [await admin(customer, "PUT", "/find_phone", { value: { providers: [] }, reason: "mine" }), await admin(customer, "GET", "/find_phone/versions")]) {
        expect(res.statusCode, res.body).toBe(403);
        for (const provider of MANAGED) expect(res.body).not.toContain(provider);
      }
      expect((await app.inject({ method: "PUT", url: "/api/v1/admin/config/workbook_waterfall/find_phone", payload: {} })).statusCode).toBeGreaterThanOrEqual(400);
    });

    it("refuses a provider that can't serve the operation, a repeat and an unknown operation", async () => {
      for (const [operation, providers] of [["find_phone", ["hunter"]], ["find_phone", ["lusha", "lusha"]], ["find_fax", []], ["find_phone", ["made-up"]]] as const) {
        const res = await admin(staff, "PUT", `/${operation}`, { value: { providers }, reason: "x" });
        expect(res.statusCode, `${operation} ${providers}`).toBe(422);
      }
    });

    it("audits who changed which operation, from what order to what", async () => {
      await reset();
      await setOrder("company_data", ["coresignal"]);
      await setOrder("company_data", ["explorium", "pdl"]);
      const entries = await db.select().from(auditLogs).where(and(eq(auditLogs.workspaceId, staff.workspaceId), eq(auditLogs.entityType, "cops_config"))).orderBy(asc(auditLogs.createdAt));
      const changes = entries
        .filter((e) => (e.afterState as { key?: string }).key === "company_data")
        .map((e) => [e.actorId, (e.beforeState as { value: { providers: string[] } }).value.providers, (e.afterState as { value: { providers: string[] } }).value.providers]);
      expect(changes).toEqual([
        [staff.userId, [...WORKBOOK_PROVIDERS_BY_OPERATION.company_data], ["coresignal"]],
        [staff.userId, ["coresignal"], ["explorium", "pdl"]],
      ]);
    });
  });

  describe("assembly (WB2-044)", () => {
    const planFor = async (steps: unknown[], connected: string[] = []) => {
      await reset();
      const who = await user(app);
      for (const provider of connected) await connect(who, provider);
      const b = await workbook(who, "find_phone", undefined);
      // Set directly, so that a step the API would refuse can also be seen to be handled.
      await db.update(workbookColumns).set({ config: { inputs: {}, quality: {}, waterfall: { steps } } }).where(eq(workbookColumns.id, b.column));
      return resolveRunProviderPlan(db, config, who.workspaceId, await startRun(who, b));
    };

    it("puts own keys first, then Skout data in the managed order", async () => {
      await setOrder("find_phone", ["lusha", "datagma"]);
      const plan = await planFor([own("kaspr"), own("wiza"), skout()], ["kaspr", "wiza"]);
      expect(order(plan)).toEqual(["own:kaspr", "own:wiza", "datagma", "lusha"]);
    });

    it("puts Skout data first when the column says so, and keeps its managed order", async () => {
      await reset();
      const who = await user(app);
      await connect(who, "contactout");
      await setOrder("find_phone", ["lusha", "kaspr", "datagma"]);
      const b = await workbook(who, "find_phone", { steps: [skout(), own("contactout")] });
      const plan = await resolveRunProviderPlan(db, config, who.workspaceId, await startRun(who, b));
      expect(order(plan)).toEqual(["lusha", "datagma", "own:contactout"]);
      expect(plan.skipped).toContainEqual({ provider: "kaspr", source: "platform", reason: "not_configured" });
    });

    it("uses only own keys when Skout data is off", async () => {
      expect(order(await planFor([skout(false), own("lusha"), own("datagma")], ["datagma", "lusha"]))).toEqual(["own:lusha", "own:datagma"]);
    });

    it("uses only Skout data when no own key is listed", async () => {
      expect(order(await planFor([skout()], ["lusha"]))).toEqual(["datagma", "lusha"]);
    });

    it("leaves out a disabled provider", async () => {
      expect(order(await planFor([own("kaspr", false), own("wiza"), skout(false)], ["kaspr", "wiza"]))).toEqual(["own:wiza"]);
    });

    it("leaves out, with the reason, a provider that can't serve the operation or isn't connected", async () => {
      const plan = await planFor([own("hunter"), own("cognism"), own("lusha"), skout(false)], ["hunter", "lusha"]);
      expect(order(plan)).toEqual(["own:lusha"]);
      expect(plan.skipped).toEqual([
        { provider: "hunter", source: "workspace", reason: "unsupported_operation" },
        { provider: "cognism", source: "workspace", reason: "not_connected" },
      ]);
    });

    it("has verifiers for finding email: Skout's with Skout data on, only own keys with it off", async () => {
      await reset();
      const who = await user(app);
      await connect(who, "hunter");
      await connect(who, "neverbounce");
      const mine = await workbook(who, "find_email", { steps: [own("hunter"), skout(false)] });
      const alone = await resolveRunProviderPlan(db, config, who.workspaceId, await startRun(who, mine));
      expect(alone.verifiers).toEqual([{ provider: "neverbounce", source: "workspace" }, { provider: "hunter", source: "workspace" }]);
      const both = await workbook(who, "find_email", { steps: [own("hunter"), skout()] });
      const mixed = await resolveRunProviderPlan(db, config, who.workspaceId, await startRun(who, both));
      expect(mixed.verifiers).toEqual([{ provider: "zerobounce", source: "platform" }, { provider: "hunter", source: "platform" }]);
    });

    it("keeps a run's order whatever changes later, while a new run takes the new one", async () => {
      await reset();
      const who = await user(app);
      await connect(who, "wiza");
      const b = await workbook(who, "find_phone", { steps: [own("wiza"), skout()] }, { maxCreditsPerRow: 20 });
      const runId = await startRun(who, b);
      const [one, two] = await Promise.all([resolveRunProviderPlan(db, config, who.workspaceId, runId), resolveRunProviderPlan(db, config, who.workspaceId, runId)]);
      expect(two).toEqual(one);
      await setOrder("find_phone", ["lusha"]);
      await db.update(workbookColumns).set({ config: { inputs: {}, waterfall: { steps: [skout()] }, maxCreditsPerRow: 1 } }).where(eq(workbookColumns.id, b.column));
      expect(await resolveRunProviderPlan(db, config, who.workspaceId, runId)).toEqual(one);
      expect(one.maxCredits).toBe(20);
      expect(order(await resolveRunProviderPlan(db, config, who.workspaceId, await startRun(who, b)))).toEqual(["lusha"]);
      // A key removed mid-run drops its step; the rest stays where it was.
      await createIntegrationService(db, config).remove(who.workspaceId, "wiza");
      expect((await buildRunProviders(db, config, who.workspaceId, one)).providers.map((p) => p.name)).toEqual(["datagma", "lusha"]);
      await expect(resolveRunProviderPlan(db, config, (await user(app)).workspaceId, runId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
  });

  describe("running a cell (WB2-041)", () => {
    it("looks up a phone for a lead with score 10, in the resolved order, through the real adapters", async () => {
      await reset();
      const who = await user(app);
      await connect(who, "lusha");
      const b = await workbook(who, "find_phone", { steps: [own("lusha"), skout()] });
      const plan = await resolveRunProviderPlan(db, config, who.workspaceId, await startRun(who, b));
      const run = await buildRunProviders(db, config, who.workspaceId, plan);
      const hosts: string[] = [];
      vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit = {}) => {
        hosts.push(`${new URL(String(url)).host} ${(init.headers as Record<string, string>)?.api_key ?? ""}`);
        if (String(url).includes("lusha")) return Response.json({ contact: { phoneNumbers: [{ number: "+14155550100" }] } });
        throw new Error("unexpected");
      });
      const result = await runWorkbookCell(db, config, { workspaceId: who.workspaceId, plan, run, inputs: { fullName: "Ada Lovelace", companyDomain: "acme.com" }, creditsFor: (s) => (s === "workspace" ? 8 : 10) });
      expect(result).toMatchObject({ status: "found", value: { mobile: "+14155550100" }, provider: "lusha", credentialSource: "workspace", credits: 8 });
      expect(hosts).toEqual([`api.lusha.com ${OWN_KEY}-lusha`]);
      expect(cellFromResult(result)).toMatchObject({ state: "found", foundVia: "own_key:lusha", errorCode: null });
    });

    it("records every call's provider and cost for margin reporting, without any key", async () => {
      await reset();
      const who = await user(app);
      const b = await workbook(who);
      const plan = await resolveRunProviderPlan(db, config, who.workspaceId, await startRun(who, b));
      const run = await buildRunProviders(db, config, who.workspaceId, plan);
      vi.stubGlobal("fetch", async (url: string | URL) => Promise.reject(new Error(`connect failed ${String(url)} ${PLATFORM}-datagma ${PLATFORM}-lusha`)));
      const result = await runWorkbookCell(db, config, { workspaceId: who.workspaceId, plan, run, inputs: { fullName: "Ada Lovelace", companyDomain: "acme.com" }, creditsFor: () => 10 });
      expect(result).toMatchObject({ status: "error", reason: "provider_error", credits: 0 });
      const cell = cellFromResult(result);
      expect(cell).toMatchObject({ foundVia: null, errorCode: "provider_error" });
      expect(JSON.stringify(cell.internalProvenance)).toContain("datagma");
      expect(JSON.stringify(cell.internalProvenance)).not.toContain(PLATFORM);
      const costs = await db.select().from(providerCostEvents).where(eq(providerCostEvents.workspaceId, who.workspaceId));
      expect(costs.map((c) => c.provider).sort()).toEqual(["datagma", "lusha"]);
      expect(JSON.stringify(costs)).not.toContain(PLATFORM);
    });
  });

  describe("what a browser can see (WB2-045)", () => {
    const leaks = (text: string) => [...MANAGED, "peopledatalabs", "People Data Labs", "upstream", PLATFORM, OWN_KEY].filter((word) => text.toLowerCase().includes(word.toLowerCase()));

    it("lets nothing but skout, own_key:<provider> or cache through, whatever a cell holds", () => {
      for (const provider of MANAGED) {
        expect(leaks(JSON.stringify(publicCellProvenance({ foundVia: provider, verification: `${provider}_ok`, errorCode: `HTTP 500 from ${provider} upstream` })))).toEqual([]);
        expect(publicCellProvenance({ foundVia: provider, verification: null, errorCode: `${provider}_timeout` })).toEqual({ foundVia: "skout", verification: null, errorCode: "provider_error" });
      }
      expect(publicCellProvenance({ foundVia: "own_key:email-intel", verification: "catch_all", errorCode: "invalid_email" })).toEqual({ foundVia: "skout", verification: "catch_all", errorCode: "invalid_email" });
      for (const foundVia of ["skout", "cache", "own_key:lusha", null]) expect(publicCellProvenance({ foundVia, verification: null, errorCode: null }).foundVia).toBe(foundVia);
    });

    it("names no Skout provider and repeats no provider error in any workbook response", async () => {
      await reset();
      const who = await user(app);
      const b = await workbook(who);
      const runId = await startRun(who, b);
      await resolveRunProviderPlan(db, config, who.workspaceId, runId);
      // Every managed provider answers one cell, and fails in another.
      const extra = await db.insert(workbookRows).values(MANAGED.map((_, i) => ({ workbookId: b.book, position: i + 2 }))).returning();
      const attempts = MANAGED.map((provider, order) => ({ order, provider, operation: "fetchPhone", status: "error" as const, latencyMs: 1, detail: `upstream ${provider} said 500`, credentialSource: "platform" as const }));
      await db.insert(workbookCells).values(
        extra.flatMap((row, i) => {
          const found = cellFromResult({ operation: "find_phone", status: "found", value: { mobile: "+1" }, provider: MANAGED[i], credentialSource: "platform", credits: 10, attempts });
          return [{ workbookId: b.book, rowId: row.id, columnId: b.column, ...found }];
        })
      );
      const failed = cellFromResult({ operation: "find_phone", status: "error", reason: "provider_error", credits: 0, attempts });
      await db.insert(workbookCells).values({ workbookId: b.book, rowId: b.rows[0]!, columnId: b.column, ...failed });
      // And one written carelessly, as some later code might (the database itself refuses a bare provider name).
      await db.insert(workbookCells).values({ workbookId: b.book, rowId: b.rows[1]!, columnId: b.column, state: "error", errorCode: "datagma upstream timeout", foundVia: "own_key:email-intel", internalProvenance: failed.internalProvenance });

      const responses = [
        await api(who, "GET", ""),
        await api(who, "GET", `/${b.book}`),
        await api(who, "GET", `/${b.book}/rows?limit=500`),
        await api(who, "POST", `/${b.book}/rows/query`, { filters: [{ type: "state", states: ["found", "error"] }], sort: [{ columnId: b.column }] }),
        await api(who, "POST", `/${b.book}/rows/query`, { search: "upstream" }),
        await api(who, "PATCH", `/${b.book}/rows/${b.rows[0]}`, { cells: { [b.score]: "11" } }),
        await api(who, "PATCH", `/${b.book}/rows/${b.rows[0]}`, { cells: { [b.column]: "x" } }),
        await api(who, "GET", `/${b.book}/activity`),
        await api(who, "GET", `/${b.book}/imports`),
        await api(who, "GET", `/${b.book}/webhook`),
        await api(who, "GET", `/${b.book}/sheet-sources`),
        await api(who, "GET", "/credit-limits"),
        await api(who, "POST", `/${b.book}/runs`, { columnId: b.column }),
        await api(who, "POST", `/${b.book}/duplicate`, { includeRows: true }),
        await api(who, "GET", `/${randomUUID()}/rows`),
        await api(who, "PATCH", `/${b.book}/columns/${b.column}`, { config: { inputs: {}, waterfall: { steps: [own("lusha")] } } }),
      ];
      for (const res of responses) expect(leaks(res.body), `${res.raw.req.method} ${res.raw.req.url} ${res.statusCode}`).toEqual([]);
      const rows = responses[2]!.json().data as Array<{ cells: Record<string, { foundVia: string | null; errorCode: string | null }> }>;
      // The careless row and every managed provider's row read as Skout's.
      expect(rows.map((r) => r.cells[b.column]!.foundVia).filter(Boolean)).toEqual(Array.from({ length: MANAGED.length + 1 }, () => "skout"));
      expect(rows[1]!.cells[b.column]!.errorCode).toBe("provider_error");
    });
  });
});
