import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { resolveOrProvisionUser } from "@skout/auth";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";

const base = loadEnv();
const hasDatabase = Boolean(base.DATABASE_URL);

describe.skipIf(!hasDatabase)("COPS account deletion review routes", () => {
  const { db, sql } = createDb(base.DATABASE_URL!);
  const suffix = Math.random().toString(36).slice(2, 10);
  let app: Awaited<ReturnType<typeof buildApp>>;
  const OPS = `ad-cops-${suffix}@test.com`;
  const CUSTOMER_OWNER = `ad-cust-${suffix}@test.com`;
  const userIds: string[] = [];
  const workspaceIds: string[] = [];

  const call = (email: string, method: "GET" | "POST", path: string, body?: unknown, key: string | null = randomUUID()) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { "x-stub-user-email": email, "content-type": "application/json", ...(method !== "GET" && key ? { "idempotency-key": key } : {}) },
      ...(body !== undefined ? { payload: body as object } : {}),
    });

  async function addRole(email: string, roleKey: string, replace = false) {
    const [u] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
    const [m] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, u!.id));
    const [role] = await db.select({ id: schema.roles.id }).from(schema.roles).where(and(eq(schema.roles.key, roleKey), isNull(schema.roles.workspaceId)));
    if (replace) await db.delete(schema.workspaceMemberRoles).where(and(eq(schema.workspaceMemberRoles.workspaceId, m!.workspaceId), eq(schema.workspaceMemberRoles.userId, u!.id)));
    await db.insert(schema.workspaceMemberRoles).values({ workspaceId: m!.workspaceId, userId: u!.id, roleId: role!.id }).onConflictDoNothing();
  }

  async function user(over: Partial<typeof schema.users.$inferInsert> = {}) {
    const id = randomUUID();
    userIds.push(id);
    await db.insert(schema.users).values({ id, email: `ad-${id}@example.test`, fullName: "Person", status: "active", isActive: true, ...over });
    return id;
  }
  async function workspace(members: Array<{ userId: string; role: string; joinedAt?: Date }>) {
    const id = randomUUID();
    workspaceIds.push(id);
    await db.insert(schema.workspaces).values({ id, name: `AD WS ${id.slice(0, 6)}`, slug: `ad-${id}` });
    await db.insert(schema.workspaceMembers).values(members.map((m) => ({ workspaceId: id, ...m })));
    return id;
  }
  async function requestFor(userId: string, status: "pending_review" | "approved" | "needs_review" = "pending_review") {
    const [row] = await db
      .insert(schema.accountDeletionRequests)
      .values({ userId, requesterEmail: `ad-${userId}@example.test`, kind: "owner_review", status, ...(status === "approved" ? { plan: [], timing: "grace" as const, executeAfter: new Date(Date.now() + 86_400_000) } : {}) })
      .returning({ id: schema.accountDeletionRequests.id });
    return row!.id;
  }
  const getRow = async (id: string) => (await db.select().from(schema.accountDeletionRequests).where(eq(schema.accountDeletionRequests.id, id)))[0]!;
  const roleOf = async (ws: string, u: string) => (await db.select({ r: schema.workspaceMembers.role }).from(schema.workspaceMembers).where(and(eq(schema.workspaceMembers.workspaceId, ws), eq(schema.workspaceMembers.userId, u))))[0]?.r;
  const approve = (id: string, body: unknown) => call(OPS, "POST", `/cops/account-deletions/${id}/approve`, body);

  beforeAll(async () => {
    app = await buildApp({ ...base, CLERK_SECRET_KEY: undefined, LOG_LEVEL: "fatal", OPENSEARCH_URL: undefined, SMTP_HOST: undefined, RESEND_API_KEY: undefined });
    await call(OPS, "GET", "/me");
    await call(CUSTOMER_OWNER, "GET", "/me");
    await addRole(OPS, "owner", true);
    await addRole(OPS, "ops_access");
    await addRole(CUSTOMER_OWNER, "owner", true);
  });

  afterAll(async () => {
    await app.close();
    await db.delete(schema.accountDeletionRequests).where(inArray(schema.accountDeletionRequests.userId, userIds));
    await db.delete(schema.workspaces).where(inArray(schema.workspaces.id, workspaceIds));
    await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    await sql.end();
  });

  it("refuses a caller without accounts:delete or ops:access", async () => {
    const owner = await user();
    const id = await requestFor(owner);
    for (const email of [CUSTOMER_OWNER, `ad-nobody-${suffix}@test.com`]) {
      await call(email, "GET", "/me");
      for (const [method, path] of [
        ["GET", "/cops/account-deletions"],
        ["POST", `/cops/account-deletions/${id}/approve`],
        ["POST", `/cops/account-deletions/${id}/reject`],
        ["POST", `/cops/account-deletions/${id}/execute-now`],
      ] as const) {
        const res = await call(email, method, path, method === "GET" ? undefined : {});
        expect(res.statusCode, `${email} ${method} ${path}`).toBe(403);
      }
    }
    expect((await getRow(id)).status).toBe("pending_review");
  });

  it("lists a pending owner request with a suggested admin", async () => {
    const owner = await user();
    const member = await user();
    const admin = await user();
    const blockedAdmin = await user({ isBlocked: true });
    const ws = await workspace([
      { userId: owner, role: "owner", joinedAt: new Date("2025-01-01") },
      { userId: blockedAdmin, role: "admin", joinedAt: new Date("2025-01-02") },
      { userId: member, role: "member", joinedAt: new Date("2025-01-03") },
      { userId: admin, role: "admin", joinedAt: new Date("2025-01-04") },
    ]);
    const id = await requestFor(owner);
    const res = await call(OPS, "GET", "/cops/account-deletions");
    expect(res.statusCode).toBe(200);
    const row = (res.json().data as Array<{ id: string; ownedWorkspaces: Array<{ workspaceId: string; suggestedNewOwnerUserId: string | null; members: Array<{ userId: string; email: string; fullName: string; role: string; joinedAt: string }> }> }>).find((r) => r.id === id)!;
    expect(row).toMatchObject({ status: "pending_review", requesterEmail: `ad-${owner}@example.test` });
    const w = row.ownedWorkspaces.find((x) => x.workspaceId === ws)!;
    expect(w.suggestedNewOwnerUserId).toBe(admin);
    expect(w.members.map((m) => m.userId).sort()).toEqual([admin, blockedAdmin, member].sort());
    expect(w.members[0]).toMatchObject({ email: expect.any(String), role: expect.any(String), joinedAt: expect.any(String) });
    expect(Object.fromEntries(w.members.map((m) => [m.userId, (m as { active?: boolean }).active]))).toEqual({ [admin]: true, [blockedAdmin]: false, [member]: true });
  });

  it("default list hides closed requests, ?status= shows them", async () => {
    const owner = await user();
    const id = await requestFor(owner);
    await call(OPS, "POST", `/cops/account-deletions/${id}/reject`, { note: "no" });
    const open = await call(OPS, "GET", "/cops/account-deletions");
    expect((open.json().data as Array<{ id: string }>).some((r) => r.id === id)).toBe(false);
    const rejected = await call(OPS, "GET", "/cops/account-deletions?status=rejected");
    expect((rejected.json().data as Array<{ id: string }>).some((r) => r.id === id)).toBe(true);
  });

  it("approve transfers ownership now and schedules 14 days out", async () => {
    const owner = await user();
    const admin = await user();
    const ws = await workspace([{ userId: owner, role: "owner" }, { userId: admin, role: "admin" }]);
    const id = await requestFor(owner);
    const res = await approve(id, { plan: [{ workspaceId: ws, action: "transfer", newOwnerUserId: admin }], note: "ok", timing: "grace" });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("approved");
    expect(await roleOf(ws, admin)).toBe("owner");
    expect(await roleOf(ws, owner)).toBe("admin");
    const row = await getRow(id);
    expect(row).toMatchObject({ status: "approved", timing: "grace", decisionNote: "ok" });
    expect(row.decidedBy).not.toBeNull();
    const days = (row.executeAfter!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(13.99);
    expect(days).toBeLessThan(14.01);
    // The customer workspace records the transfer, ids only, with the operator as actor.
    const [ops] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, OPS));
    const audits = await db.select().from(schema.auditLogs)
      .where(and(eq(schema.auditLogs.workspaceId, ws), eq(schema.auditLogs.action, "team.ownership_transferred")));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: ops!.id, entityType: "workspace", entityId: ws });
    expect(audits[0]!.afterState).toEqual({ fromUserId: owner, toUserId: admin, requestId: id });
  });

  it("approve with a departed or inactive target is 409 and changes nothing", async () => {
    const owner = await user();
    const stranger = await user();
    const blocked = await user({ isBlocked: true });
    const ws = await workspace([{ userId: owner, role: "owner" }, { userId: blocked, role: "admin" }]);
    const id = await requestFor(owner);
    for (const target of [stranger, blocked, owner]) {
      const res = await approve(id, { plan: [{ workspaceId: ws, action: "transfer", newOwnerUserId: target }], timing: "grace" });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe("BUSINESS_STATE_CONFLICT");
    }
    expect(await roleOf(ws, owner)).toBe("owner");
    expect((await getRow(id)).status).toBe("pending_review");
  });

  it("approve with a plan that misses a workspace rolls back the transfers already valid", async () => {
    const owner = await user();
    const a = await user();
    const b = await user();
    const ws1 = await workspace([{ userId: owner, role: "owner" }, { userId: a, role: "admin" }]);
    await workspace([{ userId: owner, role: "owner" }, { userId: b, role: "admin" }]);
    const id = await requestFor(owner);
    const res = await approve(id, { plan: [{ workspaceId: ws1, action: "transfer", newOwnerUserId: a }], timing: "grace" });
    expect(res.statusCode).toBe(409);
    expect(await roleOf(ws1, owner)).toBe("owner");
    expect((await getRow(id)).status).toBe("pending_review");
  });

  it("approve without timing is 400", async () => {
    const owner = await user();
    const ws = await workspace([{ userId: owner, role: "owner" }]);
    const id = await requestFor(owner);
    const res = await approve(id, { plan: [{ workspaceId: ws, action: "delete_workspace" }] });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe("VALIDATION_FAILED");
  });

  it("approve with timing immediate deletes right away", async () => {
    const owner = await user();
    const ws = await workspace([{ userId: owner, role: "owner" }]);
    const id = await requestFor(owner);
    const res = await approve(id, { plan: [{ workspaceId: ws, action: "delete_workspace" }], timing: "immediate" });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("completed");
    const [u] = await db.select({ s: schema.users.status }).from(schema.users).where(eq(schema.users.id, owner));
    expect(u!.s).toBe("deleted");
    expect(await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, ws))).toHaveLength(0);
    expect((await getRow(id)).status).toBe("completed");
  });

  it("approve immediate that ends in needs_review says so and audits it", async () => {
    const owner = await user();
    const ws = await workspace([{ userId: owner, role: "owner" }]);
    const id = await requestFor(owner);
    // Make erasure fail for this one user only, so the run goes to needs_review.
    const fn = `ad_fail_${suffix}`;
    await sql.unsafe(`create function ${fn}() returns trigger language plpgsql as $$ begin raise exception 'erase blocked'; end $$`);
    await sql.unsafe(`create trigger ${fn} before update on users for each row when (old.id = '${owner}' and new.status = 'deleted') execute function ${fn}()`);
    try {
      const res = await approve(id, { plan: [{ workspaceId: ws, action: "delete_workspace" }], timing: "immediate" });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.status).toBe("needs_review");
    } finally {
      await sql.unsafe(`drop trigger if exists ${fn} on users`);
      await sql.unsafe(`drop function if exists ${fn}()`);
    }
    expect((await getRow(id)).status).toBe("needs_review");
    const audits = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId, id));
    expect(audits.map((a) => a.action).sort()).toEqual(["account_deletion.approved", "account_deletion.needs_review"]);
    const nr = audits.find((a) => a.action === "account_deletion.needs_review")!;
    expect(nr.afterState).toEqual({ userId: owner });
  });

  it("approve delete_workspace on a team workspace is 409", async () => {
    const owner = await user();
    const other = await user();
    const ws = await workspace([{ userId: owner, role: "owner" }, { userId: other, role: "member" }]);
    const id = await requestFor(owner);
    const res = await approve(id, { plan: [{ workspaceId: ws, action: "delete_workspace" }], timing: "grace" });
    expect(res.statusCode).toBe(409);
    expect((await getRow(id)).status).toBe("pending_review");
  });

  it("approve from a closed state is 409; from needs_review is allowed", async () => {
    const owner = await user();
    const ws = await workspace([{ userId: owner, role: "owner" }]);
    const id = await requestFor(owner, "needs_review");
    const body = { plan: [{ workspaceId: ws, action: "delete_workspace" }], timing: "grace" };
    expect((await approve(id, body)).statusCode).toBe(200);
    expect((await approve(id, body)).statusCode).toBe(409);
  });

  it("execute-now during grace completes; from a non-approved request is 409", async () => {
    const owner = await user();
    const ws = await workspace([{ userId: owner, role: "owner" }]);
    const id = await requestFor(owner);
    expect((await call(OPS, "POST", `/cops/account-deletions/${id}/execute-now`, {})).statusCode).toBe(409);
    await approve(id, { plan: [{ workspaceId: ws, action: "delete_workspace" }], timing: "grace" });
    const res = await call(OPS, "POST", `/cops/account-deletions/${id}/execute-now`, {});
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("completed");
    expect(await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, ws))).toHaveLength(0);
  });

  it("reject needs a note, works from approved, and leaves earlier transfers in place", async () => {
    const owner = await user();
    const admin = await user();
    const ws = await workspace([{ userId: owner, role: "owner" }, { userId: admin, role: "admin" }]);
    const id = await requestFor(owner);
    await approve(id, { plan: [{ workspaceId: ws, action: "transfer", newOwnerUserId: admin }], timing: "grace" });
    expect((await call(OPS, "POST", `/cops/account-deletions/${id}/reject`, { note: "  " })).statusCode).toBe(422);
    const res = await call(OPS, "POST", `/cops/account-deletions/${id}/reject`, { note: "Stop" });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("rejected");
    expect(await getRow(id)).toMatchObject({ status: "rejected", decisionNote: "Stop" });
    expect(await roleOf(ws, admin)).toBe("owner");
    expect((await call(OPS, "POST", `/cops/account-deletions/${id}/reject`, { note: "again" })).statusCode).toBe(409);
  });

  it("a duplicate plan entry is 422 VALIDATION_FAILED, as are a bad id and a bad ?status=", async () => {
    const owner = await user();
    const admin = await user();
    const ws = await workspace([{ userId: owner, role: "owner" }, { userId: admin, role: "admin" }]);
    const id = await requestFor(owner);
    const entry = { workspaceId: ws, action: "transfer", newOwnerUserId: admin };
    const dup = await approve(id, { plan: [entry, entry], timing: "grace" });
    expect(dup.statusCode).toBe(422);
    expect(dup.json().code).toBe("VALIDATION_FAILED");
    expect((await approve("not-a-uuid", { plan: [], timing: "grace" })).statusCode).toBe(422);
    expect((await call(OPS, "GET", "/cops/account-deletions?status=bogus")).statusCode).toBe(422);
    expect((await getRow(id)).status).toBe("pending_review");
  });

  it("execute-now that loses the race is 409 and writes no executed_now audit entry", async () => {
    const owner = await user();
    const ws = await workspace([{ userId: owner, role: "owner" }]);
    const id = await requestFor(owner);
    await approve(id, { plan: [{ workspaceId: ws, action: "delete_workspace" }], timing: "grace" });
    // Another transaction rejects it and holds the row lock: execute-now passes its pre-check (still
    // approved), blocks on the FOR UPDATE, and then sees the committed `rejected`.
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const rejector = db.transaction(async (tx) => {
      await tx.update(schema.accountDeletionRequests).set({ status: "rejected" }).where(eq(schema.accountDeletionRequests.id, id));
      locked();
      await hold;
    });
    await isLocked;
    const pendingCall = call(OPS, "POST", `/cops/account-deletions/${id}/execute-now`, {});
    await new Promise((r) => setTimeout(r, 500));
    release();
    await rejector;
    const res = await pendingCall;
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("BUSINESS_STATE_CONFLICT");
    const audits = await db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.entityId, id), eq(schema.auditLogs.action, "account_deletion.executed_now")));
    expect(audits).toHaveLength(0);
    expect(await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, ws))).toHaveLength(1);
  });
});
