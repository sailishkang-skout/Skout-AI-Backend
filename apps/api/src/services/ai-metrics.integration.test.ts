/** Review §12.3 — platform-wide AI-layer gauges on the metrics scrape, against Postgres. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { aiMetricsPrometheus, aiMetricsSnapshot, formatAiMetricsPrometheus, resetAiMetricsCache } from "./ai-metrics.service.js";

const config = loadEnv();
const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");
let ws: string;

beforeAll(async () => {
  const [w] = await db.insert(schema.workspaces).values({ name: `AI metrics ${Date.now()}`, slug: `ai-metrics-${Date.now()}` }).returning();
  ws = w!.id;
});

afterAll(async () => {
  await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
  await sql.end();
});

describe("AI-layer metrics", () => {
  it("counts recent LLM calls and errors, and pending approvals with their age", async () => {
    const before = await aiMetricsSnapshot(db);
    await db.insert(schema.llmCalls).values([
      { workspaceId: ws, purpose: "reply_tag", model: "m", status: "ok", latencyMs: 300 },
      { workspaceId: ws, purpose: "reply_tag", model: "m", status: "error", latencyMs: 9000 },
      // Outside the 15-minute window.
      { workspaceId: ws, purpose: "reply_tag", model: "m", status: "error", createdAt: new Date(Date.now() - 60 * 60 * 1000) },
    ]);
    await db.insert(schema.approvalRequests).values({
      workspaceId: ws,
      kind: "crm_change",
      actionKey: "conversation.create_task",
      policyKey: "reply.create_task",
      requestedByType: "system",
      payload: {},
      payloadHash: "h",
      expiresAt: new Date(Date.now() + 86_400_000),
      createdAt: new Date(Date.now() - 3_600_000),
    });

    const after = await aiMetricsSnapshot(db);
    expect(after.llmCalls15m - before.llmCalls15m).toBe(2);
    expect(after.llmErrors15m - before.llmErrors15m).toBe(1);
    expect(after.llmP95LatencyMs15m).toBeGreaterThan(0);
    expect(after.approvalsPending - before.approvalsPending).toBe(1);
    expect(after.approvalsOldestPendingSeconds).toBeGreaterThanOrEqual(3590);
  });

  it("renders Prometheus gauges and says when it could not read them", async () => {
    resetAiMetricsCache();
    const body = await aiMetricsPrometheus(db);
    expect(body).toContain("# TYPE skout_ai_outbox_oldest_waiting_seconds gauge");
    expect(body).toMatch(/skout_ai_llm_errors_15m \d+/);
    expect(body).toContain("skout_ai_metrics_up 1");
    expect(body).not.toContain(ws);

    resetAiMetricsCache();
    const broken = { select: () => { throw new Error("db down"); } } as never;
    expect(await aiMetricsPrometheus(broken)).toContain("skout_ai_metrics_up 0");
    expect(await aiMetricsPrometheus(null)).toBe("");
  });

  it("formats every gauge with HELP and TYPE lines", () => {
    const text = formatAiMetricsPrometheus({
      outboxWaiting: 1,
      outboxOldestWaitingSeconds: 2,
      llmCalls15m: 3,
      llmErrors15m: 4,
      llmP95LatencyMs15m: 5,
      approvalsPending: 6,
      approvalsOldestPendingSeconds: 7,
    });
    expect(text.split("\n").filter((l) => l.startsWith("# TYPE"))).toHaveLength(7);
    expect(text).toContain("skout_ai_approvals_oldest_pending_seconds 7");
  });
});
