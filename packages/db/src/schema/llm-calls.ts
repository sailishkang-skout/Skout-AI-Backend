import { index, integer, numeric, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { workspaces } from "./workspaces.js";

/**
 * R8 (AI-native review F-14) — one row per LLM call made through the gateway
 * (apps/api/src/services/llm-gateway.ts): who, what for, which model, tokens, cost and outcome.
 * Prompts and completions are not stored. workspace_id is null for platform work with no tenant.
 */
export const llmCalls = pgTable(
  "llm_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    /** What the call was for, e.g. "reply_tag", "copilot_chat", "nba". Drives model routing. */
    purpose: text("purpose").notNull(),
    model: text("model").notNull(),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    completionTokens: integer("completion_tokens").notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
    latencyMs: integer("latency_ms").notNull().default(0),
    /** ok | error | schema_error | budget_exceeded */
    status: text("status").notNull(),
    errorType: text("error_type"),
    correlationId: text("correlation_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("llm_calls_workspace_created_idx").on(table.workspaceId, table.createdAt),
    index("llm_calls_purpose_created_idx").on(table.purpose, table.createdAt),
  ]
);
