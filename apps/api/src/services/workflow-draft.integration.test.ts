import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { draftProblems, draftWorkflowFromText, WorkflowDraftRefused } from "./workflow-draft.service.js";

/** Phase E / N7 on Postgres, with a scripted model: drafts are validated, retried once, saved unpublished. */
const config = loadEnv();
const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");

const good = {
  name: "Follow up hot replies",
  description: "When a reply is positive, wait a day then create a task.",
  graph: {
    nodes: [
      { id: "t", type: "trigger", config: { kind: "manual" } },
      { id: "d", type: "delay", config: { seconds: 86400 } },
      { id: "k", type: "action_create_task", config: { title: "Call them" } },
    ],
    edges: [
      { id: "e1", source: "t", target: "d" },
      { id: "e2", source: "d", target: "k" },
    ],
  },
  openQuestions: ["Who should the task be assigned to?"],
};

describe("draftWorkflowFromText (N7)", () => {
  let ws: string;
  beforeAll(async () => {
    const [w] = await db.insert(schema.workspaces).values({ name: `Draft ${Date.now()}`, slug: `draft-${Date.now()}` }).returning();
    ws = w!.id;
  });
  afterAll(async () => {
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await sql.end();
  });

  it("saves a valid draft as an unpublished draft version", async () => {
    const generate = vi.fn().mockResolvedValue(good);
    const out = await draftWorkflowFromText(db, config, { workspaceId: ws, text: "When someone replies positively, wait a day then make a call task" }, { generate });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(out.openQuestions).toEqual(["Who should the task be assigned to?"]);
    const [auto] = await db.select().from(schema.automations).where(eq(schema.automations.id, out.automationId));
    expect(auto!.workspaceId).toBe(ws);
    expect(auto!.description).toContain("Drafted by AI");
    const versions = await db.select().from(schema.automationVersions).where(eq(schema.automationVersions.automationId, out.automationId));
    expect(versions).toHaveLength(1);
    expect(versions[0]!.publishedAt ?? null).toBeNull();
  });

  it("retries once with the validator's problems, then refuses a graph that is still invalid", async () => {
    const withHttp = { ...good, graph: { ...good.graph, nodes: [...good.graph.nodes, { id: "h", type: "action_http", config: { url: "https://x.example" } }] } };
    const generate = vi.fn().mockResolvedValueOnce(withHttp).mockResolvedValueOnce(good);
    await draftWorkflowFromText(db, config, { workspaceId: ws, text: "Post every positive reply to my webhook" }, { generate });
    expect(generate).toHaveBeenCalledTimes(2);
    const retry = generate.mock.calls[1]![0] as Array<{ role: string; content: string }>;
    expect(retry.at(-1)!.content).toMatch(/external HTTP/);

    const bad = { ...good, graph: { nodes: [{ id: "x", type: "run_shell", config: {} }], edges: [] } };
    await expect(
      draftWorkflowFromText(db, config, { workspaceId: ws, text: "Run a shell command on every reply" }, { generate: vi.fn().mockResolvedValue(bad) })
    ).rejects.toBeInstanceOf(WorkflowDraftRefused);
  });

  it("flags unknown node types and HTTP nodes as draft problems", () => {
    expect(draftProblems(good.graph as never)).toEqual([]);
    expect(draftProblems({ nodes: [{ id: "x", type: "run_shell", config: {} }], edges: [] } as never).length).toBeGreaterThan(0);
  });
});
