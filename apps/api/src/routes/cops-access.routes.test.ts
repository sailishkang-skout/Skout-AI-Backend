import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { invalidateWorkspaceAccess, resolveOrProvisionUser, workbooksV2Access } from "@skout/auth";
import { mayWatch } from "../services/workbook-live.service.js";
import { PLAN_PRESETS } from "@skout/shared";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";

const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);

describe.skipIf(!hasDatabase)("COPS early access routes", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = Math.random().toString(36).slice(2, 10);
  let n = 0;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const OPS = `ea-cops-${suffix}@test.com`;
  const OUTSIDER = `ea-cops-out-${suffix}@test.com`;
  let opsWorkspaceId = "";

  const call = (email: string, method: "GET" | "POST" | "PUT", path: string, body?: unknown, key: string | null = randomUUID()) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { "x-stub-user-email": email, "content-type": "application/json", ...(method !== "GET" && key ? { "idempotency-key": key } : {}) },
      ...(body !== undefined ? { payload: body as object } : {}),
    });

  async function pending() {
    const email = `ea-cops-p-${suffix}-${++n}@test.com`;
    const r = await resolveOrProvisionUser(db, { provider: "password", subject: email, email, emailVerified: true, name: "Sam" }, undefined, undefined, undefined, {
      selfSignup: { method: "google" },
    });
    const [req] = await db.select().from(schema.accessRequests).where(eq(schema.accessRequests.workspaceId, r.workspaceId));
    return { email, ...r, requestId: req!.id };
  }

  async function setRole(email: string, roleKey: string) {
    const [u] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
    const [m] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, u!.id));
    const [role] = await db.select({ id: schema.roles.id }).from(schema.roles).where(and(eq(schema.roles.key, roleKey), isNull(schema.roles.workspaceId)));
    await db.delete(schema.workspaceMemberRoles).where(and(eq(schema.workspaceMemberRoles.workspaceId, m!.workspaceId), eq(schema.workspaceMemberRoles.userId, u!.id)));
    await db.insert(schema.workspaceMemberRoles).values({ workspaceId: m!.workspaceId, userId: u!.id, roleId: role!.id });
    return m!.workspaceId;
  }

  async function addRole(email: string, roleKey: string) {
    const [u] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
    const [m] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, u!.id));
    const [role] = await db.select({ id: schema.roles.id }).from(schema.roles).where(and(eq(schema.roles.key, roleKey), isNull(schema.roles.workspaceId)));
    await db.insert(schema.workspaceMemberRoles).values({ workspaceId: m!.workspaceId, userId: u!.id, roleId: role!.id }).onConflictDoNothing();
  }

  const approveBody = (over: Record<string, unknown> = {}) => ({ plan: "full", credits: 500, features: { ...PLAN_PRESETS.full.features }, ...over });

  beforeAll(async () => {
    // No mail provider: a test must never send real email (the invite send then reports not sent).
    app = await buildApp({
      ...base,
      CLERK_SECRET_KEY: undefined,
      LOG_LEVEL: "fatal",
      OPENSEARCH_URL: undefined,
      EARLY_ACCESS_GATE_ENABLED: "true",
      SMTP_HOST: undefined,
      RESEND_API_KEY: undefined,
    });
    await call(OPS, "GET", "/me");
    await call(OUTSIDER, "GET", "/me");
    opsWorkspaceId = await setRole(OPS, "owner");
    // Skout staff hold Ops access in the Skout workspace (COPS-15); credit changes require it (PAPI-093).
    await addRole(OPS, "ops_access");
    await setRole(OUTSIDER, "member");
  });

  afterAll(async () => {
    await app.close();
    await sql.end();
  });

  it("refuses a caller without access:manage", async () => {
    const p = await pending();
    for (const [method, path] of [
      ["GET", "/cops/access-requests"],
      ["POST", `/cops/access-requests/${p.requestId}/approve`],
      ["POST", `/cops/access-requests/${p.requestId}/reject`],
      ["GET", "/cops/workspaces"],
      ["PUT", `/cops/workspaces/${p.workspaceId}/features`],
    ] as const) {
      const res = await call(OUTSIDER, method, path, method === "GET" ? undefined : {});
      expect(res.statusCode, `${method} ${path}`).toBe(403);
    }
  });

  it("lists the pending request a self-signup created", async () => {
    const p = await pending();
    const res = await call(OPS, "GET", "/cops/access-requests?status=pending&limit=200");
    expect(res.statusCode).toBe(200);
    const row = (res.json().data as Array<{ id: string }>).find((r) => r.id === p.requestId);
    expect(row).toMatchObject({ email: p.email, signup_method: "google", status: "pending", workspace_status: "pending" });
  });

  it("approves once: same key replays, a new key conflicts", async () => {
    const p = await pending();
    const key = randomUUID();
    const first = await call(OPS, "POST", `/cops/access-requests/${p.requestId}/approve`, approveBody(), key);
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toMatchObject({ status: "approved", workspace_status: "invited", credits_granted: 500 });
    const replay = await call(OPS, "POST", `/cops/access-requests/${p.requestId}/approve`, approveBody(), key);
    expect(replay.statusCode).toBe(200);
    const again = await call(OPS, "POST", `/cops/access-requests/${p.requestId}/approve`, approveBody());
    expect(again.statusCode).toBe(409);
    const [bal] = await db.select().from(schema.creditBalances).where(eq(schema.creditBalances.workspaceId, p.workspaceId));
    expect(bal!.balance).toBe(500);
  });

  it("rejects a request", async () => {
    const p = await pending();
    const res = await call(OPS, "POST", `/cops/access-requests/${p.requestId}/reject`, { note: "later" });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: "rejected", workspace_status: "rejected", decision_note: "later" });
  });

  it("validates approve input", async () => {
    const p = await pending();
    const res = await call(OPS, "POST", `/cops/access-requests/${p.requestId}/approve`, approveBody({ credits: -1 }));
    expect(res.statusCode).toBe(422);
  });

  it("switching a feature off applies to the customer at once", async () => {
    const email = `ea-cops-cust-${suffix}@test.com`;
    await call(email, "GET", "/me");
    const [u] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
    const [m] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, u!.id));
    const before = await call(email, "GET", "/sequences");
    expect(before.statusCode).not.toBe(403);
    const put = await call(OPS, "PUT", `/cops/workspaces/${m!.workspaceId}/features`, { features: { sequences: false } });
    expect(put.statusCode).toBe(200);
    expect(put.json().data.features.sequences).toBe(false);
    const after = await call(email, "GET", "/sequences");
    expect(after.json()).toMatchObject({ code: "feature_disabled", feature: "sequences" });
  });

  it("COPS switches WORKBOOKS_V2 off for one workspace only, and on again, at once", async () => {
    const mine = `ea-cops-v2-${suffix}@test.com`;
    const theirs = `ea-cops-v2b-${suffix}@test.com`;
    const wsOf = async (email: string) => {
      await call(email, "GET", "/me");
      const [u] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
      const [m] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, u!.id));
      return m!.workspaceId;
    };
    const mineWs = await wsOf(mine);
    await wsOf(theirs);
    // The open beta: both have it before anyone switches anything.
    expect((await call(mine, "GET", "/workbooks-v2/status")).statusCode).toBe(200);

    const off = await call(OPS, "PUT", `/cops/workspaces/${mineWs}/features`, { features: { workbooks_v2: false } });
    expect(off.statusCode).toBe(200);
    expect(off.json().data.features.workbooks_v2).toBe(false);
    expect((await call(mine, "GET", "/workbooks-v2/status")).statusCode).toBe(403);
    expect((await call(theirs, "GET", "/workbooks-v2/status")).statusCode).toBe(200);

    const on = await call(OPS, "PUT", `/cops/workspaces/${mineWs}/features`, { features: { workbooks_v2: true } });
    expect(on.json().data.features.workbooks_v2).toBe(true);
    expect((await call(mine, "GET", "/workbooks-v2/status")).statusCode).toBe(200);
  });

  it("refuses to switch WORKBOOKS_V2 on where it would leave a workspace unable to run old or new workbooks", async () => {
    const email = `ea-cops-strand-${suffix}@test.com`;
    await call(email, "GET", "/me");
    const [u] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
    const [m] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, u!.id));
    await db.insert(schema.enrichmentWorkbooks).values({ workspaceId: m!.workspaceId, name: "Old", fields: ["email"] });
    // As in production, where there are no credit reservations for runs yet.
    const nodeEnv = app.config.NODE_ENV;
    app.config.NODE_ENV = "production";
    try {
      const path = `/cops/workspaces/${m!.workspaceId}/features`;
      const refused = await call(OPS, "PUT", path, { features: { workbooks_v2: true } });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.body).toContain("unable to run either");
      // Refused means not granted: it keeps only what the open beta gives, which archives nothing.
      expect(await workbooksV2Access(db, m!.workspaceId)).toBe("beta");
      expect((await call(OPS, "PUT", path, { features: { sequences: true } })).statusCode).toBe(200);
      const accepted = await call(OPS, "PUT", path, { features: { workbooks_v2: true }, accept_old_workbooks_read_only: true });
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect((await call(OPS, "PUT", path, { features: { workbooks_v2: false } })).statusCode).toBe(200);
    } finally {
      app.config.NODE_ENV = nodeEnv;
    }
  });

  it("gives every workspace WORKBOOKS_V2 in the open beta, leaving old workbooks as they were", async () => {
    const make = async (name: string) => {
      const email = `ea-cops-open-${suffix}-${name}@test.com`;
      await call(email, "GET", "/me");
      const [u] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
      const [m] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, u!.id));
      await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, m!.workspaceId));
      const [old] = await db.insert(schema.enrichmentWorkbooks).values({ workspaceId: m!.workspaceId, name: "Old", fields: ["email"] }).returning();
      invalidateWorkspaceAccess(m!.workspaceId);
      return { email, userId: u!.id, workspaceId: m!.workspaceId, old: old!.id };
    };
    const never = await make("never");
    const refused = await make("refused");
    await db.insert(schema.entitlements).values({ workspaceId: refused.workspaceId, key: "feature.workbooks_v2", value: false, source: "test" });
    const status = async (who: { email: string }) => (await call(who.email, "GET", "/workbooks-v2/status")).statusCode;
    const access = async (who: { email: string }) => (await call(who.email, "GET", "/access-request")).json().data;
    const rename = (who: { email: string; old: string }) => app.inject({ method: "PATCH", url: `/api/v1/workbooks/${who.old}`, headers: { "x-stub-user-email": who.email }, payload: { name: "Renamed" } });
    const nodeEnv = app.config.NODE_ENV;
    try {
      for (const who of [never, refused]) {
        invalidateWorkspaceAccess(who.workspaceId);
        expect(await status(who)).toBe(200);
        expect(await access(who)).toMatchObject({ features: { workbooks_v2: true }, legacyWorkbooksArchived: false, workbookRunsAvailable: true });
        expect(await mayWatch(db, who.workspaceId, who.userId)).toBe(true);
        const renamed = await rename(who);
        expect(renamed.statusCode, renamed.body).toBe(200);
        expect((await call(who.email, "GET", "/workbooks-v2/archive")).json().total).toBe(0);
      }
      // Having V2 through the beta doesn't lift the guard against locking old workbooks where runs can't start.
      app.config.NODE_ENV = "production";
      expect(await access(never)).toMatchObject({ workbookRunsAvailable: false });
      const path = `/cops/workspaces/${never.workspaceId}/features`;
      const guarded = await call(OPS, "PUT", path, { features: { workbooks_v2: true } });
      expect(guarded.statusCode, guarded.body).toBe(409);
      app.config.NODE_ENV = nodeEnv;
      // A workspace granted V2 itself is archived, as before.
      expect((await call(OPS, "PUT", path, { features: { workbooks_v2: true }, accept_old_workbooks_read_only: true })).statusCode).toBe(200);
      expect(await access(never)).toMatchObject({ legacyWorkbooksArchived: true });
      expect((await rename(never)).statusCode).toBe(409);
    } finally {
      app.config.NODE_ENV = nodeEnv;
      for (const who of [never, refused]) invalidateWorkspaceAccess(who.workspaceId);
    }
  });

  it("can take the open beta from one workspace, which also stops what it has under way", async () => {
    const email = `ea-cops-block-${suffix}@test.com`;
    await call(email, "GET", "/me");
    const [u] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
    const [m] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, u!.id));
    const workspaceId = m!.workspaceId;
    await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, workspaceId));
    const path = `/cops/workspaces/${workspaceId}/features`;
    const status = async () => (await call(email, "GET", "/workbooks-v2/status")).statusCode;
    const limit = async () => (await call(email, "POST", "/workbooks-v2", { name: "Limit" })).json().data.rowLimit;
    expect(await status()).toBe(200);
    // Through the beta alone, a workbook still holds the full 100,000 rows (PRD decision D9).
    expect(await limit()).toBe(100_000);

    // The rollback in the runbook: switching it off takes the beta away too, at once, here and in running work.
    expect((await call(OPS, "PUT", path, { features: { workbooks_v2: false } })).json().data.features.workbooks_v2).toBe(false);
    expect(await status()).toBe(403);
    expect(await mayWatch(db, workspaceId, u!.id)).toBe(false);

    expect((await call(OPS, "PUT", path, { features: {}, block_workbooks_v2_beta: false })).json().data.features.workbooks_v2).toBe(true);
    expect(await status()).toBe(200);
    expect((await call(OPS, "PUT", path, { features: {}, block_workbooks_v2_beta: true })).json().data.features.workbooks_v2).toBe(false);

    // Saving every switch back, with V2 shown as on, grants nothing.
    expect((await call(OPS, "PUT", path, { features: {}, block_workbooks_v2_beta: false })).statusCode).toBe(200);
    expect((await call(OPS, "PUT", path, { features: { workbooks_v2: true, sequences: false } })).statusCode).toBe(200);
    expect(await workbooksV2Access(db, workspaceId)).toBe("beta");
    // Nor does saving them all lift a block.
    await call(OPS, "PUT", path, { features: { workbooks_v2: false } });
    await call(OPS, "PUT", path, { features: { workbooks_v2: false, sequences: true } });
    expect(await workbooksV2Access(db, workspaceId)).toBeNull();

    // Granted by itself: the same limit. How a workspace came to have V2 does not change what a workbook holds.
    expect((await call(OPS, "PUT", path, { features: { workbooks_v2: true } })).statusCode).toBe(200);
    expect(await limit()).toBe(100_000);
  });

  it("approving with the original twelve keys still works and grants no WORKBOOKS_V2 of its own", async () => {
    const p = await pending();
    const { workbooks_v2: _omit, ...twelve } = PLAN_PRESETS.full.features;
    const res = await call(OPS, "POST", `/cops/access-requests/${p.requestId}/approve`, approveBody({ features: twelve }));
    expect(res.statusCode).toBe(200);
    const detail = await call(OPS, "GET", `/cops/workspaces/${p.workspaceId}`);
    // It has V2 as every workspace does, through the open beta, which a grant would turn into archiving.
    expect(detail.json().data.features.workbooks_v2).toBe(true);
    expect(await workbooksV2Access(db, p.workspaceId)).toBe("beta");
    expect(detail.json().data.features.sequences).toBe(true);
  });

  it("sets the plan and grants or removes credits", async () => {
    const p = await pending();
    const plan = await call(OPS, "PUT", `/cops/workspaces/${p.workspaceId}/plan`, { plan: "multichannel" });
    expect(plan.json().data.plan_code).toBe("multichannel");
    const grant = await call(OPS, "POST", `/cops/workspaces/${p.workspaceId}/credits`, { amount: 300, reason: "pilot" });
    expect(grant.statusCode).toBe(201);
    expect(grant.json().data.credit_balance).toBe(300);
    const zero = await call(OPS, "POST", `/cops/workspaces/${p.workspaceId}/credits`, { amount: 0, reason: "x" });
    expect(zero.statusCode).toBe(422);
    const tooMuch = await call(OPS, "POST", `/cops/workspaces/${p.workspaceId}/credits`, { amount: -1000, reason: "x" });
    expect(tooMuch.statusCode).toBe(409);
  });

  it("PAPI-093: credit changes are ledger rows (grant / adjustment) with the reason, plus an audit entry", async () => {
    const p = await pending();
    const add = await call(OPS, "POST", `/cops/workspaces/${p.workspaceId}/credits`, { amount: 250, reason: "API pilot" });
    expect(add.statusCode).toBe(201);
    const remove = await call(OPS, "POST", `/cops/workspaces/${p.workspaceId}/credits`, { amount: -50, reason: "Refund for duplicate charge" });
    expect(remove.statusCode).toBe(201);
    expect(remove.json().data.credit_balance).toBe(200);
    const rows = await db
      .select({ amount: schema.creditTransactions.amount, kind: schema.creditTransactions.kind, reason: schema.creditTransactions.reason })
      .from(schema.creditTransactions)
      .where(eq(schema.creditTransactions.workspaceId, p.workspaceId));
    expect(rows).toEqual(expect.arrayContaining([
      { amount: 250, kind: "grant", reason: "API pilot" },
      { amount: -50, kind: "adjustment", reason: "Refund for duplicate charge" },
    ]));
    expect((await call(OPS, "POST", `/cops/workspaces/${p.workspaceId}/credits`, { amount: 10, reason: " " })).statusCode).toBe(422);
  });

  it("PAPI-093: a customer Owner can't change credits, even their own (they hold credits:adjust but not Skout Ops access)", async () => {
    const p = await pending();
    const res = await call(p.email, "POST", `/cops/workspaces/${p.workspaceId}/credits`, { amount: 1000, reason: "free money" });
    expect(res.statusCode).toBe(403);
    const [wallet] = await db.select({ balance: schema.creditBalances.balance }).from(schema.creditBalances).where(eq(schema.creditBalances.workspaceId, p.workspaceId));
    expect(wallet?.balance ?? 0).toBe(0);
  });

  it("lists workspaces without the caller's own", async () => {
    const res = await call(OPS, "GET", "/cops/workspaces?limit=200");
    expect(res.statusCode).toBe(200);
    expect((res.json().data as Array<{ id: string }>).some((w) => w.id === opsWorkspaceId)).toBe(false);
  });
});
