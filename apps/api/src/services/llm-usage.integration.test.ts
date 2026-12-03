import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { getLlmUsage } from "./llm-gateway.js";

/** R8 — per-workspace usage is aggregated from llm_calls and never mixes workspaces. */
describe("getLlmUsage", () => {
  const config = loadEnv();
  const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");
  const ids: string[] = [];

  beforeAll(async () => {
    for (const n of [1, 2]) {
      const [ws] = await db.insert(schema.workspaces).values({ name: `LLM usage ${n} ${Date.now()}`, slug: `llm-usage-${n}-${Date.now()}` }).returning();
      ids.push(ws!.id);
    }
    await db.insert(schema.llmCalls).values([
      { workspaceId: ids[0], purpose: "reply_tag", model: "m", promptTokens: 100, completionTokens: 10, costUsd: "0.010000", status: "ok" },
      { workspaceId: ids[0], purpose: "reply_tag", model: "m", status: "error" },
      { workspaceId: ids[0], purpose: "copilot_chat", model: "m", promptTokens: 1000, completionTokens: 500, costUsd: "0.050000", status: "ok" },
      { workspaceId: ids[1], purpose: "copilot_chat", model: "m", costUsd: "9.000000", status: "ok" },
    ]);
  });

  afterAll(async () => {
    for (const id of ids) await db.delete(schema.workspaces).where(eq(schema.workspaces.id, id));
    await sql.end();
  });

  it("sums calls, errors, tokens and cost per purpose for one workspace only", async () => {
    const usage = await getLlmUsage(db, ids[0]!, new Date(Date.now() - 60_000));
    expect(usage.totalCalls).toBe(3);
    expect(usage.totalCostUsd).toBeCloseTo(0.06);
    expect(usage.byPurpose[0]).toMatchObject({ purpose: "copilot_chat", calls: 1, costUsd: 0.05, promptTokens: 1000 });
    expect(usage.byPurpose.find((p) => p.purpose === "reply_tag")).toMatchObject({ calls: 2, errors: 1 });
  });
});
