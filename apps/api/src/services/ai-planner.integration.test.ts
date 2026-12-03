import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { getPlanStatus, planFromObjective } from "./ai-planner.service.js";

/** Phase E / N6 on Postgres: a plan is a set of approval requests for the asker; nothing runs. */
const config = loadEnv();
const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");

describe("Copilot planner (N6)", () => {
  let ws: string;
  let user: string;
  let listId: string;
  let sequenceId: string;

  beforeAll(async () => {
    const [w] = await db.insert(schema.workspaces).values({ name: `Plan ${Date.now()}`, slug: `plan-${Date.now()}` }).returning();
    ws = w!.id;
    const [u] = await db.insert(schema.users).values({ email: `planner-${Date.now()}@example.test` }).returning();
    user = u!.id;
    const [l] = await db.insert(schema.lists).values({ workspaceId: ws, name: "Q4 fintech" }).returning();
    listId = l!.id;
    const [s] = await db.insert(schema.sequences).values({ workspaceId: ws, name: "Outbound A", status: "active" }).returning();
    sequenceId = s!.id;
  });

  afterAll(async () => {
    await db.delete(schema.approvalRequests).where(eq(schema.approvalRequests.workspaceId, ws));
    await db.delete(schema.sequences).where(eq(schema.sequences.workspaceId, ws));
    await db.delete(schema.lists).where(eq(schema.lists.workspaceId, ws));
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await db.delete(schema.users).where(eq(schema.users.id, user));
    await sql.end();
  });

  it("prepares real steps as approval requests reserved for the asker, and refuses invented ids and unknown actions", async () => {
    const generate = vi.fn().mockResolvedValue({
      summary: "Enroll the fintech list into Outbound A.",
      steps: [
        { tool: "enroll_list", args: { listId, sequenceId }, why: "Start outreach to the Q4 list" },
        { tool: "enroll_list", args: { listId: "00000000-0000-0000-0000-000000000000", sequenceId }, why: "Invented list" },
        { tool: "delete_everything", args: {}, why: "Not an action" },
      ],
      openQuestions: [],
    });
    const plan = await planFromObjective(db, config, { workspaceId: ws, userId: user, isAdmin: false, objective: "Get the Q4 fintech list into outreach this week" }, { generate });

    expect(generate.mock.calls[0]![0]).toContain(listId); // the catalog the model plans from
    expect(plan.steps.map((s) => s.status)).toEqual(["awaiting_approval", "not_prepared", "not_prepared"]);
    expect(plan.steps[1]!.error).toMatch(/unknown listId/);
    expect(plan.steps[2]!.error).toBe("unknown_action");

    const [req] = await db.select().from(schema.approvalRequests).where(eq(schema.approvalRequests.id, plan.steps[0]!.approvalId!));
    expect(req).toMatchObject({ status: "pending", decidableByUserId: user, correlationId: plan.planId, actionKey: "copilot.enroll_list" });
    expect(await db.select().from(schema.sequenceEnrollments).where(eq(schema.sequenceEnrollments.workspaceId, ws))).toHaveLength(0);

    const status = await getPlanStatus(db, ws, plan.planId);
    expect(status).toHaveLength(1);
    expect(status[0]).toMatchObject({ status: "pending", actionKey: "copilot.enroll_list" });
  });
});
