/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: contacts, contact_channels (owned by apps/crm) - test fixtures only.
 *   - Owning service: apps/api
 *   - Reason: WB2-066 preview counts must match the contact gate.
 *   - Review date: 2026-12-01
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { loadEnv, type Env } from "../config/env.js";
import { buildApp } from "../app.js";
import { prospectIdForCanonicalKey } from "../services/enrichment/capture-identity.js";
import { buildConsentService } from "../services/consent.service.js";
import { createHubSpotCredentialsStore } from "../services/hubspot-credentials.store.js";
import { saveHubSpotTokens } from "../services/crm-export.runner.js";
import { isPrivateAddress, type LookupAllFn } from "../services/webhook-url-guard.js";
import { canContact, outreachBlocks } from "../services/cops-can-contact.js";
import { CONFIRM_ABOVE, actionSummary } from "../services/workbook-action-confirmation.service.js";
import { idempotencyKey, webhookNetwork } from "../services/workbook-webhook-action.service.js";
import { processRunChunk, type ChunkOutcome, type EngineDeps } from "../services/workbook-run-engine.js";
import { useWorkbookV2RunQueue } from "../workers/workbook-run.queue.js";

/**
 * WB2-065 and WB2-066: sending rows to a webhook, and confirming actions on more than 100 rows. The receiver is a real
 * HTTPS server on this machine, with its own certificate; the address checks are the real ones, told only that this
 * one local address is allowed.
 */
/** Every line the webhook sender logs, to show it names no address. */
const senderLog = vi.hoisted(() => [] as string[]);
vi.mock("@skout/observability", async (original) => {
  const real = await original<typeof import("@skout/observability")>();
  return {
    ...real,
    createLogger: (name: string) => {
      const logger = real.createLogger(name);
      if (name !== "workbook-webhook-action") return logger;
      const keep = (message: string, fields?: unknown) => void senderLog.push(JSON.stringify([message, fields]));
      return { ...logger, info: keep, warn: keep, error: keep, debug: keep };
    },
  };
});

const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);
const {
  users, workspaceMembers, workspaceMemberRoles, roles, entitlements, workbookCells, workbookRuns, workbookRunRows, workbookRows, workbookActionConfirmations,
  creditTransactions, suppressions, sequences, sequenceSteps, sequenceEnrollments, lists, listMembers, auditLogs,
} = schema;

const HOST = "hooks.acme-example.com";
const SECRET = "s3cr3t-token-in-path";

interface Received {
  url: string;
  headers: IncomingHttpHeaders;
  body: any;
}

describe.skipIf(!hasDatabase)("Workbooks V2 webhook action and large-run confirmation", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = Math.random().toString(36).slice(2, 10);
  let n = 0;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let config: Env;
  let server: Server;
  let certificate = "";
  let dir = "";
  let url = "";
  const received: Received[] = [];
  /** How the receiver answers; the default accepts. */
  let respond: (request: Received, response: ServerResponse) => void;
  let resolves: string[] = ["127.0.0.1"];
  const resolve: LookupAllFn = (_host, _options, done) => done(null, resolves.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
  const accept = (_request: Received, response: ServerResponse) => void response.writeHead(200).end("ok");

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "wb2-hook-"));
    const [key, cert] = [path.join(dir, "key.pem"), path.join(dir, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert, "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`], { stdio: "ignore" });
    certificate = readFileSync(cert, "utf8");
    server = createServer({ key: readFileSync(key), cert: certificate }, (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (c: Buffer) => chunks.push(c));
      request.on("end", () => {
        const got = { url: request.url!, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
        received.push(got);
        respond(got, response);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `https://${HOST}:${(server.address() as AddressInfo).port}/in/${SECRET}?key=${SECRET}`;
    config = {
      ...base, CLERK_SECRET_KEY: undefined, LOG_LEVEL: "fatal", OPENSEARCH_URL: undefined, EARLY_ACCESS_GATE_ENABLED: "true", RATE_LIMIT_MAX: 100_000, REDIS_URL: "redis://127.0.0.1:1",
      OPENROUTER_API_KEY: "test-openrouter-key", HUBSPOT_CLIENT_ID: "client-id", HUBSPOT_CLIENT_SECRET: "client-secret", CRM_CREDENTIALS_BACKEND: "inline", CRM_CREDENTIALS_LOCAL: false, INTEGRATION_ENCRYPTION_KEY: "test-integration-key-0123456789",
    } as unknown as Env;
    useWorkbookV2RunQueue({ ready: async () => true, enqueue: async () => {} });
    app = await buildApp(config);
  });
  beforeEach(() => {
    received.length = 0;
    respond = accept;
    resolves = ["127.0.0.1"];
    for (const key of Object.keys(webhookNetwork)) delete webhookNetwork[key as keyof typeof webhookNetwork];
    Object.assign(webhookNetwork, { resolve, ca: certificate, isBlocked: (address: string) => address !== "127.0.0.1" && isPrivateAddress(address) });
  });
  afterAll(async () => {
    for (const key of Object.keys(webhookNetwork)) delete webhookNetwork[key as keyof typeof webhookNetwork];
    useWorkbookV2RunQueue(null);
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
    await app.close();
    await sql.end();
  });

  // ── Helpers ────────────────────────────────────────────────────────────────

  async function user() {
    const email = `wb2-hook-${suffix}-${++n}@test.com`;
    await app.inject({ method: "GET", url: "/api/v1/me", headers: { "x-stub-user-email": email } });
    const [u] = await db.select().from(users).where(eq(users.email, email));
    const [m] = await db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, u!.id));
    await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, m!.workspaceId));
    await db.insert(entitlements).values({ workspaceId: m!.workspaceId, key: "feature.workbooks_v2", value: true, source: "test" });
    invalidateWorkspaceAccess(m!.workspaceId);
    return { userId: u!.id, workspaceId: m!.workspaceId, headers: { "x-stub-user-email": email } as Record<string, string> };
  }
  type User = Awaited<ReturnType<typeof user>>;

  async function colleague(owner: User, key: "admin" | "member" | "viewer"): Promise<User> {
    const other = await user();
    await db.insert(workspaceMembers).values({ workspaceId: owner.workspaceId, userId: other.userId, role: key === "viewer" ? "member" : key });
    await db.delete(workspaceMemberRoles).where(and(eq(workspaceMemberRoles.workspaceId, owner.workspaceId), eq(workspaceMemberRoles.userId, other.userId)));
    let [role] = await db.select().from(roles).where(and(eq(roles.key, key), isNull(roles.workspaceId)));
    if (key === "viewer") {
      // May view workbooks and nothing else.
      [role] = await db.insert(roles).values({ workspaceId: owner.workspaceId, key: `viewer-${n}`, name: "Viewer", isSystem: false }).returning();
      await db.insert(schema.rolePermissions).values({ roleId: role!.id, permissionKey: "enrichment:read" });
    }
    await db.insert(workspaceMemberRoles).values({ workspaceId: owner.workspaceId, userId: other.userId, roleId: role!.id });
    invalidateWorkspaceAccess(owner.workspaceId);
    return { ...other, workspaceId: owner.workspaceId, headers: { ...other.headers, "x-workspace-id": owner.workspaceId } };
  }

  const call = (u: User, method: "GET" | "POST" | "PATCH" | "DELETE", route: string, body?: object) =>
    app.inject({ method, url: `/api/v1/workbooks-v2${route}`, headers: u.headers, ...(body ? { payload: body } : {}) });

  async function book(u: User, names: string[], rows: Array<Array<string | undefined>>) {
    const id = (await call(u, "POST", "", { name: "Hooks" })).json().data.id as string;
    const col: Record<string, string> = {};
    const add = async (name: string, body: Record<string, unknown>) => {
      const res = await call(u, "POST", `/${id}/columns`, { name, ...body });
      expect(res.statusCode, res.body).toBe(201);
      return (col[name] = res.json().data.id as string);
    };
    for (const name of names) await add(name, { type: "input" });
    const ids: number[] = [];
    for (let i = 0; i < rows.length; i += 500) {
      const res = await call(u, "POST", `/${id}/rows/bulk`, { rows: rows.slice(i, i + 500).map((values) => ({ cells: Object.fromEntries(values.flatMap((v, j) => (v === undefined ? [] : [[col[names[j]!]!, v]]))) })) });
      expect(res.statusCode, res.body).toBe(201);
      ids.push(...(res.json().data.rows as Array<{ id: number }>).map((r) => r.id));
    }
    return { id, col, add, rows: ids };
  }
  type Book = Awaited<ReturnType<typeof book>>;
  const ref = (b: Book, name: string) => ({ columnId: b.col[name]! });
  const hook = (b: Book, columns: string[] = ["Name", "Email"], address = url) =>
    b.add("Send", { type: "action", operation: "send_to_webhook", config: { url: address, columns: columns.map((c) => ref(b, c)) } });
  const people = (count: number) => Array.from({ length: count }, (_, i) => [`P${i}`, `p${i}@acme.com`]);

  const previewRaw = (u: User, b: Book, column: string, extra: object = {}) => call(u, "POST", `/${b.id}/runs/preview`, { columnId: column, ...extra });
  const preview = async (u: User, b: Book, column: string, extra: object = {}) => {
    const res = await previewRaw(u, b, column, extra);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data;
  };
  const startWith = (u: User, b: Book, column: string, seen: any, extra: Record<string, unknown> = {}) =>
    call(u, "POST", `/${b.id}/runs`, { columnId: column, previewToken: seen.previewToken, ...(seen.confirmation?.token ? { confirmationToken: seen.confirmation.token } : {}), ...extra });
  const start = async (u: User, b: Book, column: string, extra: object = {}) => {
    const res = await startWith(u, b, column, await preview(u, b, column, extra), extra as Record<string, unknown>);
    expect(res.statusCode, res.body).toBe(202);
    return res.json().data.id as string;
  };
  const engine = (over: Partial<EngineDeps> = {}): EngineDeps => ({ db, config, holds: null, ...over });
  async function work(u: User, runId: string, deps = engine()): Promise<ChunkOutcome> {
    for (let i = 0; i < 100; i += 1) {
      const outcome = await processRunChunk(deps, u.workspaceId, runId);
      if (outcome.state !== "more") return outcome;
    }
    throw new Error("the run never ended");
  }
  const due = (runId: string) => db.update(workbookRunRows).set({ notBefore: null }).where(eq(workbookRunRows.runId, runId));
  /** Works a run to its end, bringing rows put off for later forward. */
  async function finish(u: User, runId: string, deps = engine()) {
    for (let i = 0; i < 6; i += 1) {
      if ((await work(u, runId, deps)).state !== "delayed") break;
      await due(runId);
    }
    return (await db.select().from(workbookRuns).where(eq(workbookRuns.id, runId)))[0]!;
  }
  const outcomes = async (b: Book, column: string) => {
    const cells = await db.select().from(workbookCells).where(and(eq(workbookCells.workbookId, b.id), eq(workbookCells.columnId, column)));
    return b.rows.map((rowId) => {
      const c = cells.find((x) => x.rowId === rowId);
      return c ? [c.state, c.errorCode ?? c.value] : null;
    });
  };
  const charges = (u: User) => db.select().from(creditTransactions).where(and(eq(creditTransactions.workspaceId, u.workspaceId), eq(creditTransactions.kind, "consume")));

  // ── Large runs, only when asked ─────────────────────────────────────────

  /**
   * ACTION_BENCHMARK=1 [ACTION_BENCHMARK_ROWS=100000] npx vitest run src/routes/workbook-v2-webhook-action.test.ts -t "large webhook run"
   * Half the rows are linked to prospects. The receiver is the local one; OpenSearch is not part of this.
   */
  describe.skipIf(process.env.ACTION_BENCHMARK !== "1")("large webhook run", () => {
    const size = Number(process.env.ACTION_BENCHMARK_ROWS ?? 100_000);
    it(`previews and sends ${size.toLocaleString("en-US")} rows, once each`, async () => {
      const u = await user();
      await db.insert(entitlements).values({ workspaceId: u.workspaceId, key: "workbooks.row_limit", value: Math.max(200_000, size), source: "test" });
      invalidateWorkspaceAccess(u.workspaceId);
      const b = await book(u, ["Name", "Email"], people(size));
      await sql`insert into prospect_activations (workspace_id, prospect_id, company_id, snapshot)
        select ${u.workspaceId}, 'bench-' || id, 'c', jsonb_build_object('email', 'linked' || id || '@acme.com') from workbook_rows where workbook_id = ${b.id} and id % 2 = 0`;
      await sql`update workbook_rows set prospect_id = 'bench-' || id where workbook_id = ${b.id} and id % 2 = 0`;
      await sql`analyze`;
      const column = await hook(b);
      let t = Date.now();
      const seen = await preview(u, b, column);
      const previewMs = Date.now() - t;
      expect(seen.confirmation).toMatchObject({ required: true, rows: size, exact: true });
      t = Date.now();
      const started = await startWith(u, b, column, seen);
      expect(started.statusCode, started.body).toBe(202);
      const startMs = Date.now() - t;
      const runId = started.json().data.id as string;
      t = Date.now();
      let state = "more";
      for (let i = 0; i < size && (state === "more" || state === "delayed"); i += 1) {
        state = (await processRunChunk(engine(), u.workspaceId, runId)).state;
        if (state === "delayed") await due(runId);
      }
      const runMs = Date.now() - t;
      const [done] = await db.select().from(workbookRuns).where(eq(workbookRuns.id, runId));
      const distinct = new Set(received.map((r) => r.body.rowId)).size;
      process.stdout.write(`ACTION_BENCH ${JSON.stringify({ rows: size, previewMs, startMs, runMs, rowsPerSecond: Math.round(size / (runMs / 1000)), status: done!.status, counts: done!.counts, requests: received.length, distinctRows: distinct })}\n`);
      expect(done!.status).toBe("completed");
      expect(received.length).toBe(distinct);
    }, 45 * 60_000);
  });

  // ── Settings (WB2-065) ─────────────────────────────────────────────────────

  describe("saving a webhook column", () => {
    const save = (u: User, b: Book, address: string) => call(u, "POST", `/${b.id}/columns`, { name: `S${++n}`, type: "action", operation: "send_to_webhook", config: { url: address, columns: [ref(b, "Name")] } });

    it.each([
      "http://hooks.acme-example.com/in",
      "ftp://hooks.acme-example.com/in",
      "https://user:pw@hooks.acme-example.com/in",
      "https://localhost/in",
      "https://printer.local/in",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://intranet/in",
      "https://127.0.0.1/in",
      "https://2130706433/in",
      "https://0x7f.0.0.1/in",
      "https://10.1.2.3/in",
      "https://172.16.0.9/in",
      "https://192.168.1.1/in",
      "https://169.254.169.254/latest/meta-data/",
      "https://100.100.100.200/in",
      "https://168.63.129.16/in",
      "https://0.0.0.0/in",
      "https://[::1]/in",
      "https://[::]/in",
      "https://[::ffff:10.0.0.1]/in",
      "https://[::ffff:0:10.0.0.1]/in",
      "https://[fd00:ec2::254]/in",
      "https://[fe80::1]/in",
      "https://[64:ff9b::a00:1]/in",
      "https://[2002:a00:1::]/in",
      "https://a..acme-example.com/in",
      "https://bad_host!.com/in",
      "https://exa mple.com/in",
      "not a url",
    ])("refuses %s", async (address) => {
      delete webhookNetwork.isBlocked;
      const u = await user();
      const b = await book(u, ["Name"], [["x"]]);
      const res = await save(u, b, address);
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().code).toBe("INVALID_COLUMN_CONFIG");
    });

    it.each([
      ["a private address", ["10.0.0.5"]],
      ["one private address among public ones", ["93.184.216.34", "10.0.0.5"]],
      ["the metadata address", ["169.254.169.254"]],
      ["a private IPv6 address", ["93.184.216.34", "fd00::1"]],
      ["an IPv4-mapped private address", ["::ffff:192.168.0.1"]],
    ])("refuses a name resolving to %s, when added and when changed", async (_what, addresses) => {
      delete webhookNetwork.isBlocked;
      const u = await user();
      const b = await book(u, ["Name"], [["x"]]);
      resolves = ["93.184.216.34"];
      const good = await save(u, b, `https://${HOST}/in/${SECRET}`);
      expect(good.statusCode, good.body).toBe(201);
      resolves = addresses;
      for (const res of [
        await save(u, b, `https://${HOST}/in/${SECRET}`),
        await call(u, "PATCH", `/${b.id}/columns/${good.json().data.id}`, { config: { url: `https://${HOST}/other/${SECRET}`, columns: [ref(b, "Name")] } }),
      ]) {
        expect(res.statusCode, res.body).toBe(422);
        expect(res.body).toContain("resolves to a private or reserved one");
        expect(res.body).not.toContain(SECRET);
        for (const address of addresses) expect(res.body).not.toContain(address);
      }
    });

    it("shows a viewer only where it sends, and never puts the address in activity", async () => {
      const u = await user();
      const viewer = await colleague(u, "viewer");
      const b = await book(u, ["Name"], [["x"]]);
      await hook(b, ["Name"]);
      const seen = await call(viewer, "GET", `/${b.id}`);
      expect(seen.statusCode, seen.body).toBe(200);
      expect(seen.body).not.toContain(SECRET);
      expect(seen.body).toContain(`https://${HOST}`);
      expect((await call(u, "GET", `/${b.id}/activity`)).body).not.toContain(SECRET);
    });
  });

  // ── Sending (WB2-065) ──────────────────────────────────────────────────────

  describe("sending rows", () => {
    it("posts only the chosen columns, once for each row, and records it, free", async () => {
      const u = await user();
      await db.insert(suppressions).values({ workspaceId: u.workspaceId, email: "out@acme.com" });
      const b = await book(u, ["Name", "Email", "Private"], [["Ada", "ada@acme.com", "do not send"], [undefined, undefined, "only private"], ["Out", "out@acme.com", "x"], ["Bo", undefined, "y"]]);
      const column = await hook(b);
      const seen = await preview(u, b, column);
      expect(seen).toMatchObject({ actionTarget: `https://${HOST}:${(server.address() as AddressInfo).port}`, confirmation: { required: false, summary: "Send 2 rows to the configured webhook.", rows: 2, exact: true } });
      const runId = await start(u, b, column);
      await finish(u, runId);
      expect(await outcomes(b, column)).toEqual([["found", "Sent"], ["needs_input", "needs_webhook_value"], ["skipped", "suppressed"], ["found", "Sent"]]);
      expect(received.map((r) => r.body)).toEqual([
        { event: "workbook.row", workbookId: b.id, columnId: column, runId, rowId: b.rows[0], data: { Name: "Ada", Email: "ada@acme.com" } },
        { event: "workbook.row", workbookId: b.id, columnId: column, runId, rowId: b.rows[3], data: { Name: "Bo", Email: null } },
      ]);
      expect(received[0]!.url).toBe(`/in/${SECRET}?key=${SECRET}`);
      expect(received[0]!.headers).toMatchObject({ host: `${HOST}:${(server.address() as AddressInfo).port}`, "content-type": "application/json", "idempotency-key": idempotencyKey(runId, b.rows[0]!), "user-agent": "Skout-Webhook/1.0" });
      expect(received[0]!.headers.authorization).toBeUndefined();

      const everything = [
        (await call(u, "GET", `/${b.id}/rows`)).body,
        (await call(u, "GET", `/${b.id}/runs`)).body,
        (await call(u, "GET", `/${b.id}/changes`)).body,
        (await call(u, "GET", `/${b.id}/activity`)).body,
        JSON.stringify(seen),
        JSON.stringify(await db.select().from(auditLogs).where(eq(auditLogs.entityId, b.id))),
      ].join("");
      expect(everything).not.toContain(SECRET);
      expect(await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, b.id), eq(auditLogs.action, "workbook.action.send_to_webhook")))).toHaveLength(2);
      expect(await charges(u)).toEqual([]);
    });

    it("names columns that share a name apart", async () => {
      const u = await user();
      const b = await book(u, ["Name"], [["first"]]);
      const second = await call(u, "POST", `/${b.id}/columns`, { name: "Name", type: "formula", config: { fn: "change_case", source: ref(b, "Name"), case: "upper" } });
      const column = await b.add("Send", { type: "action", operation: "send_to_webhook", config: { url, columns: [ref(b, "Name"), { columnId: second.json().data.id }] } });
      await finish(u, await start(u, b, column));
      expect(received[0]!.body.data).toEqual({ Name: "first", "Name (2)": "FIRST" });
    });

    it("checks the address again at the start and inside every connection", async () => {
      delete webhookNetwork.isBlocked;
      resolves = ["93.184.216.34"];
      const u = await user();
      const b = await book(u, ["Name", "Email"], people(2));
      const column = await hook(b);
      const seen = await preview(u, b, column);
      // The name now points inside: nothing starts.
      resolves = ["10.0.0.5"];
      const refused = await previewRaw(u, b, column);
      expect([refused.statusCode, refused.json().code]).toEqual([422, "WEBHOOK_URL_NOT_ALLOWED"]);
      expect(refused.body).not.toContain(SECRET);
      expect((await startWith(u, b, column, seen)).json().code).toBe("WEBHOOK_URL_NOT_ALLOWED");

      // DNS rebinding: public when checked, private when the connection looks it up.
      resolves = ["93.184.216.34"];
      const runId = await start(u, b, column);
      resolves = ["127.0.0.1"];
      await finish(u, runId);
      expect(await outcomes(b, column)).toEqual([["error", "webhook_blocked_address"], ["error", "webhook_blocked_address"]]);
      expect(received).toEqual([]);
    });

    it("connects to the very address that was checked", async () => {
      // The name resolves nowhere real; only the checked address can have reached the receiver, with the name still verified by TLS.
      const u = await user();
      const b = await book(u, ["Name", "Email"], people(1));
      const column = await hook(b);
      await finish(u, await start(u, b, column));
      expect(received).toHaveLength(1);
    });

    it("never follows a redirect", async () => {
      const u = await user();
      const b = await book(u, ["Name", "Email"], people(1));
      const column = await hook(b);
      respond = (_r, response) => void response.writeHead(307, { location: "https://169.254.169.254/latest/meta-data/" }).end();
      await finish(u, await start(u, b, column));
      expect(await outcomes(b, column)).toEqual([["error", "webhook_redirect"]]);
      expect(received).toHaveLength(1);
    });

    it("records each row's answer, retries only what certainly wasn't taken, and carries on", async () => {
      const u = await user();
      const b = await book(u, ["Name", "Email"], [["Ok", "a@x.io"], ["Refused", "b@x.io"], ["Broken", "c@x.io"], ["Busy", "d@x.io"], ["Full", "e@x.io"], ["Last", "f@x.io"]]);
      const column = await hook(b);
      let busy = 1;
      respond = (r, response) => {
        const who = r.body.data.Name as string;
        const status = who === "Refused" ? 400 : who === "Broken" ? 500 : who === "Full" ? 503 : who === "Busy" && busy-- > 0 ? 429 : 200;
        response.writeHead(status).end(`secret body about ${who}`);
      };
      const runId = await start(u, b, column);
      const run = await finish(u, runId);
      expect(await outcomes(b, column)).toEqual([["found", "Sent"], ["error", "webhook_rejected"], ["error", "webhook_server_error"], ["found", "Sent"], ["error", "webhook_busy"], ["found", "Sent"]]);
      expect(run).toMatchObject({ status: "completed", counts: { found: 3, error: 3 }, creditsUsed: 0 });
      const sends = (who: string) => received.filter((r) => r.body.data.Name === who);
      expect(["Ok", "Refused", "Broken", "Busy", "Full", "Last"].map((w) => sends(w).length)).toEqual([1, 1, 1, 2, 3, 1]);
      expect(new Set(sends("Full").map((r) => r.headers["idempotency-key"])).size).toBe(1);
      expect((await call(u, "GET", `/${b.id}/rows`)).body).not.toContain("secret body");

      // A new run sends the failed ones again, as new requests.
      const earlier = sends("Full")[0]!.headers["idempotency-key"];
      respond = accept;
      received.length = 0;
      await finish(u, await start(u, b, column, { scope: "failed" }));
      expect(received.map((r) => r.body.data.Name)).toEqual(["Refused", "Broken", "Full"]);
      expect(received[2]!.headers["idempotency-key"]).not.toBe(earlier);
    });

    it("does not send again when the answer never came", async () => {
      Object.assign(webhookNetwork, { timeoutMs: 300 });
      const u = await user();
      const b = await book(u, ["Name", "Email"], people(2));
      const column = await hook(b);
      respond = (r, response) => void (r.body.data.Name === "P0" ? undefined : accept(r, response));
      const began = Date.now();
      await finish(u, await start(u, b, column));
      expect(Date.now() - began).toBeLessThan(5_000);
      expect(await outcomes(b, column)).toEqual([["error", "webhook_unconfirmed"], ["found", "Sent"]]);
      expect(received).toHaveLength(2);
    });

    it("does not send again after a worker stops once the request has left", async () => {
      const u = await user();
      const b = await book(u, ["Name", "Email"], people(1));
      const column = await hook(b);
      const runId = await start(u, b, column);
      let failures = 1;
      await finish(u, runId, engine({ hooks: { beforeCommit: () => { if (failures-- > 0) throw new Error("worker died"); } } }));
      expect(received).toHaveLength(1);
      expect(await outcomes(b, column)).toEqual([["error", "webhook_unconfirmed"]]);
    });

    it("tries again when it never connected: unreachable, or a certificate that isn't trusted", async () => {
      const u = await user();
      const b = await book(u, ["Name", "Email"], people(1));
      const closed = await hook(b, ["Name"], `https://${HOST}:1/in`);
      await finish(u, await start(u, b, closed));
      expect(await outcomes(b, closed)).toEqual([["error", "webhook_unreachable"]]);

      delete webhookNetwork.ca;
      const untrusted = await b.add("Untrusted", { type: "action", operation: "send_to_webhook", config: { url, columns: [ref(b, "Name")] } });
      await finish(u, await start(u, b, untrusted));
      expect(await outcomes(b, untrusted)).toEqual([["error", "webhook_unreachable"]]);
      expect(received).toEqual([]);
    });

    it("gives up on connecting within its limit", async () => {
      Object.assign(webhookNetwork, { connectTimeoutMs: 200, resolve: (() => {}) as unknown as LookupAllFn });
      const u = await user();
      const b = await book(u, ["Name", "Email"], people(1));
      resolves = ["127.0.0.1"];
      const column = await hook(b);
      const runId = await start(u, b, column);
      const began = Date.now();
      expect(await work(u, runId)).toMatchObject({ state: "delayed" });
      expect(Date.now() - began).toBeLessThan(5_000);
    }, 20_000);

    it("reads only a little of a huge answer", async () => {
      const u = await user();
      const b = await book(u, ["Name", "Email"], people(1));
      const column = await hook(b);
      let written = 0;
      let hungUp = false;
      respond = (_r, response) => {
        response.writeHead(200);
        const chunk = Buffer.alloc(64 * 1024, "x");
        const more = () => {
          while (written < 500 * 1024 * 1024 && !response.destroyed) {
            written += chunk.length;
            if (!response.write(chunk)) return void response.once("drain", more);
          }
        };
        response.once("close", () => (hungUp = true));
        more();
      };
      await finish(u, await start(u, b, column));
      expect(await outcomes(b, column)).toEqual([["found", "Sent"]]);
      await new Promise((r) => setTimeout(r, 100));
      expect(hungUp).toBe(true);
      expect(written).toBeLessThan(50 * 1024 * 1024);
    });

    it("names no address, path or secret in what it logs or answers when sending fails", async () => {
      senderLog.length = 0;
      const u = await user();
      const b = await book(u, ["Name", "Email"], people(2));
      const down = await hook(b, ["Name"], `https://${HOST}:1/in/${SECRET}`);
      await finish(u, await start(u, b, down));
      const column = await b.add("Refused", { type: "action", operation: "send_to_webhook", config: { url, columns: [ref(b, "Name")] } });
      const runId = await start(u, b, column);
      resolves = ["10.0.0.5"];
      await finish(u, runId);
      resolves = ["127.0.0.1"];
      Object.assign(webhookNetwork, { timeoutMs: 200 });
      respond = () => undefined;
      const slow = await b.add("Slow", { type: "action", operation: "send_to_webhook", config: { url, columns: [ref(b, "Name")] } });
      await finish(u, await start(u, b, slow));
      expect(senderLog.length).toBeGreaterThanOrEqual(3);
      const seen = [...senderLog, (await call(u, "GET", `/${b.id}/rows`)).body, (await call(u, "GET", `/${b.id}/runs`)).body].join("\n");
      expect(seen).not.toContain(SECRET);
      expect(senderLog.join("\n")).not.toMatch(/acme-example|127\.0\.0\.1|10\.0\.0\.5|https:/);
    });

    it("keeps to its workspace and to people who may run columns", async () => {
      const u = await user();
      const stranger = await user();
      const member = await colleague(u, "member");
      const b = await book(u, ["Name", "Email"], people(1));
      const column = await hook(b);
      for (const who of [stranger, member]) {
        const status = who === stranger ? 404 : 403;
        expect((await previewRaw(who, b, column)).statusCode).toBe(status);
        expect((await call(who, "POST", `/${b.id}/runs`, { columnId: column, previewToken: "0".repeat(64) })).statusCode).toBe(status);
      }
      const runId = await start(u, b, column);
      expect(await processRunChunk(engine(), stranger.workspaceId, runId)).toEqual({ state: "stopped" });
      await db.delete(workspaceMemberRoles).where(and(eq(workspaceMemberRoles.workspaceId, u.workspaceId), eq(workspaceMemberRoles.userId, u.userId)));
      expect(await work(u, runId)).toMatchObject({ state: "paused" });
      expect(received).toEqual([]);
    });
  });

  // ── Confirmation (WB2-066) ─────────────────────────────────────────────────

  describe("confirming actions on more than 100 rows", () => {
    const large = async (count = CONFIRM_ABOVE + 1) => {
      const u = await user();
      const b = await book(u, ["Name", "Email"], people(count));
      const column = await hook(b);
      return { u, b, column };
    };
    const code = async (res: ReturnType<typeof call>) => {
      const answer = await res;
      return [answer.statusCode, answer.json().code];
    };
    const runs = (b: Book) => db.select().from(workbookRuns).where(eq(workbookRuns.workbookId, b.id));

    it("is not asked for 100 rows or fewer, and is for 101", async () => {
      const { u, b, column } = await large(CONFIRM_ABOVE + 1);
      const hundred = await preview(u, b, column, { scope: "selected", rowIds: b.rows.slice(0, CONFIRM_ABOVE) });
      expect(hundred.confirmation).toEqual({ required: false, summary: "Send 100 rows to the configured webhook.", rows: 100, exact: true, skipped: [] });
      expect(await db.select().from(workbookActionConfirmations).where(eq(workbookActionConfirmations.workbookId, b.id))).toEqual([]);
      const over = await preview(u, b, column);
      expect(over.confirmation).toMatchObject({ required: true, summary: "Send 101 rows to the configured webhook.", rows: 101, token: expect.any(String), expiresAt: expect.any(String) });
      const [stored] = await db.select().from(workbookActionConfirmations).where(eq(workbookActionConfirmations.workbookId, b.id));
      expect(JSON.stringify(stored)).not.toContain(over.confirmation.token);

      const without = await call(u, "POST", `/${b.id}/runs`, { columnId: column, previewToken: over.previewToken });
      expect([without.statusCode, without.json().code, without.json().details.confirmation.summary]).toEqual([422, "CONFIRMATION_REQUIRED", "Send 101 rows to the configured webhook."]);
      expect(await runs(b)).toEqual([]);
      const small = await startWith(u, b, column, hundred, { scope: "selected", rowIds: b.rows.slice(0, CONFIRM_ABOVE) });
      expect(small.statusCode, small.body).toBe(202);
    });

    it("records who confirmed what, and runs it once however often it is asked", async () => {
      const { u, b, column } = await large();
      const seen = await preview(u, b, column);
      const answers = await Promise.all([startWith(u, b, column, seen), startWith(u, b, column, seen), startWith(u, b, column, seen)]);
      expect(answers.map((a) => a.statusCode).sort()).toEqual([202, 409, 409]);
      const runId = answers.find((a) => a.statusCode === 202)!.json().data.id as string;
      await finish(u, runId);
      await Promise.all([processRunChunk(engine(), u.workspaceId, runId), processRunChunk(engine(), u.workspaceId, runId)]);
      expect(received).toHaveLength(101);
      expect(new Set(received.map((r) => r.body.rowId)).size).toBe(101);
      // The same confirmation, after the run has ended.
      expect(await code(startWith(u, b, column, seen))).toEqual([409, "CONFIRMATION_USED"]);
      expect(await runs(b)).toHaveLength(1);

      const [stored] = await db.select().from(workbookActionConfirmations).where(eq(workbookActionConfirmations.workbookId, b.id));
      expect(stored).toMatchObject({ userId: u.userId, runId, rowCount: 101, summary: "Send 101 rows to the configured webhook.", usedAt: expect.any(Date) });
      const [started] = await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, b.id), eq(auditLogs.action, "workbook.run.started")));
      expect(started).toMatchObject({ actorId: u.userId });
      expect(JSON.stringify(started!.afterState)).toContain("Send 101 rows to the configured webhook.");
      expect(await charges(u)).toEqual([]);
    });

    it("refuses a confirmation that is expired, made up, replaced or someone else's", async () => {
      const { u, b, column } = await large();
      const other = await b.add("Other", { type: "action", operation: "send_to_webhook", config: { url, columns: [ref(b, "Name")] } });
      const admin = await colleague(u, "admin");
      const first = await preview(u, b, column);
      expect(await code(startWith(u, b, column, first, { confirmationToken: "x".repeat(43) }))).toEqual([422, "CONFIRMATION_INVALID"]);
      expect(await code(startWith(admin, b, column, first))).toEqual([422, "CONFIRMATION_INVALID"]);
      const forOther = await preview(u, b, other);
      expect(await code(startWith(u, b, column, first, { confirmationToken: forOther.confirmation.token }))).toEqual([422, "CONFIRMATION_INVALID"]);
      const elsewhere = await large();
      const theirs = await preview(elsewhere.u, elsewhere.b, elsewhere.column);
      expect(await code(startWith(u, b, column, first, { confirmationToken: theirs.confirmation.token }))).toEqual([422, "CONFIRMATION_INVALID"]);

      // A later preview replaces the earlier confirmation.
      const second = await preview(u, b, column);
      expect(await code(startWith(u, b, column, first))).toEqual([422, "CONFIRMATION_EXPIRED"]);
      await db.update(workbookActionConfirmations).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(workbookActionConfirmations.workbookId, b.id));
      expect(await code(startWith(u, b, column, second))).toEqual([422, "CONFIRMATION_EXPIRED"]);
      expect(await runs(b)).toEqual([]);
      expect(received).toEqual([]);
    });

    it("needs a new one when the rows chosen, their values, their opt-outs or the settings change", async () => {
      const { u, b, column } = await large(103);
      const choice = (rowIds: number[]) => ({ scope: "selected", rowIds });
      const seen = await preview(u, b, column, choice(b.rows.slice(0, 102)));
      const stale = async (change: () => Promise<unknown>, extra: Record<string, unknown> = choice(b.rows.slice(0, 102))) => {
        await change();
        // With the old preview's token, the run itself is stale.
        expect(await code(startWith(u, b, column, seen, extra))).toEqual([409, "PREVIEW_STALE"]);
        // With a current preview token but the old confirmation, the confirmation is.
        const now = await previewRaw(u, b, column, extra);
        const token = now.json().data.previewToken as string;
        await db.update(workbookActionConfirmations).set({ expiresAt: new Date(Date.now() + 60_000) }).where(eq(workbookActionConfirmations.workbookId, b.id));
        expect(await code(startWith(u, b, column, seen, { ...extra, previewToken: token }))).toEqual([409, "CONFIRMATION_STALE"]);
      };
      await stale(async () => {}, choice(b.rows.slice(1, 103)));
      await stale(() => call(u, "PATCH", `/${b.id}/rows/${b.rows[0]}`, { cells: { [b.col.Name!]: "Changed" } }));
      await stale(() => db.insert(suppressions).values({ workspaceId: u.workspaceId, email: "p5@acme.com" }));
      await stale(() => call(u, "PATCH", `/${b.id}/columns/${column}`, { config: { url: `https://${HOST}/elsewhere`, columns: [ref(b, "Name")] } }));
      expect(await runs(b)).toEqual([]);
      // A start that failed spent nothing: the current confirmation still works.
      const fresh = await preview(u, b, column, choice(b.rows.slice(0, 102)));
      expect((await startWith(u, b, column, fresh, choice(b.rows.slice(0, 102)))).statusCode).toBe(202);
    });

    it("skips a row changed after it was confirmed", async () => {
      const { u, b, column } = await large();
      const runId = await start(u, b, column);
      await call(u, "PATCH", `/${b.id}/rows/${b.rows[3]}`, { cells: { [b.col.Name!]: "Swapped" } });
      await finish(u, runId);
      expect((await outcomes(b, column))[3]).toEqual(["skipped", "changed_since_confirmation"]);
      expect(received).toHaveLength(100);
      expect(received.some((r) => r.body.data.Name === "Swapped")).toBe(false);
    });

    it("checks permission again when it starts and as it runs", async () => {
      const { u, b, column } = await large();
      const seen = await preview(u, b, column);
      const held = await db.select().from(workspaceMemberRoles).where(and(eq(workspaceMemberRoles.workspaceId, u.workspaceId), eq(workspaceMemberRoles.userId, u.userId)));
      const drop = async () => {
        await db.delete(workspaceMemberRoles).where(and(eq(workspaceMemberRoles.workspaceId, u.workspaceId), eq(workspaceMemberRoles.userId, u.userId)));
        invalidateWorkspaceAccess(u.workspaceId);
      };
      await drop();
      expect((await startWith(u, b, column, seen)).statusCode).toBe(403);
      await db.insert(workspaceMemberRoles).values(held);
      invalidateWorkspaceAccess(u.workspaceId);
      const res = await startWith(u, b, column, seen);
      expect(res.statusCode, res.body).toBe(202);
      // Taken away in the middle of a chunk: nothing more is sent.
      respond = async (r, response) => {
        if (received.length === 3) await drop();
        accept(r, response);
      };
      expect(await work(u, res.json().data.id)).toMatchObject({ state: "paused" });
      expect(received).toHaveLength(3);
    });

    it("words each action's summary with the count that will happen", async () => {
      expect(actionSummary("add_to_sequence", 4_210, true, "Q1 Founders")).toBe('Enrol 4,210 people in "Q1 Founders".');
      expect(actionSummary("add_to_list", 850, true, "Enterprise Leads")).toBe('Add 850 prospects to "Enterprise Leads".');
      expect(actionSummary("push_to_crm", 1_250, true, "", "contact")).toBe("Push 1,250 contacts to HubSpot.");
      expect(actionSummary("push_to_crm", 1, true, "", "company")).toBe("Push 1 company to HubSpot.");
      expect(actionSummary("send_to_webhook", 1_500, true, "https://x")).toBe("Send 1,500 rows to the configured webhook.");
      expect(actionSummary("add_to_sequence", 3, false, "Q1")).toBe('Enrol up to 3 people in "Q1".');
    });

    it("counts a sequence's and a list's eligible rows exactly, and does exactly that", async () => {
      const u = await user();
      const [sequence] = await db.insert(sequences).values({ workspaceId: u.workspaceId, name: "Q1 Founders", status: "active" }).returning();
      await db.insert(sequenceSteps).values({ sequenceId: sequence!.id, stepOrder: 1, stepType: "email", subject: "Hi", bodyTemplate: "<p>Hi</p>" });
      const [list] = await db.insert(lists).values({ workspaceId: u.workspaceId, name: "Enterprise Leads" }).returning();
      // 110 people: 3 opted out, 4 without consent, 2 already enrolled and members; then 2 repeats, 1 bad address, 2 empty.
      const rows = [...people(110), ["Again", "p20@acme.com"], ["Again", "P21@acme.com"], ["Bad", "nope"], ["None", undefined], ["Nobody", undefined]];
      const b = await book(u, ["Name", "Email"], rows);
      const emailAt = (i: number) => `p${i}@acme.com`;
      const idAt = (i: number) => prospectIdForCanonicalKey(`email:${emailAt(i)}`);
      for (let i = 0; i < 110; i += 1) if (i < 3 || i > 6) await buildConsentService(db)!.record({ workspaceId: u.workspaceId, subjectType: "prospect", subjectId: idAt(i), type: "email", basis: "consent" });
      await db.insert(suppressions).values([0, 1, 2].map((i) => ({ workspaceId: u.workspaceId, email: emailAt(i) })));
      for (const i of [8, 9]) {
        await db.insert(schema.prospectActivations).values({ workspaceId: u.workspaceId, prospectId: idAt(i), companyId: "c", snapshot: { email: emailAt(i) } });
        await db.insert(sequenceEnrollments).values({ workspaceId: u.workspaceId, sequenceId: sequence!.id, prospectId: idAt(i), status: "active" });
        await db.insert(listMembers).values({ listId: list!.id, prospectId: idAt(i) });
      }

      const enrol = await b.add("Enrol", { type: "action", operation: "add_to_sequence", config: { sequenceId: sequence!.id, emailColumn: ref(b, "Email") } });
      const seen = await preview(u, b, enrol);
      expect(seen.confirmation).toMatchObject({ required: true, summary: 'Enrol 101 people in "Q1 Founders".', rows: 101, exact: true });
      expect(Object.fromEntries(seen.confirmation.skipped.map((s: any) => [s.code, s.rows]))).toEqual({ suppressed: 3, no_consent: 4, already_enrolled: 4, invalid_email: 1, needs_email: 2 });
      expect(seen.confirmation.skipped.every((s: any) => s.reason.length > 5)).toBe(true);
      const run = await finish(u, await start(u, b, enrol));
      expect(run.counts).toMatchObject({ found: 101, skipped: 14, error: 0 });
      expect((await db.select().from(sequenceEnrollments).where(eq(sequenceEnrollments.workspaceId, u.workspaceId))).length).toBe(103);

      const add = await b.add("Add", { type: "action", operation: "add_to_list", config: { listId: list!.id } });
      const listed = await preview(u, b, add);
      // Opted out: 3. Members already: 2, and 2 repeats. A name with a bad or no address identifies nobody: 3.
      expect(listed.confirmation).toMatchObject({ required: true, summary: 'Add 105 prospects to "Enterprise Leads".', rows: 105, exact: true });
      expect(Object.fromEntries(listed.confirmation.skipped.map((s: any) => [s.code, s.rows]))).toEqual({ suppressed: 3, already_in_list: 4, needs_identity: 3 });
      expect((await finish(u, await start(u, b, add))).counts).toMatchObject({ found: 105, skipped: 10 });
      expect((await db.select().from(listMembers).where(eq(listMembers.listId, list!.id))).length).toBe(107);
      expect(await charges(u)).toEqual([]);
      expect(await db.select().from(workbookRows).where(eq(workbookRows.workbookId, b.id))).toHaveLength(115);
    }, 60_000);

    it("counts a CRM push's rows, refuses a bad mapping before any confirmation, and asks again if the account changes", async () => {
      const u = await user();
      const connect = (portal: string) => saveHubSpotTokens(db, createHubSpotCredentialsStore(config), u.workspaceId, { accessToken: `t-${portal}`, refreshToken: "r", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, portal);
      await connect("111");
      let portal = "111";
      const original = globalThis.fetch;
      const calls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const asked = new URL(input instanceof Request ? input.url : input);
        calls.push(asked.pathname);
        if (asked.pathname.startsWith("/oauth/v1/access-tokens/")) return Response.json({ hub_id: Number(portal) });
        if (asked.pathname === "/crm/v3/properties/contacts") return Response.json({ results: [{ name: "email" }, { name: "firstname" }] });
        throw new Error(`unexpected ${asked.pathname}`);
      }) as typeof fetch;
      try {
        await db.insert(suppressions).values({ workspaceId: u.workspaceId, email: "p0@acme.com" });
        const b = await book(u, ["Name", "Email"], [...people(104), ["Bad", "nope"], ["None", undefined]]);
        const push = (name: string, mapping: object[]) => b.add(name, { type: "action", operation: "push_to_crm", config: { provider: "hubspot", object: "contact", mapping } });
        const wrong = await push("Wrong", [{ crmField: "nope", ...ref(b, "Email") }]);
        expect((await previewRaw(u, b, wrong)).json().code).toBe("INVALID_CRM_MAPPING");
        expect(await db.select().from(workbookActionConfirmations).where(eq(workbookActionConfirmations.workbookId, b.id))).toEqual([]);

        const column = await push("Push", [{ crmField: "email", ...ref(b, "Email") }, { crmField: "firstname", ...ref(b, "Name") }]);
        const seen = await preview(u, b, column);
        expect(seen.confirmation).toMatchObject({ required: true, summary: "Push 103 contacts to HubSpot.", rows: 103, exact: true });
        expect(Object.fromEntries(seen.confirmation.skipped.map((s: any) => [s.code, s.rows]))).toEqual({ suppressed: 1, invalid_email: 1, needs_match_key: 1 });
        expect(calls.every((c) => c.startsWith("/oauth") || c.startsWith("/crm/v3/properties"))).toBe(true);

        portal = "222";
        await db.update(schema.crmConnections).set({ status: "connected" }).where(eq(schema.crmConnections.workspaceId, u.workspaceId));
        await saveHubSpotTokens(db, createHubSpotCredentialsStore(config), u.workspaceId, { accessToken: "t-new", refreshToken: "r", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, portal);
        expect(await code(startWith(u, b, column, seen))).toEqual([409, "PREVIEW_STALE"]);
        expect(await runs(b)).toEqual([]);
      } finally {
        globalThis.fetch = original;
      }
    });

    it("counts with the same contact rules that sending applies", async () => {
      const u = await user();
      const emails = ["listed@x.io", "silent@x.io", "bounced@x.io", "noconsent@x.io", "fine@x.io"];
      await db.insert(suppressions).values({ workspaceId: u.workspaceId, email: "listed@x.io" });
      for (const email of ["silent@x.io", "bounced@x.io"]) {
        const [contact] = await db.insert(schema.contacts).values({ workspaceId: u.workspaceId, firstName: "C", email }).returning();
        await db.insert(schema.contactChannels).values({ workspaceId: u.workspaceId, contactId: contact!.id, channel: "email", value: email, suppressed: email === "silent@x.io", bounceStatus: email === "bounced@x.io" ? "hard" : undefined });
      }
      for (const email of emails.filter((e) => e !== "noconsent@x.io")) await buildConsentService(db)!.record({ workspaceId: u.workspaceId, subjectType: "prospect", subjectId: email, type: "email", basis: "consent" });
      const people = emails.map((email, ref) => ({ ref, email: email.toUpperCase(), prospectId: email }));
      const together = await outreachBlocks(db, u.workspaceId, people);
      for (const person of people) {
        const one = await canContact(db, config, { workspaceId: u.workspaceId, email: person.email, prospectId: person.prospectId, purpose: "outreach", eligibility: false });
        expect(together.get(person.ref) ?? null, person.email).toBe(one.allowed ? null : one.reason);
      }
      expect([...together.values()].sort()).toEqual(["channel_suppressed", "hard_bounce", "no_consent", "suppressed"]);
    });

    it("counts a webhook's skipped rows over 100, and sends exactly the rows it said it would", async () => {
      const u = await user();
      await db.insert(suppressions).values([0, 1].map((i) => ({ workspaceId: u.workspaceId, email: `p${i}@acme.com` })));
      const b = await book(u, ["Name", "Email"], [...people(103), [undefined, undefined], [undefined, undefined]]);
      const column = await hook(b);
      const seen = await preview(u, b, column);
      expect(seen.rows).toMatchObject({ selected: 105, toRun: 101, waiting: 0 });
      expect(seen.confirmation).toMatchObject({ required: true, rows: 101, exact: true, summary: "Send 101 rows to the configured webhook." });
      expect(seen.confirmation.skipped.reduce((a: number, s: any) => a + s.rows, 0)).toBe(4);
      expect(seen.actionTarget).toBe(new URL(url).origin);
      // The confirmation is the backend's rule, whatever a client leaves out.
      expect(await code(startWith(u, b, column, seen, { confirmationToken: undefined }))).toEqual([422, "CONFIRMATION_REQUIRED"]);
      expect(received).toEqual([]);
      const done = await finish(u, await start(u, b, column));
      expect(done.counts).toMatchObject({ found: 101, skipped: 4, error: 0 });
      expect(received).toHaveLength(101);
    }, 60_000);

    it("says 'up to' while rows wait for another column, then sends them once that column is done", async () => {
      const u = await user();
      await db.insert(entitlements).values({ workspaceId: u.workspaceId, key: "limits.ai_actions_monthly", value: 500, source: "test" });
      const b = await book(u, ["Name", "Email"], people(101));
      const line = await b.add("Line", { type: "ai", config: { prompt: `Greet {{${b.col.Name}}}`, output: { type: "text" } } });
      const aiRun = await start(u, b, line);
      const column = await hook(b, ["Name", "Line"]);
      const seen = await preview(u, b, column);
      expect(seen.rows).toMatchObject({ selected: 101, toRun: 0, waiting: 101 });
      expect(seen.confirmation).toMatchObject({ required: true, rows: 101, exact: false, summary: "Send up to 101 rows to the configured webhook." });
      const runId = await start(u, b, column);
      await processRunChunk(engine(), u.workspaceId, runId);
      expect(received).toEqual([]);
      // A stand-in for the model only: the webhook sender doesn't use fetch.
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"answer":"Hello"}' } }] }), { status: 200 }));
      try {
        await finish(u, aiRun);
      } finally {
        vi.unstubAllGlobals();
      }
      await due(runId);
      const done = await finish(u, runId);
      expect(done.counts).toMatchObject({ found: 101, skipped: 0, error: 0 });
      expect(new Set(received.map((r) => r.body.rowId)).size).toBe(101);
      expect(received).toHaveLength(101);
      expect(received.every((r) => r.body.data.Line === "Hello")).toBe(true);
    }, 90_000);

    it("asks nothing of enrichment columns, however many rows", async () => {
      const u = await user();
      const b = await book(u, ["Name", "Domain"], Array.from({ length: 101 }, (_, i) => [`N${i}`, "acme.com"]));
      const column = await b.add("Phone", { type: "enrichment", operation: "find_phone", config: { inputs: { fullName: ref(b, "Name"), companyDomain: ref(b, "Domain") } } });
      expect(await preview(u, b, column)).not.toHaveProperty("confirmation");
    });
  });
});
