import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { requestDeletion } from "../services/account-deletion.service.js";
import { eraseUserAccount } from "../services/account-erasure.service.js";

const sent = vi.hoisted(() => [] as Array<{ to: string; subject: string }>);
vi.mock("../services/mail.service.js", async (orig) => ({
  ...(await orig<typeof import("../services/mail.service.js")>()),
  sendMail: vi.fn(async (_c: unknown, m: { to: string; subject: string }) => {
    sent.push(m);
    return { sent: true };
  }),
}));

const { accountDeletionRoutes } = await import("./account-deletion.routes.js");
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("account deletion routes", () => {
  const { db, sql } = createDb(url ?? "");
  const app = Fastify();
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  let caller: string | undefined;

  async function user() {
    const id = randomUUID();
    userIds.push(id);
    await db.insert(schema.users).values({ id, email: `del-${id}@example.test`, fullName: "Del Me", status: "active", isActive: true });
    return id;
  }
  async function workspace(members: Array<{ userId: string; role: string }>) {
    const id = randomUUID();
    workspaceIds.push(id);
    await db.insert(schema.workspaces).values({ id, name: `Del WS ${id.slice(0, 6)}`, slug: `del-${id}` });
    await db.insert(schema.workspaceMembers).values(members.map((m) => ({ workspaceId: id, ...m })));
    return id;
  }
  const post = (payload: Record<string, unknown>, as: string) => {
    caller = as;
    return app.inject({ method: "POST", url: "/me/account-deletion", payload });
  };
  const rows = (userId: string) => db.select().from(schema.accountDeletionRequests).where(eq(schema.accountDeletionRequests.userId, userId));
  const status = async (userId: string) => (await db.select({ s: schema.users.status }).from(schema.users).where(eq(schema.users.id, userId)))[0]?.s;

  beforeAll(async () => {
    await app.register(cookie);
    app.decorate("db", db as never);
    app.decorate("config", {} as never);
    app.decorateRequest("userId", undefined as never);
    app.addHook("onRequest", async (request) => {
      (request as { userId?: string }).userId = caller;
    });
    await app.register(accountDeletionRoutes);
  });
  afterAll(async () => {
    await app.close();
    await db.delete(schema.accountDeletionRequests).where(inArray(schema.accountDeletionRequests.userId, userIds));
    await db.delete(schema.workspaces).where(inArray(schema.workspaces.id, workspaceIds));
    await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    await sql.end();
  });

  it("member deletes immediately and is emailed at the real address", async () => {
    const owner = await user();
    const me = await user();
    await workspace([{ userId: owner, role: "owner" }, { userId: me, role: "member" }]);
    const email = `del-${me}@example.test`;
    const res = await post({ confirm: "DELETE" }, me);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ status: "completed" });
    const cleared = ([] as string[]).concat(res.headers["set-cookie"] ?? []).join(";");
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
    expect(await status(me)).toBe("deleted");
    expect(sent.some((m) => m.to === email)).toBe(true);
    const [row] = await rows(me);
    expect(row?.status).toBe("completed");
    expect(row?.completedAt).not.toBeNull();
    expect(row?.requesterEmail).not.toBe(email);
  });

  it("admin deletes immediately", async () => {
    const owner = await user();
    const me = await user();
    await workspace([{ userId: owner, role: "owner" }, { userId: me, role: "admin" }]);
    const res = await post({ confirm: "DELETE", reason: "leaving" }, me);
    expect(res.statusCode).toBe(200);
    expect(await status(me)).toBe("deleted");
  });

  it("owner goes to review", async () => {
    const me = await user();
    await workspace([{ userId: me, role: "owner" }]);
    const res = await post({ confirm: "DELETE" }, me);
    expect(res.statusCode).toBe(202);
    const [row] = await rows(me);
    expect(row).toMatchObject({ status: "pending_review", kind: "owner_review", id: res.json().data.id });
    expect(row?.ownedWorkspaces).toHaveLength(1);
    expect(await status(me)).toBe("active");
    caller = me;
    const st = (await app.inject({ method: "GET", url: "/me/account-deletion" })).json().data;
    expect(st.mode).toBe("owner_review");
    expect(st.openRequest).toMatchObject({ id: row?.id, status: "pending_review", executeAfter: null });
  });

  it("second owner submit returns the same request", async () => {
    const me = await user();
    await workspace([{ userId: me, role: "owner" }]);
    const [a, b] = await Promise.all([post({ confirm: "DELETE" }, me), post({ confirm: "DELETE" }, me)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 202]);
    expect(a.json().data.id).toBe(b.json().data.id);
    expect(await rows(me)).toHaveLength(1);
  });

  it("wrong confirm text is rejected and nothing is deleted", async () => {
    const me = await user();
    for (const confirm of ["delete", "", undefined]) {
      expect((await post({ confirm }, me)).statusCode).toBe(400);
    }
    expect((await post({ confirm: "DELETE", reason: "x".repeat(1001) }, me)).statusCode).toBe(400);
    expect(await status(me)).toBe("active");
  });

  it("cancel during review, then a new request is allowed", async () => {
    const me = await user();
    await workspace([{ userId: me, role: "owner" }]);
    caller = me;
    expect((await app.inject({ method: "POST", url: "/me/account-deletion/cancel" })).statusCode).toBe(404);
    const first = (await post({ confirm: "DELETE" }, me)).json().data.id;
    const res = await app.inject({ method: "POST", url: "/me/account-deletion/cancel" });
    expect(res.statusCode).toBe(200);
    const all = await rows(me);
    expect(all[0]).toMatchObject({ status: "cancelled" });
    expect(all[0]?.cancelledAt).not.toBeNull();
    const again = await post({ confirm: "DELETE" }, me);
    expect(again.statusCode).toBe(202);
    expect(again.json().data.id).not.toBe(first);
  });

  it("a needs_review request is shown, returned on a repeat submit, and cancellable", async () => {
    const me = await user();
    await workspace([{ userId: me, role: "owner" }]);
    const [nr] = await db
      .insert(schema.accountDeletionRequests)
      .values({ userId: me, requesterEmail: `del-${me}@example.test`, kind: "owner_review", status: "needs_review" })
      .returning({ id: schema.accountDeletionRequests.id });
    caller = me;
    const st = (await app.inject({ method: "GET", url: "/me/account-deletion" })).json().data;
    expect(st.openRequest).toMatchObject({ id: nr!.id, status: "needs_review" });
    const again = await post({ confirm: "DELETE" }, me);
    expect(again.statusCode).toBe(200);
    expect(again.json().data).toEqual({ status: "needs_review", id: nr!.id });
    expect(await rows(me)).toHaveLength(1);
    caller = me;
    expect((await app.inject({ method: "POST", url: "/me/account-deletion/cancel" })).statusCode).toBe(200);
    expect((await rows(me))[0]).toMatchObject({ status: "cancelled" });
  });

  it("a non-owner with an open request gets it back instead of being erased", async () => {
    // e.g. an owner whose grace-period approval already handed their workspace to a teammate
    const owner = await user();
    const me = await user();
    await workspace([{ userId: owner, role: "owner" }, { userId: me, role: "admin" }]);
    const [open] = await db
      .insert(schema.accountDeletionRequests)
      .values({ userId: me, requesterEmail: `del-${me}@example.test`, kind: "owner_review", status: "approved", executeAfter: new Date(Date.now() + 86_400_000) })
      .returning({ id: schema.accountDeletionRequests.id });
    const res = await post({ confirm: "DELETE" }, me);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ status: "approved", id: open!.id });
    expect(await status(me)).toBe("active");
    expect(await rows(me)).toHaveLength(1);
  });

  it("a user who became an owner after the check goes to review, leaving no completed row", async () => {
    const me = await user();
    await workspace([{ userId: me, role: "owner" }]);
    const res = await requestDeletion(db, me, {}, { ownedWorkspaces: async () => [] });
    expect(res).toMatchObject({ outcome: "pending_review", created: true });
    const all = await rows(me);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ kind: "owner_review", status: "pending_review" });
    expect(await status(me)).toBe("active");
  });

  it("a failed erase leaves no completed row and the user active", async () => {
    const me = await user();
    await expect(
      requestDeletion(db, me, {}, { erase: async () => { throw new Error("boom"); } })
    ).rejects.toThrow("boom");
    expect(await rows(me)).toHaveLength(0);
    expect(await status(me)).toBe("active");
    // and the real erase still works afterwards
    expect((await requestDeletion(db, me, {}, { erase: eraseUserAccount })).outcome).toBe("completed");
  });

  it("requires a signed-in user", async () => {
    caller = undefined;
    expect((await app.inject({ method: "GET", url: "/me/account-deletion" })).statusCode).toBe(401);
  });
});
