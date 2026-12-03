import { z } from "zod";
import type { Db } from "@skout/db";
import type { Env } from "../config/env.js";
import type { AutomationGraph, NodeType } from "./automation-graph.js";
import { NODE_REQUIRED_CONFIG, validateAutomationGraph, type GraphIssue } from "./automation-graph-validate.js";
import { AutomationService } from "./automation.service.js";
import { llmJson } from "./llm-gateway.js";

/**
 * Phase E / N7 (review §14) — describe a workflow in plain words, get a draft. The result is a
 * Level 2 artifact: saved as a draft version, never published (publishing stays an admin action
 * in Workflow Studio). Generated graphs may not call arbitrary HTTP endpoints; a person can add
 * that node themselves.
 */
const GENERATED_NODE_TYPES = (Object.keys(NODE_REQUIRED_CONFIG) as NodeType[]).filter((t) => t !== "action_http");

const DraftSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000),
  graph: z.object({
    nodes: z
      .array(z.object({ id: z.string().min(1).max(60), type: z.string(), config: z.record(z.string(), z.unknown()) }))
      .min(1)
      .max(25),
    edges: z
      .array(z.object({ id: z.string().min(1).max(60), source: z.string(), target: z.string(), branch: z.enum(["true", "false"]).optional() }))
      .max(40),
  }),
  /** Things the model could not know (ids, recipients) that a person must fill in. */
  openQuestions: z.array(z.string().max(300)).max(10),
});
type Draft = z.infer<typeof DraftSchema>;

const SYSTEM = `You turn a plain-language request into a workflow graph for a sales platform.
Allowed node types and their required config keys:
${GENERATED_NODE_TYPES.map((t) => `- ${t}: ${NODE_REQUIRED_CONFIG[t].join(", ") || "(none)"}`).join("\n")}
Rules:
- Start with exactly one "trigger" node. Connect nodes with edges; edges out of a "condition" node carry branch "true" or "false".
- Use only the node types listed. Never invent ids for records, sequences or people: leave the value as "" and add an open question.
- Put anything that sends email or enrolls people behind an "approval" node.
- delay.seconds is a number of seconds.
Return JSON: {"name", "description", "graph": {"nodes": [{"id","type","config"}], "edges": [{"id","source","target","branch"?}]}, "openQuestions": [string]}`;

export class WorkflowDraftRefused extends Error {
  constructor(public readonly issues: GraphIssue[]) {
    super("The request could not be turned into a valid workflow");
    this.name = "WorkflowDraftRefused";
  }
}

/** Structural problems (types, edges, triggers) that make a draft unusable; missing config is fine for a draft. */
export function draftProblems(graph: AutomationGraph): GraphIssue[] {
  const issues = validateAutomationGraph(graph, { strict: false });
  for (const [i, n] of graph.nodes.entries()) {
    if (n.type === "action_http") issues.push({ path: `nodes[${i}].type`, message: "Generated workflows may not call external HTTP endpoints; add that step yourself." });
  }
  return issues;
}

export interface WorkflowDraftResult {
  automationId: string;
  version: unknown;
  name: string;
  description: string;
  graph: AutomationGraph;
  openQuestions: string[];
  /** What still blocks publishing (incomplete config), for the person to fill in. */
  toCompleteBeforePublish: GraphIssue[];
}

export async function draftWorkflowFromText(
  db: Db,
  config: Env,
  input: { workspaceId: string; userId?: string; text: string },
  deps: { generate?: (messages: Array<{ role: "system" | "user" | "assistant"; content: string }>) => Promise<Draft> } = {}
): Promise<WorkflowDraftResult> {
  const generate =
    deps.generate ??
    ((messages) =>
      llmJson(
        { purpose: "workflow_draft", apiKey: config.OPENROUTER_API_KEY ?? "", workspaceId: input.workspaceId, timeoutMs: 60_000 },
        { temperature: 0.1, max_tokens: 2_500, response_format: { type: "json_object" }, messages },
        DraftSchema
      ));
  if (!deps.generate && !config.OPENROUTER_API_KEY) throw Object.assign(new Error("AI is not configured"), { statusCode: 503 });

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: SYSTEM },
    { role: "user", content: input.text },
  ];
  let draft = await generate(messages);
  let problems = draftProblems(draft.graph as AutomationGraph);
  if (problems.length > 0) {
    messages.push(
      { role: "assistant", content: JSON.stringify(draft) },
      { role: "user", content: `Fix these problems and return the whole JSON again:\n${problems.map((p) => `- ${p.path}: ${p.message}`).join("\n")}` }
    );
    draft = await generate(messages);
    problems = draftProblems(draft.graph as AutomationGraph);
  }
  if (problems.length > 0) throw new WorkflowDraftRefused(problems);

  const graph = draft.graph as AutomationGraph;
  const svc = new AutomationService(db);
  const automation = await svc.createAutomation(input.workspaceId, {
    name: draft.name,
    description: `${draft.description}\n\nDrafted by AI from: "${input.text.slice(0, 500)}"`.trim(),
    createdBy: input.userId,
  });
  const version = await svc.saveDraftVersion(input.workspaceId, (automation as { id: string }).id, graph);
  return {
    automationId: (automation as { id: string }).id,
    version,
    name: draft.name,
    description: draft.description,
    graph,
    openQuestions: draft.openQuestions,
    toCompleteBeforePublish: validateAutomationGraph(graph, { strict: true }),
  };
}
