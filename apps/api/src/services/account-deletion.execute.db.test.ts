import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { eraseUserAccountInTx } from "./account-erasure.service.js";
import { executeApprovedRequest, executeDueDeletions } from "./account-deletion.service.js";
import type { MailOptions } from "./mail.service.js";

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("account deletion execution", () => {
  const { db, sql } = createDb(url ?? "");
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  const requestIds: string[] = [];
  // Test rows live in the year 2000 and the sweep runs "as of" 2000-01-02, so it only ever sees them.
  const past = () => new Date("2000-01-01T00:00:00Z");
  const future = () => new Date("2000-01-03T00:00:00Z");
  const asOf = new Date("2000-01-02T00:00:00Z");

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
    const out = await executeDueDeletions(db, asOf, { notify: async (m) => void sent.push(m) });
    expect(out).toEqual({ completed: 1, needsReview: 0 });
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
    await executeDueDeletions(db, asOf, { notify: async () => {} });
    expect((await reqRow(id)).status).toBe("approved");
    expect((await userRow(u)).status).toBe("active");
  });

  it("skips cancelled requests", async () => {
    const u = await newUser();
    const id = await newRequest(u, { status: "cancelled" });
    await executeDueDeletions(db, asOf, { notify: async () => {} });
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

  it("an afterCommit failure leaves the request completed and the user erased", async () => {
    const u = await newUser();
    const id = await newRequest(u);
    const erase = async (d: never, userId: string, ctx: never) => {
      const r = await eraseUserAccountInTx(d, userId, ctx);
      return {
        result: r.result,
        afterCommit: async () => {
          throw new Error("redis down");
        },
      };
    };
    const out = await executeApprovedRequest(db, id, { actorId: null }, { notify: async () => {}, erase: erase as never });
    expect(out).toBe("completed");
    expect((await reqRow(id)).status).toBe("completed");
    expect((await userRow(u)).status).toBe("deleted");
  });

  it("a failure after erase work rolls the erasure back", async () => {
    const u = await newUser();
    const id = await newRequest(u);
    const erase = async (d: never, userId: string, ctx: never) => {
      await eraseUserAccountInTx(d, userId, ctx);
      throw new Error("late failure");
    };
    expect(await executeApprovedRequest(db, id, { actorId: null }, { notify: async () => {}, erase: erase as never })).toBe("needs_review");
    expect((await userRow(u)).status).toBe("active");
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
      return eraseUserAccountInTx(d, userId, ctx);
    });
    const out = await executeDueDeletions(db, asOf, { notify: async () => {}, erase: erase as never });
    expect(out).toEqual({ completed: 1, needsReview: 1 });
    expect((await reqRow(badId)).status).toBe("needs_review");
    expect((await reqRow(goodId)).status).toBe("completed");
  });
});
