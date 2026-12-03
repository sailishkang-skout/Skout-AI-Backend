import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@skout/db";
import { schema, scopedTo } from "@skout/db";
import type { Env } from "../config/env.js";
import { createWorkspaceToolRunner } from "./ai-workspace-tools.service.js";
import { MUTATING_TOOL_NAMES } from "./intelligence-layer.service.js";
import { llmJson } from "./llm-gateway.js";

const { approvalRequests, enrichmentWorkbooks, lists, sequences } = schema;

/**
 * Phase E / N6 (review §14) — Copilot as planner. A person states an objective; the model
 * proposes steps using Copilot's existing actions; every step is prepared exactly as a single
 * Copilot action would be (validation, policy, preview) and becomes an approval request reserved
 * for that person. Nothing runs until they approve each step in the inbox: plans are drafts,
 * with no self-approval. Steps share the plan id as their correlation id.
 */
const MAX_STEPS = 6;

const PlanSchema = z.object({
  summary: z.string().min(1).max(600),
  steps: z
    .array(z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()), why: z.string().min(1).max(300) }))
    .min(1)
    .max(MAX_STEPS),
  /** What the model could not do with the catalog (missing list, ambiguous sequence, ...). */
  openQuestions: z.array(z.string().max(300)).max(8),
});
type Plan = z.infer<typeof PlanSchema>;

export interface PlannedStep {
  index: number;
  tool: string;
  why: string;
  status: "awaiting_approval" | "not_prepared";
  approvalId?: string;
  preview?: unknown;
  error?: string;
}

export interface CopilotPlan {
  planId: string;
  objective: string;
  summary: string;
  steps: PlannedStep[];
  openQuestions: string[];
}

async function catalog(db: Db, workspaceId: string) {
  const [listRows, sequenceRows, workbookRows] = await Promise.all([
    db.select({ id: lists.id, name: lists.name }).from(lists).where(scopedTo(lists, workspaceId)).orderBy(desc(lists.createdAt)).limit(40),
    db.select({ id: sequences.id, name: sequences.name, status: sequences.status }).from(sequences).where(scopedTo(sequences, workspaceId)).limit(40),
    db.select({ id: enrichmentWorkbooks.id, name: enrichmentWorkbooks.name, status: enrichmentWorkbooks.status }).from(enrichmentWorkbooks).where(scopedTo(enrichmentWorkbooks, workspaceId)).limit(20),
  ]);
  return { lists: listRows, sequences: sequenceRows, workbooks: workbookRows };
}

const SYSTEM = (cat: Awaited<ReturnType<typeof catalog>>) => `You plan sales work in Skout as a short list of actions a person will review and approve one by one.
Available actions (use exactly these names and argument keys):
- create_outbound_sequence {name, steps:[{stepType:"email"|"linkedin"|"call"|"condition"|"goal", delayDays, subject?, bodyTemplate?}]}
- enroll_list {listId, sequenceId}
- start_enrichment_run {workbookId, listId, mode:"sample"|"selected"|"changed_rows"|"scheduled"}
- draft_content {prospectId, prompt}
Use only ids from this catalog; never invent ids. If something needed is missing, leave it out and add an open question.
Lists: ${JSON.stringify(cat.lists)}
Sequences: ${JSON.stringify(cat.sequences)}
Enrichment workbooks: ${JSON.stringify(cat.workbooks)}
At most ${MAX_STEPS} steps. Return JSON: {"summary", "steps":[{"tool","args","why"}], "openQuestions":[string]}`;

export async function planFromObjective(
  db: Db,
  config: Env,
  input: { workspaceId: string; userId: string; isAdmin: boolean; objective: string },
  deps: { generate?: (system: string, objective: string) => Promise<Plan> } = {}
): Promise<CopilotPlan> {
  if (!deps.generate && !config.OPENROUTER_API_KEY) throw Object.assign(new Error("AI is not configured"), { statusCode: 503 });
  const cat = await catalog(db, input.workspaceId);
  const generate =
    deps.generate ??
    ((system: string, objective: string) =>
      llmJson(
        { purpose: "copilot_plan", apiKey: config.OPENROUTER_API_KEY ?? "", workspaceId: input.workspaceId, timeoutMs: 60_000 },
        { temperature: 0.2, max_tokens: 2_500, response_format: { type: "json_object" }, messages: [{ role: "system", content: system }, { role: "user", content: objective }] },
        PlanSchema
      ));
  const plan = await generate(SYSTEM(cat), input.objective);

  const planId = randomUUID();
  const known = new Set([...cat.lists, ...cat.sequences, ...cat.workbooks].map((r) => r.id));
  const steps: PlannedStep[] = [];
  for (const [i, step] of plan.steps.slice(0, MAX_STEPS).entries()) {
    const base = { index: i + 1, tool: step.tool, why: step.why };
    if (!MUTATING_TOOL_NAMES.has(step.tool)) {
      steps.push({ ...base, status: "not_prepared", error: "unknown_action" });
      continue;
    }
    const invented = ["listId", "sequenceId", "workbookId"].filter((k) => typeof step.args[k] === "string" && !known.has(step.args[k] as string));
    if (invented.length > 0) {
      steps.push({ ...base, status: "not_prepared", error: `unknown ${invented.join(", ")}` });
      continue;
    }
    // Exactly the single-action path: preview, policy, approval request reserved for this person.
    const runner = createWorkspaceToolRunner(db, config, input.workspaceId, input.isAdmin, "skout", input.userId);
    const out = JSON.parse(await runner.run(step.tool, step.args)) as { requiresConfirmation?: boolean; preview?: unknown; error?: string };
    const previewId = runner.getPendingToolPreview()?.previewId;
    if (out.requiresConfirmation && previewId) {
      await db
        .update(approvalRequests)
        .set({ correlationId: planId, rationale: `Step ${i + 1} of a Copilot plan: ${step.why}` })
        .where(and(eq(approvalRequests.id, previewId), eq(approvalRequests.workspaceId, input.workspaceId)));
      steps.push({ ...base, status: "awaiting_approval", approvalId: previewId, preview: out.preview });
    } else {
      // A step that would run without confirmation (or failed validation) is not executed by a plan.
      steps.push({ ...base, status: "not_prepared", error: out.error ?? "needs_no_approval_so_not_run_from_a_plan" });
    }
  }
  return { planId, objective: input.objective, summary: plan.summary, steps, openQuestions: plan.openQuestions };
}

/** The plan's steps as they stand now (pending, executed, rejected, expired). */
export async function getPlanStatus(db: Db, workspaceId: string, planId: string) {
  const rows = await db
    .select({ id: approvalRequests.id, actionKey: approvalRequests.actionKey, status: approvalRequests.status, rationale: approvalRequests.rationale, createdAt: approvalRequests.createdAt })
    .from(approvalRequests)
    .where(and(eq(approvalRequests.workspaceId, workspaceId), eq(approvalRequests.correlationId, planId)))
    .orderBy(approvalRequests.createdAt);
  return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
}
