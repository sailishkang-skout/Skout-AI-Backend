import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { executeApprovedRequest, executeDueDeletions } from "./account-deletion.service.js";
import type { MailOptions } from "./mail.service.js";

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("account deletion execution", () => {
  const { db, sql } = createDb(url ?? "");
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  const requestIds: string[] = [];
  const past = () => new Date(Date.now() - 60_000);
  const future = () => new Date(Date.now() + 86_400_000);

  async function newUser() {
    const id = randomUUID();
    userIds.push(id);
    await db.insert(schema.users).values({ id, email: `exec-${id}@example.test`, fullName: "Exec", status: "active", isActive: true });
    return id;
  }
  async function newWorkspace(members: Array<{ userId: string; role: string }>) {
    const id = randomUUID();
    workspaceIds.push(id);
    await db.insert(schema.workspaces).values({ id, name: `Exec WS ${id.slice(0, 6)}`, slug: `exec-${id}` });
    await db.insert(schema.workspaceMembers).values(members.map((m) => ({ workspaceId: id, ...m })));
    return id;
  }
  async function newRequest(
    userId: string,
    o: { status?: "approved" | "cancelled" | "pending_review"; executeAfter?: Date | null; plan?: schema.AccountDeletionPlanEntry[] } = {}
  ) {
    const [row] = await db
      .insert(schema.accountDeletionRequests)
      .values({
        userId,
        requesterEmail: `exec-${userId}@example.test`,
        kind: "owner_review",
        status: o.status ?? "approved",
        plan: o.plan ?? [],
        executeAfter: o.executeAfter === undefined ? past() : o.executeAfter,
      })
      .returning({ id: schema.accountDeletionRequests.id });
    requestIds.push(row!.id);
    return row!.id;
  }
  async function reqRow(id: string) {
    const [r] = await db.select().from(schema.accountDeletionRequests).where(eq(schema.accountDeletionRequests.id, id));
    return r!;
  }
  async function userRow(id: string) {
    const [u] = await db.select().from(schema.users).where(eq(schema.users.id, id));
    return u!;
  }
  async function wsExists(id: string) {
    const rows = await db.select({ id: schema.workspaces.id }).from(schema.workspaces).where(eq(schema.workspaces.id, id));
    return rows.length > 0;
  }

  afterAll(async () => {
    if (requestIds.length) await db.delete(schema.accountDeletionRequests).where(inArray(schema.accountDeletionRequests.id, requestIds));
    if (workspaceIds.length) {
      await db.delete(schema.workspaceMembers).where(inArray(schema.workspaceMembers.workspaceId, workspaceIds));
      await db.delete(schema.workspaces).where(inArray(schema.workspaces.id, workspaceIds));
    }
    if (userIds.length) await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    await sql.end();
  });

  it("executes a due approved request and mails the real address", async () => {
    const u = await newUser();
    const email = (await userRow(u)).email;
    const ws = await newWorkspace([{ userId: u, role: "owner" }]);
    const id = await newRequest(u, { plan: [{ workspaceId: ws, action: "delete_workspace" }] });
    const sent: MailOptions[] = [];
    const out = await executeDueDeletions(db, new Date(), { notify: async (m) => void sent.push(m) });
    expect(out.completed).toBeGreaterThanOrEqual(1);
    const r = await reqRow(id);
    expect(r.status).toBe("completed");
    expect(r.completedAt).not.toBeNull();
    expect((await userRow(u)).status).toBe("deleted");
    expect(await wsExists(ws)).toBe(false);
    expect(sent.some((m) => m.to === email)).toBe(true);
  });

  it("skips a request not yet due", async () => {
    const u = await newUser();
    const id = await newRequest(u, { executeAfter: future() });
    await executeDueDeletions(db, new Date(), { notify: async () => {} });
    expect((await reqRow(id)).status).toBe("approved");
    expect((await userRow(u)).status).toBe("active");
  });

  it("skips cancelled requests", async () => {
    const u = await newUser();
    const id = await newRequest(u, { status: "cancelled" });
    await executeDueDeletions(db, new Date(), { notify: async () => {} });
    expect((await reqRow(id)).status).toBe("cancelled");
    expect((await userRow(u)).status).toBe("active");
  });

  it("moves to needs_review when someone joined the solo workspace during grace", async () => {
    const u = await newUser();
    const other = await newUser();
    const ws = await newWorkspace([{ userId: u, role: "owner" }, { userId: other, role: "member" }]);
    const id = await newRequest(u, { plan: [{ workspaceId: ws, action: "delete_workspace" }] });
    const notify = vi.fn(async () => {});
    expect(await executeApprovedRequest(db, id, { actorId: null }, { notify })).toBe("needs_review");
    expect((await reqRow(id)).status).toBe("needs_review");
    expect(await wsExists(ws)).toBe(true);
    expect((await userRow(u)).status).toBe("active");
    expect(notify).not.toHaveBeenCalled();
  });

  it("moves to needs_review when a solo workspace is not covered by the plan", async () => {
    const u = await newUser();
    const ws = await newWorkspace([{ userId: u, role: "owner" }]);
    const id = await newRequest(u, { plan: [] });
    expect(await executeApprovedRequest(db, id, { actorId: null }, { notify: async () => {} })).toBe("needs_review");
    expect(await wsExists(ws)).toBe(true);
    expect((await userRow(u)).status).toBe("active");
  });

  it("moves to needs_review (no mail) when erasure throws", async () => {
    const u = await newUser();
    const id = await newRequest(u);
    const notify = vi.fn(async () => {});
    const erase = vi.fn(async () => {
      throw new Error("boom");
    });
    expect(await executeApprovedRequest(db, id, { actorId: null }, { notify, erase })).toBe("needs_review");
    expect((await reqRow(id)).status).toBe("needs_review");
    expect(notify).not.toHaveBeenCalled();
  });

  it("returns a non-approved request's status without changing it", async () => {
    const u = await newUser();
    const id = await newRequest(u, { status: "pending_review", executeAfter: null });
    expect(await executeApprovedRequest(db, id, { actorId: "x" }, { notify: async () => {} })).toBe("pending_review");
    expect((await reqRow(id)).status).toBe("pending_review");
    expect((await userRow(u)).status).toBe("active");
  });

  it("a mail failure does not undo a completed deletion", async () => {
    const u = await newUser();
    const id = await newRequest(u);
    const out = await executeApprovedRequest(db, id, { actorId: null }, {
      notify: async () => {
        throw new Error("smtp down");
      },
    });
    expect(out).toBe("completed");
    expect((await userRow(u)).status).toBe("deleted");
  });

  it("two concurrent executions erase once", async () => {
    const u = await newUser();
    const id = await newRequest(u);
    const notify = vi.fn(async () => {});
    const results = await Promise.all([
      executeApprovedRequest(db, id, { actorId: null }, { notify }),
      executeApprovedRequest(db, id, { actorId: null }, { notify }),
    ]);
    expect(results.sort()).toEqual(["completed", "completed"]);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("one failing request does not stop the others", async () => {
    const bad = await newUser();
    const good = await newUser();
    const badId = await newRequest(bad);
    const goodId = await newRequest(good);
    const erase = vi.fn(async (d: never, userId: string, ctx: never) => {
      if (userId === bad) throw new Error("boom");
      return (await import("./account-erasure.service.js")).eraseUserAccount(d, userId, ctx);
    });
    await executeDueDeletions(db, new Date(), { notify: async () => {}, erase: erase as never });
    expect((await reqRow(badId)).status).toBe("needs_review");
    expect((await reqRow(goodId)).status).toBe("completed");
  });
});
