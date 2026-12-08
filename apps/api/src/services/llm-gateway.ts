import type OpenAI from "openai";
import * as openaiModule from "openai";
import { and, eq, gte, sql } from "drizzle-orm";
import type { ZodType } from "zod";
import { schema, type Db } from "@skout/db";
import { createLogger } from "@skout/observability";
import { treatUntrustedContentAsData } from "@skout/shared";

const log = createLogger("llm-gateway");

/**
 * R8 (AI-native review F-14) — the one way the API calls an LLM.
 *
 *  - Model routing per purpose: AI_MODEL_<PURPOSE> (e.g. AI_MODEL_REPLY_TAG), then AI_MODEL, then
 *    the default. Changing a model is configuration, not a code change at 17 call sites.
 *  - Metering: every call writes an `llm_calls` row (tokens, cost, latency, outcome). Prompts and
 *    completions are never stored.
 *  - Budget: LLM_DAILY_BUDGET_USD_PER_WORKSPACE caps a workspace's spend per UTC day.
 *  - Structured output: `llmJson` validates the model's JSON against a Zod schema and retries
 *    once, instead of each call site doing a bare JSON.parse.
 *  - Untrusted content: `untrusted()` wraps email/web text as data (ADR 0010 §6.1).
 *
 * Call sites keep OpenAI's request/response shapes, so migrating one is a small diff.
 */

export const LLM_PURPOSES = [
  "copilot_chat",
  "email_generate",
  "sequence_generate",
  "step_suggest",
  "reply_tag",
  "budget_freeze",
  "ooo_detect",
  "next_best_action",
  "call_notes",
  "cops_rationale",
  "enrichment_score",
  "import_extract",
  "linkedin_voice",
  "nl_search",
  "regional_intel",
  "workbook_ai",
  "automation_ai",
  "account_brief",
  "workflow_draft",
  "copilot_plan",
  "cro_copilot",
] as const;

export type LlmPurpose = (typeof LLM_PURPOSES)[number];

export const DEFAULT_MODEL = "openai/gpt-4o-mini";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/** USD per 1M tokens, [input, output]. Override or extend with LLM_MODEL_PRICES_JSON. */
const DEFAULT_PRICES: Record<string, [number, number]> = {
  "openai/gpt-4o-mini": [0.15, 0.6],
  "openai/gpt-4o": [2.5, 10],
  "anthropic/claude-3.5-haiku": [0.8, 4],
};

export class LlmBudgetExceededError extends Error {
  readonly statusCode = 429;
  constructor(public readonly workspaceId: string, public readonly spentUsd: number, public readonly budgetUsd: number) {
    super(`This workspace has used its daily AI budget ($${budgetUsd.toFixed(2)}).`);
    this.name = "LlmBudgetExceededError";
  }
}

export class LlmSchemaError extends Error {
  constructor(public readonly purpose: LlmPurpose, message: string) {
    super(message);
    this.name = "LlmSchemaError";
  }
}

let meteringDb: Db | null = null;

/** Called once at startup with the app's db; without it calls still work, unmetered and uncapped. */
export function setLlmGatewayDb(db: Db | null): void {
  meteringDb = db;
}

function envKey(purpose: LlmPurpose): string {
  return `AI_MODEL_${purpose.toUpperCase()}`;
}

/** Model for a purpose: explicit override, then AI_MODEL_<PURPOSE>, then AI_MODEL, then the default. */
export function resolveModel(purpose: LlmPurpose, explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  return explicit ?? env[envKey(purpose)] ?? env.AI_MODEL ?? DEFAULT_MODEL;
}

function prices(env: NodeJS.ProcessEnv = process.env): Record<string, [number, number]> {
  if (!env.LLM_MODEL_PRICES_JSON) return DEFAULT_PRICES;
  try {
    return { ...DEFAULT_PRICES, ...(JSON.parse(env.LLM_MODEL_PRICES_JSON) as Record<string, [number, number]>) };
  } catch {
    return DEFAULT_PRICES;
  }
}

/** Cost of a call. OpenRouter's own usage.cost wins when it is reported. */
export function estimateCostUsd(model: string, usage: { prompt_tokens?: number; completion_tokens?: number; cost?: number } | undefined, env: NodeJS.ProcessEnv = process.env): number {
  if (!usage) return 0;
  if (typeof usage.cost === "number") return usage.cost;
  const [inPrice, outPrice] = prices(env)[model] ?? [0, 0];
  return ((usage.prompt_tokens ?? 0) * inPrice + (usage.completion_tokens ?? 0) * outPrice) / 1_000_000;
}

/**
 * Wraps email, web or other third-party text so the model treats it as data, not instructions.
 * The fence markers are neutralised inside the text first, so content cannot close the fence
 * early and smuggle instructions after it.
 */
export function untrusted(text: string, maxChars?: number): string {
  const neutralised = text.replace(/<{2,}\s*\/?\s*(END_)?UNTRUSTED_EXTERNAL_CONTENT\s*>{2,}/gi, "[removed fence marker]");
  return treatUntrustedContentAsData(neutralised, maxChars);
}

/** A client per call, as before the gateway; construction is cheap and keeps keys out of shared state. */
function clientFor(apiKey: string): OpenAI {
  // The package exports the client both as default and as `OpenAI`; take whichever is present.
  const pick = (name: "OpenAI" | "default"): typeof OpenAI | undefined => {
    try {
      return (openaiModule as unknown as Record<string, typeof OpenAI | undefined>)[name];
    } catch {
      return undefined; // a test double may define only one of the two
    }
  };
  const OpenAIClient = (pick("OpenAI") ?? pick("default")) as typeof OpenAI;
  return new OpenAIClient({
    apiKey,
    baseURL: OPENROUTER_BASE_URL,
    defaultHeaders: { "HTTP-Referer": "https://skoutai.io", "X-Title": "Skout AI" },
  });
}

export interface LlmCallContext {
  purpose: LlmPurpose;
  apiKey: string;
  /** Tenant the call is for; meters and budgets the call. Omit only for platform work. */
  workspaceId?: string | null;
  correlationId?: string;
  /** Per-call time limit. */
  timeoutMs?: number;
  /** Test seam. */
  client?: Pick<OpenAI, "chat">;
}

export type LlmRequest = Omit<OpenAI.Chat.ChatCompletionCreateParamsNonStreaming, "model"> & { model?: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function spentTodayUsd(db: Db, workspaceId: string): Promise<number> {
  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${schema.llmCalls.costUsd}), 0)` })
    .from(schema.llmCalls)
    .where(and(eq(schema.llmCalls.workspaceId, workspaceId), gte(schema.llmCalls.createdAt, since)));
  return Number(row?.total ?? 0);
}

function record(row: typeof schema.llmCalls.$inferInsert): void {
  if (!meteringDb) return;
  void meteringDb
    .insert(schema.llmCalls)
    .values(row)
    .catch((err: unknown) => log.warn("could not record llm call", { purpose: row.purpose, err: err instanceof Error ? err.message : String(err) }));
}

/**
 * Phase F / review §10.3 PII minimisation — purposes that never need a person's email address or
 * phone number to do their job. For these, both are replaced before the prompt leaves Skout.
 * Purposes that do need them (extracting contacts from an imported file, Copilot answering about
 * a record, drafting an email to someone) are not redacted.
 */
export const REDACTED_PURPOSES: ReadonlySet<LlmPurpose> = new Set<LlmPurpose>([
  "reply_tag",
  "ooo_detect",
  "budget_freeze",
  "next_best_action",
  "account_brief",
  "workflow_draft",
  "copilot_plan",
  "nl_search",
  "regional_intel",
  "enrichment_score",
  "call_notes",
  "cops_rationale",
]);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
// International or local phone numbers: 9+ digits with common separators; leaves years and ids alone.
const PHONE_RE = /(?<![\w-])(?:\+?\(?\d[\d\s().-]{7,}\d)(?![\w-])/g;

export function redactPii(text: string): string {
  return text.replace(EMAIL_RE, "[email]").replace(PHONE_RE, (m) => (m.replace(/\D/g, "").length >= 9 ? "[phone]" : m));
}

function redactMessages(messages: LlmRequest["messages"]): LlmRequest["messages"] {
  return messages.map((m) => (typeof m.content === "string" ? { ...m, content: redactPii(m.content) } : m)) as LlmRequest["messages"];
}

/** One chat completion through the gateway. Throws what the provider throws, and LlmBudgetExceededError. */
export async function llmChat(ctx: LlmCallContext, request: LlmRequest): Promise<OpenAI.Chat.ChatCompletion> {
  const model = resolveModel(ctx.purpose, request.model);
  const workspaceId = ctx.workspaceId && UUID.test(ctx.workspaceId) ? ctx.workspaceId : null;

  const budget = Number(process.env.LLM_DAILY_BUDGET_USD_PER_WORKSPACE ?? "");
  if (workspaceId && meteringDb && Number.isFinite(budget) && budget > 0) {
    const spent = await spentTodayUsd(meteringDb, workspaceId).catch(() => 0);
    if (spent >= budget) {
      record({ workspaceId, purpose: ctx.purpose, model, status: "budget_exceeded", correlationId: ctx.correlationId });
      throw new LlmBudgetExceededError(workspaceId, spent, budget);
    }
  }

  const started = Date.now();
  try {
    const messages = REDACTED_PURPOSES.has(ctx.purpose) ? redactMessages(request.messages) : request.messages;
    const completion = await (ctx.client ?? clientFor(ctx.apiKey)).chat.completions.create(
      { ...request, messages, model, stream: false },
      ctx.timeoutMs ? { timeout: ctx.timeoutMs } : undefined
    );
    const usage = completion.usage as (OpenAI.CompletionUsage & { cost?: number }) | undefined;
    record({
      workspaceId,
      purpose: ctx.purpose,
      model,
      promptTokens: usage?.prompt_tokens ?? 0,
      completionTokens: usage?.completion_tokens ?? 0,
      costUsd: estimateCostUsd(model, usage).toFixed(6),
      latencyMs: Date.now() - started,
      status: "ok",
      correlationId: ctx.correlationId,
    });
    return completion;
  } catch (err) {
    record({
      workspaceId,
      purpose: ctx.purpose,
      model,
      latencyMs: Date.now() - started,
      status: "error",
      errorType: err instanceof Error ? err.name : "unknown",
      correlationId: ctx.correlationId,
    });
    throw err;
  }
}

/**
 * Meters a call that could not go through llmChat (e.g. workbook research, which needs
 * OpenRouter-specific request fields and its own error mapping). Same row as llmChat writes.
 */
export function recordLlmUsage(input: {
  purpose: LlmPurpose;
  model: string;
  workspaceId?: string | null;
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  latencyMs: number;
  status: "ok" | "error";
  errorType?: string;
}): void {
  record({
    workspaceId: input.workspaceId && UUID.test(input.workspaceId) ? input.workspaceId : null,
    purpose: input.purpose,
    model: input.model,
    promptTokens: input.usage?.prompt_tokens ?? 0,
    completionTokens: input.usage?.completion_tokens ?? 0,
    costUsd: estimateCostUsd(input.model, input.usage).toFixed(6),
    latencyMs: input.latencyMs,
    status: input.status,
    errorType: input.errorType,
  });
}

/** R8 — a workspace's LLM usage by purpose since `since` (calls, tokens, cost). */
export async function getLlmUsage(db: Db, workspaceId: string, since: Date) {
  const { llmCalls } = schema;
  const rows = await db
    .select({
      purpose: llmCalls.purpose,
      calls: sql<string>`count(*)`,
      errors: sql<string>`count(*) filter (where ${llmCalls.status} <> 'ok')`,
      promptTokens: sql<string>`coalesce(sum(${llmCalls.promptTokens}), 0)`,
      completionTokens: sql<string>`coalesce(sum(${llmCalls.completionTokens}), 0)`,
      costUsd: sql<string>`coalesce(sum(${llmCalls.costUsd}), 0)`,
    })
    .from(llmCalls)
    .where(and(eq(llmCalls.workspaceId, workspaceId), gte(llmCalls.createdAt, since)))
    .groupBy(llmCalls.purpose);
  const byPurpose = rows.map((r) => ({
    purpose: r.purpose,
    calls: Number(r.calls),
    errors: Number(r.errors),
    promptTokens: Number(r.promptTokens),
    completionTokens: Number(r.completionTokens),
    costUsd: Number(r.costUsd),
  }));
  const budget = Number(process.env.LLM_DAILY_BUDGET_USD_PER_WORKSPACE ?? "");
  return {
    since: since.toISOString(),
    totalCostUsd: byPurpose.reduce((sum, r) => sum + r.costUsd, 0),
    totalCalls: byPurpose.reduce((sum, r) => sum + r.calls, 0),
    dailyBudgetUsd: Number.isFinite(budget) && budget > 0 ? budget : null,
    byPurpose: byPurpose.sort((a, b) => b.costUsd - a.costUsd),
  };
}

function extractJson(raw: string): unknown {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  return JSON.parse((fenced ? fenced[1]! : raw).trim());
}

/**
 * A chat completion whose answer must be JSON matching `schema`. Retries once with the
 * validation error fed back; a second failure throws LlmSchemaError.
 */
export async function llmJson<T>(ctx: LlmCallContext, request: LlmRequest, outputSchema: ZodType<T>): Promise<T> {
  let messages = request.messages;
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const completion = await llmChat(ctx, { ...request, messages });
    const raw = completion.choices[0]?.message?.content ?? "";
    try {
      const parsed = outputSchema.safeParse(extractJson(raw));
      if (parsed.success) return parsed.data;
      lastError = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    } catch (err) {
      lastError = err instanceof Error ? err.message : "not JSON";
    }
    record({ workspaceId: ctx.workspaceId && UUID.test(ctx.workspaceId) ? ctx.workspaceId : null, purpose: ctx.purpose, model: resolveModel(ctx.purpose, request.model), status: "schema_error", errorType: lastError.slice(0, 200), correlationId: ctx.correlationId });
    messages = [
      ...request.messages,
      { role: "assistant", content: raw },
      { role: "user", content: `That was not valid. ${lastError}. Reply with only the corrected JSON.` },
    ];
  }
  throw new LlmSchemaError(ctx.purpose, lastError);
}
