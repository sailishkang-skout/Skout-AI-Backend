import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { approvalRoutes } from "./approvals.routes.js";
import { autonomyRoutes } from "./autonomy.routes.js";
import { createWorkspaceToolRunner } from "../services/ai-workspace-tools.service.js";
import { classifyAndRecord } from "../services/policy-gateway.service.js";

/** Phase C — the approvals inbox and the autonomy settings, through their routes, on Postgres. */
const config = { ...loadEnv(), RBAC_ENFORCEMENT_ENABLED: false };
const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");

describe("approval inbox and autonomy routes", () => {
  let ws: string;
  let owner: string;
  let member: string;
  let app: FastifyInstance;
  let as: { userId: string; role: string };

  beforeAll(async () => {
    const [w] = await db.insert(schema.workspaces).values({ name: `Inbox ${Date.now()}`, slug: `inbox-${Date.now()}` }).returning();
    ws = w!.id;
    const [o] = await db.insert(schema.users).values({ email: `owner-${Date.now()}@example.test` }).returning();
    const [m] = await db.insert(schema.users).values({ email: `member-${Date.now()}@example.test` }).returning();
    owner = o!.id;
    member = m!.id;
    app = Fastify();
    app.decorate("db", db);
    app.decorate("config", config);
    app.addHook("onRequest", async (req) => {
      Object.assign(req, { workspaceId: ws, userId: as.userId, role: as.role });
    });
    await app.register(approvalRoutes);
    await app.register(autonomyRoutes);
  });

  afterAll(async () => {
    await app.close();
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await db.delete(schema.users).where(eq(schema.users.id, owner));
    await db.delete(schema.users).where(eq(schema.users.id, member));
    await sql.end();
  });

  it("lists a Copilot action waiting for its owner and runs it when approved from the inbox", async () => {
    const runner = createWorkspaceToolRunner(db, config, ws, false, "skout", member);
    await runner.run("create_outbound_sequence", {
      name: "From the inbox",
      steps: [
        { stepType: "email", delayDays: 0, subject: "a", bodyTemplate: "<p>a</p>" },
        { stepType: "email", delayDays: 1, subject: "b", bodyTemplate: "<p>b</p>" },
      ],
    });
    const id = runner.getPendingToolPreview()!.previewId!;

    as = { userId: member, role: "member" };
    const inbox = (await app.inject({ method: "GET", url: "/approval-inbox" })).json().data;
    expect(inbox.requests.map((r: { id: string }) => r.id)).toContain(id);
    expect(inbox.views.map((v: { kind: string }) => v.kind)).toEqual(["ai_draft", "workflow_step", "plan", "reply_branch"]);

    as = { userId: owner, role: "owner" };
    expect((await app.inject({ method: "GET", url: "/approval-inbox" })).json().data.requests.map((r: { id: string }) => r.id)).not.toContain(id);

    as = { userId: member, role: "member" };
    const approved = await app.inject({ method: "POST", url: `/approval-requests/${id}/approve`, payload: {} });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json().data.status).toBe("executed");
    expect((await app.inject({ method: "POST", url: `/approval-requests/${id}/approve`, payload: {} })).statusCode).toBeGreaterThanOrEqual(400);
  });

  it("only owners and admins change autonomy, with a reason, and the level reaches the Policy Gateway", async () => {
    as = { userId: member, role: "member" };
    expect((await app.inject({ method: "PUT", url: "/autonomy", payload: { actionKey: "sequence.enroll", level: 0, reason: "turn it off now" } })).statusCode).toBe(403);

    as = { userId: owner, role: "owner" };
    expect((await app.inject({ method: "PUT", url: "/autonomy", payload: { actionKey: "sequence.enroll", level: 4 } })).statusCode).toBe(400);
    const set = await app.inject({ method: "PUT", url: "/autonomy", payload: { actionKey: "sequence.enroll", level: 4, dailyCap: 1, reason: "pilot with a cap of one" } });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().data.actions.find((a: { actionKey: string }) => a.actionKey === "sequence.enroll")).toMatchObject({ level: 4, mode: "auto", limits: { dailyCap: 1 } });

    expect((await classifyAndRecord(db, { workspaceId: ws, actionKey: "sequence.enroll", actorType: "system" })).outcome).toBe("allowed");
    expect(await classifyAndRecord(db, { workspaceId: ws, actionKey: "sequence.enroll", actorType: "system" })).toMatchObject({ outcome: "denied", heldBy: "daily_cap" });

    const audit = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.workspaceId, ws));
    expect(audit.some((a) => a.action === "autonomy.level_changed" && a.reason === "pilot with a cap of one")).toBe(true);
  });

  it("the kill switch stops unattended runs until it is turned off", async () => {
    as = { userId: owner, role: "owner" };
    await app.inject({ method: "PUT", url: "/autonomy", payload: { actionKey: "dexter.chat_write", level: 4, reason: "let chat write" } });
    expect((await app.inject({ method: "PUT", url: "/autonomy/kill-switch", payload: { on: true, reason: "incident in progress" } })).json().data.killSwitch).toBe(true);
    expect(await classifyAndRecord(db, { workspaceId: ws, actionKey: "dexter.chat_write" })).toMatchObject({ outcome: "denied", heldBy: "kill_switch" });
    await app.inject({ method: "PUT", url: "/autonomy/kill-switch", payload: { on: false, reason: "incident resolved" } });
    expect((await classifyAndRecord(db, { workspaceId: ws, actionKey: "dexter.chat_write" })).outcome).toBe("allowed");
  });
});
