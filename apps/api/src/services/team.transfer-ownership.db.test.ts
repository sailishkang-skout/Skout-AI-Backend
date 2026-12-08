import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { transferOwnership } from "./team.service.js";
import { teamRoutes } from "../routes/team.routes.js";

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("transferOwnership", () => {
  const { db, sql } = createDb(url ?? "");
  const wsId = randomUUID();
  const owner = randomUUID();
  const member = randomUUID();
  const outsider = randomUUID();
  const app = Fastify();
  let callerRole = "admin";

  async function reset() {
    await db.delete(schema.workspaceMembers).where(eq(schema.workspaceMembers.workspaceId, wsId));
    await db.insert(schema.workspaceMembers).values([
      { workspaceId: wsId, userId: owner, role: "owner" },
      { workspaceId: wsId, userId: member, role: "member" },
    ]);
  }
  async function roles() {
    const rows = await db.select({ userId: schema.workspaceMembers.userId, role: schema.workspaceMembers.role })
      .from(schema.workspaceMembers).where(eq(schema.workspaceMembers.workspaceId, wsId));
    return Object.fromEntries(rows.map((r) => [r.userId, r.role]));
  }
  async function rbacKeys(userId: string) {
    const rows = await db.select({ key: schema.roles.key }).from(schema.workspaceMemberRoles)
      .innerJoin(schema.roles, eq(schema.roles.id, schema.workspaceMemberRoles.roleId))
      .where(and(eq(schema.workspaceMemberRoles.workspaceId, wsId), eq(schema.workspaceMemberRoles.userId, userId),
        inArray(schema.roles.key, ["owner", "admin", "member"])));
    return rows.map((r) => r.key);
  }

  beforeAll(async () => {
    await db.insert(schema.users).values([owner, member, outsider].map((id) => ({ id, email: `t-${id}@example.test` })));
    await db.insert(schema.workspaces).values({ id: wsId, name: "Transfer WS", slug: `transfer-${wsId}` });
    await reset();
    app.decorate("db", db as never);
    app.decorateRequest("userId", undefined as never);
    app.decorateRequest("workspaceId", undefined as never);
    app.decorateRequest("role", undefined as never);
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { userId: owner, workspaceId: wsId, role: callerRole });
    });
    await app.register(teamRoutes);
  });
  afterAll(async () => {
    await app.close();
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, wsId));
    await db.delete(schema.users).where(inArray(schema.users.id, [owner, member, outsider]));
    await sql.end();
  });

  it("makes the target owner and the old owner admin", async () => {
    await reset();
    await transferOwnership(db, { workspaceId: wsId, fromUserId: owner, toUserId: member, actorId: owner });
    expect(await roles()).toEqual({ [owner]: "admin", [member]: "owner" });
    expect(await rbacKeys(owner)).toEqual(["admin"]);
    expect(await rbacKeys(member)).toEqual(["owner"]);
  });

  it("refuses a target outside the workspace", async () => {
    await reset();
    await expect(transferOwnership(db, { workspaceId: wsId, fromUserId: owner, toUserId: outsider, actorId: owner }))
      .rejects.toMatchObject({ statusCode: 404 });
    expect(await roles()).toEqual({ [owner]: "owner", [member]: "member" });
  });

  it("refuses self-transfer and a non-owner source", async () => {
    await reset();
    await expect(transferOwnership(db, { workspaceId: wsId, fromUserId: owner, toUserId: owner, actorId: owner }))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(transferOwnership(db, { workspaceId: wsId, fromUserId: member, toUserId: owner, actorId: owner }))
      .rejects.toMatchObject({ statusCode: 409 });
  });

  it("refuses a deactivated or blocked target", async () => {
    for (const change of [{ status: "deactivated" }, { isBlocked: true }]) {
      await reset();
      await db.update(schema.users).set(change).where(eq(schema.users.id, member));
      try {
        await expect(transferOwnership(db, { workspaceId: wsId, fromUserId: owner, toUserId: member, actorId: owner }))
          .rejects.toMatchObject({ statusCode: 409 });
        expect(await roles()).toEqual({ [owner]: "owner", [member]: "member" });
      } finally {
        await db.update(schema.users).set({ status: "active", isBlocked: false }).where(eq(schema.users.id, member));
      }
    }
  });

  it("refuses when the caller is not the owner", async () => {
    await reset();
    callerRole = "admin";
    const res = await app.inject({ method: "POST", url: "/team/transfer-ownership", payload: { toUserId: member } });
    expect(res.statusCode).toBe(403);
    expect(await roles()).toEqual({ [owner]: "owner", [member]: "member" });
  });
});
