import type { OpenAI } from "openai";
import { resolveModel } from "./llm-gateway.js";
import { and, count, eq } from "drizzle-orm";
import type { Db } from "@skout/db";
import { recordEvidence, schema, scopedTo } from "@skout/db";
import { createLogger } from "@skout/observability";
import type { Env } from "../config/env.js";
import { createAnalyticsService } from "./analytics.service.js";
import { createDashboardService } from "./dashboard.service.js";
import { createWorkspaceService } from "./workspace.service.js";
import { buildEnrichmentService } from "./enrichment/index.js";
import { buildSequenceService, enrollListWithSideEffects, CONDITION_TYPES } from "./sequence.service.js";
import { ensureGoalEnd, normalizeGeneratedSteps, validateSequenceStructure } from "./generated-sequence-steps.js";
import { buildInboxService, getDeliverabilityMetrics } from "./inbox.service.js";
import { buildAiDraftService } from "./ai-draft.service.js";
import { sendDraftIfApproved } from "./ai-draft-send.service.js";
import { createBillingService } from "./billing.service.js";
import { createIntegrationService } from "./integration.service.js";
import { createTeamService } from "./team.service.js";
import { assertEvidenced, seniorityEnum, type EvidencedClaim } from "@skout/shared";
import type { z } from "zod";
import { getWorkspaceIcp, getWorkspaceIcpVersion } from "./icp.service.js";
import { createSearchService } from "./search.service.js";
import { startWorkbookRun } from "./workbook-run.service.js";
import { auditLegacyWorkbook } from "./legacy-workbook-audit.js";
import { getMemberPermissions } from "@skout/auth";
import { ARCHIVED_CODE, ARCHIVED_MESSAGE, WorkbookArchivedError } from "./legacy-workbook-access.js";
import { getWorkbook } from "./workbook.service.js";
import { aiService } from "./ai.service.js";
import { computeSignalStackScore, listSignalsForEntity, signalStackWeightsFromEnv } from "./signal.service.js";
import { scoreIcpFitLocally, type ScoreInput } from "./intelligence-layer.service.js";
import { getCopilotPersonaDef, type CopilotPersona } from "./ai-copilot-personas.service.js";
import {
  EXPORT_DATASETS,
  buildDatasetCsv,
  storeAiExport,
  type ExportArtifact,
  type ExportDataset,
} from "./ai-export.service.js";
import { computeCroSummary } from "./cro-summary.service.js";
import { createRegionalBriefService } from "./regional-brief.service.js";
import { createCountryIndustryTamService } from "./country-industry-tam.service.js";
import { classifyAndRecord, copilotToolActionKey, type ClassifyResult } from "./policy-gateway.service.js";
import { MUTATING_TOOL_NAMES, type ToolActionPreview } from "./intelligence-layer.service.js";
import { consumeToolPreview, issueToolPreview } from "./tool-preview-store.js";
import { claimApproval, completeApproval, COPILOT_APPROVAL_TTL_MS, createApprovalRequest, type ApprovalKind } from "./approval-requests.service.js";

/** Phase C — how each Copilot action appears in the approvals inbox. */
const COPILOT_APPROVAL_META: Record<string, { kind: ApprovalKind; requiredPermission: string | null }> = {
  enroll_list: { kind: "enroll", requiredPermission: "sequences:send" },
  create_outbound_sequence: { kind: "content", requiredPermission: "sequences:manage" },
  draft_content: { kind: "content", requiredPermission: null },
  start_enrichment_run: { kind: "enrichment_spend", requiredPermission: "enrichment.run" },
};

/** A real database (approvals are stored in Postgres) vs. a test double or none (in-memory fallback). */
function persistsApprovals(db: Db | null): db is Db {
  const d = db as unknown as { insert?: unknown; update?: unknown } | null;
  return Boolean(d && typeof d.insert === "function" && typeof d.update === "function");
}

export interface ActionPreview {
  toolName: string;
  scope: string;
  assumptions: string[];
  affectedRecordCount: number;
  creditCost: number;
  externalSideEffects: string[];
}

export function requiresConfirmation(preview: ActionPreview): boolean {
  return preview.affectedRecordCount > 1 || preview.creditCost > 0 || preview.externalSideEffects.length > 0;
}

/**
 * §6.1 anti-hallucination contract — wraps a computed/derived claim (an aggregation, TAM
 * estimate, or other analytics value) with a real evidence_ledger row before it can be returned
 * to a copilot caller, rather than handing back a bare, unaudited number.
 */
export async function evidenceClaim<T>(
  db: Db,
  workspaceId: string,
  toolName: string,
  entityType: string,
  entityId: string,
  value: T
): Promise<EvidencedClaim<T>> {
  const row = await recordEvidence(db, {
    workspaceId,
    entityType,
    entityId,
    attribute: toolName,
    value: value as unknown,
    source: `ai-workspace-tools:${toolName}`,
    observedAt: new Date(),
    confidence: 100,
  });
  return assertEvidenced({ value, evidenceId: row.id }, toolName);
}

const APP_ROUTES = [
  { path: "/dashboard", purpose: "Workspace overview and recent enrichment jobs" },
  { path: "/prospects/search", purpose: "Search the prospect corpus with filters" },
  { path: "/prospects/add", purpose: "Manually add a prospect" },
  { path: "/import", purpose: "Import prospects from CSV/Excel/PDF" },
  { path: "/smart-lists", purpose: "Save filter sets and activate matches" },
  { path: "/lists", purpose: "Manage prospect lists, enrich, enroll" },
  { path: "/enrichment", purpose: "Enrichment job queue and retries" },
  { path: "/onboarding/icp", purpose: "First-run ICP wizard" },
  { path: "/settings/icp", purpose: "Edit Ideal Customer Profile" },
  { path: "/sequences", purpose: "Outbound email/LinkedIn cadences" },
  { path: "/inbox", purpose: "Unified inbox and Sent folder" },
  { path: "/deliverability", purpose: "Inboxes, domains, warmup, deliverability" },
  { path: "/ai/review", purpose: "Approve/reject AI email drafts" },
  { path: "/analytics", purpose: "Usage and performance analytics" },
  { path: "/settings/integrations?open=hubspot", purpose: "HubSpot connect / import / export" },
  { path: "/settings/integrations", purpose: "Messaging and import integrations" },
  { path: "/settings/data-providers", purpose: "BYOK enrichment API keys" },
  { path: "/settings/team", purpose: "Invite teammates and manage roles" },
  { path: "/settings/workspace", purpose: "Workspace name, credits, billing" },
] as const;

const { listMembers, lists } = schema;

const log = createLogger("ai-workspace-tools");

type ToolDef = OpenAI.Chat.Completions.ChatCompletionTool;

/**
 * Workspace tools the in-app assistant may call. Most are read-only fetches, but a handler that
 * mutates data, spends credits, or has an external side effect (e.g. create_outbound_sequence,
 * enroll_list) MUST register a `previewBuilders` entry so its effects are gated behind an
 * explicit user confirmation before running.
 */
export interface WorkspaceToolRunner {
  tools: ToolDef[];
  /** Execute a tool by name; always resolves to a JSON string (errors are returned, not thrown). */
  run(name: string, args: Record<string, unknown>): Promise<string>;
  /** Exports generated during this chat turn (surfaced to the client by the route). */
  getCreatedExports(): ExportArtifact[];
  /** Sequences created during this chat turn. */
  getCreatedSequenceIds(): string[];
  /** §8.13 — last mutating tool preview awaiting user confirmation (carries a server-issued previewId). */
  getPendingToolPreview(): ToolActionPreview | null;
  /**
   * Run a previewed action after a person confirmed it. The stored arguments run verbatim; the
   * preview must belong to this workspace and this user, and can be confirmed once.
   */
  confirmPreview(previewId: string): Promise<ConfirmPreviewResult>;
}

export type ConfirmPreviewResult =
  | { ok: true; toolName: string; output: string; decisionId?: string }
  | { ok: false; status: 403 | 404 | 410 | 503; error: string };

/** Caps to keep tool payloads (and therefore token cost) bounded. */
const MAX_ROWS = 50;
const MAX_RESULT_CHARS = 12_000;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
}

function serialize(value: unknown): string {
  let out: string;
  try {
    out = JSON.stringify(value ?? null);
  } catch {
    out = JSON.stringify({ error: "result_not_serializable" });
  }
  if (out.length > MAX_RESULT_CHARS) {
    out = out.slice(0, MAX_RESULT_CHARS) + `…"[truncated ${out.length - MAX_RESULT_CHARS} chars]`;
  }
  return out;
}


/**
 * The catalog of read-only tools. Keeping this as a plain list keeps the JSON schema (sent to the
 * model) and the executor switch in one place, so adding a tool is a single edit.
 */
export const WORKSPACE_TOOL_DEFS: ToolDef[] = [
  {
    type: "function",
    function: {
      name: "get_workspace_overview",
      description:
        "High-level snapshot of the current workspace: name, credit balance, list/prospect counts, ICP status, and this-week activity (searches, enrich/score jobs, exports).",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_credit_analytics",
      description:
        "Credit usage analytics over a period: current balance, credits spent/added/net, spend broken down BY ACTION (search, enrichment, ai_score, exports, top-ups) — use this for credit usage charts/pie charts — plus a daily time series and enrichment job stats.",
      parameters: {
        type: "object",
        properties: {
          days: {
            type: "number",
            description: "Lookback window in days (7-90). Use 7 for 'this week'. Default 30.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_credit_transactions",
      description:
        "Paginated raw credit ledger (individual debits/credits with action + timestamp) for the workspace, newest first.",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Max rows (1-50). Default 25." },
          offset: { type: "number", description: "Rows to skip for pagination. Default 0." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_lists",
      description: "All prospect lists in the workspace with their prospect counts.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_list_detail",
      description:
        "Members of a specific prospect list (name/title/company snapshots + ICP scores). Members are capped; use for inspecting who is in a list.",
      parameters: {
        type: "object",
        properties: { listId: { type: "string", description: "The list id." } },
        required: ["listId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_icp",
      description:
        "The workspace's Ideal Customer Profile config (industries, countries, seniorities, titles, keywords, employee range).",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "list_sequences",
      description: "All outbound sequences (cadences) in the workspace with their status.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_sequence",
      description: "A single sequence with its ordered steps.",
      parameters: {
        type: "object",
        properties: { sequenceId: { type: "string", description: "The sequence id." } },
        required: ["sequenceId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_sequence_analytics",
      description:
        "Per-step funnel and enrollment summary for a sequence (sent, opened, replied, bounced, etc.).",
      parameters: {
        type: "object",
        properties: { sequenceId: { type: "string", description: "The sequence id." } },
        required: ["sequenceId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_inboxes",
      description:
        "Sending inboxes with health/warmup status and today's send counts (secrets excluded).",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_inbox_unread_counts",
      description: "Count of inbox threads by status (new/replied/bounced/meeting_booked/closed).",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "list_threads",
      description:
        "Inbox conversation threads with prospect hints. Filter by status and paginate.",
      parameters: {
        type: "object",
        properties: {
          status: {
            type: "string",
            enum: ["new", "replied", "bounced", "meeting_booked", "closed"],
            description: "Optional status filter.",
          },
          limit: { type: "number", description: "Max threads (1-50). Default 25." },
          offset: { type: "number", description: "Rows to skip. Default 0." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_thread",
      description:
        "Full context + messages for one inbox thread (prospect, sequence, and message history).",
      parameters: {
        type: "object",
        properties: { threadId: { type: "string", description: "The thread id (uuid)." } },
        required: ["threadId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_deliverability",
      description:
        "30-day deliverability metrics: warmup progress, bounce/spam rates, and summary health.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "list_ai_drafts",
      description:
        "AI-generated email drafts and their review status (pending_review/edited/approved/rejected/sent).",
      parameters: {
        type: "object",
        properties: {
          status: {
            type: "string",
            enum: ["pending_review", "edited", "approved", "rejected", "sent"],
            description: "Optional status filter.",
          },
          limit: { type: "number", description: "Max drafts (1-50). Default 25." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_integrations",
      description: "Connected integrations (CRM, etc.) and their connection status (no secrets).",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "list_team_members",
      description: "Workspace team members with their roles.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "list_invoices",
      description: "Paid credit-pack invoices for the workspace, grouped by month.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "export_dataset",
      description:
        "Generate a downloadable CSV export of a workspace dataset (opens in Excel). The file is created server-side and a download button is shown in the UI automatically — you must NOT include download URLs, markdown links, or CSV contents in your reply. Just briefly confirm the export is ready.",
      parameters: {
        type: "object",
        properties: {
          dataset: {
            type: "string",
            enum: [...EXPORT_DATASETS],
            description:
              "Which dataset to export: credit_transactions (full ledger), credit_by_action, credit_daily, list_members (needs listId), sequences, ai_drafts, inbox_threads.",
          },
          listId: {
            type: "string",
            description: "Required only when dataset is 'list_members'.",
          },
          days: {
            type: "number",
            description: "Optional lookback window (7-90) for credit_by_action / credit_daily.",
          },
        },
        required: ["dataset"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_prospects",
      description:
        "FREE preview search of the prospect corpus (does NOT spend credits). Use for 'find leads', 'who matches ICP', sample people/companies. Returns up to 10 summaries. For full search UI, navigate to /prospects/search.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Free-text query (name, title, company, keywords).",
          },
          industry: { type: "string", description: "Optional industry filter." },
          country: { type: "string", description: "Optional country code/name filter." },
          seniority: { type: "string", description: "Optional seniority filter." },
          title: { type: "string", description: "Optional job title filter." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_prospect",
      description:
        "Load one prospect/company detail by prospectId (title, company, scores, signals, etc.).",
      parameters: {
        type: "object",
        properties: { prospectId: { type: "string", description: "The prospect id." } },
        required: ["prospectId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_enrichment_jobs",
      description:
        "Recent enrichment / scoring jobs for the workspace (status, prospect, credits).",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Max jobs (1-50). Default 20." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_cro_summary",
      description:
        "ADMIN ONLY — exec rollup for CRO Copilot: company/contact/open-deal counts, pipeline value, overdue tasks, stale deals (no update in 14+ days), and rep activity over the last 7 days. Only available when the agent is 'cro' and the caller is owner/admin.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "list_app_routes",
      description:
        "Catalog of important in-app routes and what each screen is for. Use before suggesting navigation.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_regional_selling_brief",
      description:
        "Retrieve fact-checked regional/country sales intelligence, buyer economics, local etiquette, channel policy (email vs LinkedIn), telecom regulations (calling hours), and privacy compliance (GDPR/CCPA) for a target country or region.",
      parameters: {
        type: "object",
        properties: {
          country: {
            type: "string",
            description: "Country name or ISO code (e.g. 'Germany', 'US', 'GBR', 'Japan').",
          },
          industry: {
            type: "string",
            description: "Optional industry or sector name (e.g. 'Information', 'saas', 'healthcare', 'finance').",
          },
        },
        required: ["country"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_market_tam",
      description:
        "Retrieve the Total Addressable Market (TAM) — target accounts, annual revenue TAM in USD, and total business establishment count with official data sources — for a target country and industry sector.",
      parameters: {
        type: "object",
        properties: {
          country: {
            type: "string",
            description: "Country name or ISO code (e.g. 'US', 'United States', 'GB', 'UK').",
          },
          industry: {
            type: "string",
            description: "NAICS code or industry sector (e.g. '51', 'Information', 'saas', '54', 'healthcare').",
          },
          icpFitPct: {
            type: "number",
            description: "Optional custom ICP fit % (e.g. 0.10 for 10%). Defaults to 0.10.",
          },
          acvUsd: {
            type: "number",
            description: "Optional custom Average Contract Value in USD (e.g. 25000). Defaults to 25000.",
          },
        },
        required: ["country", "industry"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_outbound_sequence",
      description:
        "Create, save, and draft a new multi-step outbound sales cadence/sequence directly in the workspace database. Use this whenever the user asks to create, build, draft, or set up an outreach sequence. " +
        "Include EVERY step the user asked for — if they ask for 14 steps, send 14 steps, never a shorter summary. " +
        "Conditions/branches: add a step with stepType \"condition\" (with conditionType and conditionWaitDays) and put the " +
        "steps that depend on it INSIDE its \"yes\" array (condition met) and \"no\" array (not met) — at least one step in each. " +
        "Top-level steps after a condition run for everyone once the branch finishes. Never put a condition inside yes/no. " +
        "The step count includes every step object, nested ones too. End with a \"goal\" step.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Name for the sequence (e.g. 'Healthcare SaaS India — Direct Outreach').",
          },
          steps: {
            type: "array",
            description: "List of sequence steps in chronological order.",
            items: {
              type: "object",
              properties: {
                stepType: {
                  type: "string",
                  enum: ["email", "linkedin", "whatsapp", "call", "wait", "task", "condition", "goal"],
                  description:
                    "Step channel or action type. \"condition\" branches on prospect behaviour; \"goal\" marks the success end-point.",
                },
                delayDays: {
                  type: "number",
                  description: "Days to wait after the previous step (0 for first step and for condition/goal steps).",
                },
                conditionType: {
                  type: "string",
                  enum: [...CONDITION_TYPES],
                  description: "ONLY for condition steps: what to check (e.g. email_opened, email_replied, linkedin_invite_accepted).",
                },
                conditionWaitDays: {
                  type: "number",
                  description: "ONLY for condition steps: days to wait for the condition before taking the NO path (1–30).",
                },
                yes: {
                  type: "array",
                  items: { type: "object" },
                  description: "ONLY for condition steps: the steps (same fields as here) that run when the condition is met.",
                },
                no: {
                  type: "array",
                  items: { type: "object" },
                  description: "ONLY for condition steps: the steps (same fields as here) that run when the condition is not met.",
                },
                branch: {
                  type: "string",
                  enum: ["yes", "no"],
                  description:
                    "Alternative to yes/no arrays: set on top-level steps right after a condition (\"yes\" = condition met, \"no\" = not met). Prefer the yes/no arrays.",
                },
                goalLabel: {
                  type: "string",
                  description: "ONLY for goal steps, e.g. \"Meeting booked\".",
                },
                subject: {
                  type: "string",
                  description: "Subject line for email steps (supports {{firstName}}, {{companyName}}).",
                },
                bodyTemplate: {
                  type: "string",
                  description:
                    "HTML email body or message text (supports {{firstName}}, {{companyName}}, {{senderName}}, {{unsubscribeUrl}}).",
                },
                linkedinAction: {
                  type: "string",
                  enum: ["connect", "message", "inmail", "like", "follow"],
                  description: "Specific action if stepType is linkedin.",
                },
              },
              required: ["stepType", "delayDays"],
            },
          },
        },
        required: ["name", "steps"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enroll_list",
      description:
        "Enroll every eligible prospect on a list into an active outbound sequence. Use this when the user asks to enroll, start, or launch outreach for a specific list into a specific sequence.",
      parameters: {
        type: "object",
        properties: {
          listId: { type: "string", description: "The list's ID." },
          sequenceId: { type: "string", description: "The sequence's ID." },
        },
        required: ["listId", "sequenceId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "start_enrichment_run",
      description:
        "Start an enrichment workbook run against a list of prospects. Use this when the user asks to enrich, run, or process a list through a workbook.",
      parameters: {
        type: "object",
        properties: {
          workbookId: { type: "string", description: "The enrichment workbook's ID." },
          listId: { type: "string", description: "The list's ID to pull target prospects from." },
          mode: {
            type: "string",
            enum: ["sample", "selected", "changed_rows", "scheduled"],
            description:
              "'sample' tests a handful of rows and is always allowed. The other modes require the workbook to already be active.",
          },
          selectedProspectIds: {
            type: "array",
            items: { type: "string" },
            description: "Required when mode is 'selected' — the exact prospect IDs to run.",
          },
        },
        required: ["workbookId", "listId", "mode"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "draft_content",
      description:
        "Generate an outreach email for one prospect and save it as a pending-review AI draft. Use this when the user asks to draft, write, or compose a message/email for a specific prospect.",
      parameters: {
        type: "object",
        properties: {
          prospectId: { type: "string", description: "The prospect this draft is for." },
          prompt: {
            type: "string",
            description: "What the email should say — tone, angle, offer, or context to reference.",
          },
        },
        required: ["prospectId", "prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "explain_score",
      description:
        "Explain why a prospect has the ICP/signal score they do — returns the per-dimension breakdown and contributing signals, not just the final number. Read-only, no confirmation needed.",
      parameters: {
        type: "object",
        properties: {
          prospectId: { type: "string", description: "The prospect to explain the score for." },
        },
        required: ["prospectId"],
      },
    },
  },
];

/**
 * Builds a runner bound to one workspace. Most handlers are read-only, but a handler that
 * mutates data, spends credits, or has an external side effect MUST register a `previewBuilders`
 * entry so its effects are gated behind an explicit user confirmation — see
 * `create_outbound_sequence` and `enroll_list` for the pattern. The db may be null (returns a
 * friendly error per call).
 */
/**
 * R19.2 — the "cro" agent's tool set is a real allowlist, enforced both in what's offered to the
 * model (`tools`) and at dispatch (`run`) — not just get_cro_summary's own isAdmin check, which
 * only ever gated that one tool while every other read-only workspace tool (get_thread,
 * list_ai_drafts, export_dataset, …) stayed reachable. Only aggregate/admin-scoped tools belong
 * here; nothing here mutates data.
 */
const CRO_AGENT_TOOLS = new Set(["get_cro_summary", "list_app_routes"]);

export function createWorkspaceToolRunner(
  db: Db | null,
  config: Env,
  workspaceId: string,
  /** R19.2 — gates the get_cro_summary tool. Only owner/admin callers should pass true. */
  isAdmin = false,
  /** R19.2 — "cro" restricts both the offered tool list and dispatch to CRO_AGENT_TOOLS. */
  agent: "skout" | "dexter" | "cro" = "skout",
  /** §8.13 — actor for the tool-call audit trail (policy_decisions.detail). Optional: audit is best-effort. */
  userId?: string,
  /**
   * §8.13 — the chat's "Auto" toggle. It is a request, not a grant: a mutating tool runs without a
   * confirm only when the workspace's Policy Gateway mode for that action is "auto" (set by an
   * owner/admin). Otherwise the tool returns a preview exactly as in Ask mode.
   */
  autoModeRequested = false,
  /** §8.13 SP-06 — orthogonal to `agent`: when a persona declares `allowedToolNames`, tool
   * visibility/dispatch is narrowed the same way CRO_AGENT_TOOLS narrows the "cro" agent —
   * composes with (never loosens) any agent-level restriction already in effect. */
  persona?: CopilotPersona
): WorkspaceToolRunner {
  const personaDef = getCopilotPersonaDef(persona);
  const personaToolNames = personaDef?.allowedToolNames ? new Set(personaDef.allowedToolNames) : null;
  const analytics = createAnalyticsService(db, config);
  const dashboard = createDashboardService(db, config);
  const enrichment = buildEnrichmentService(db, config);
  const sequence = buildSequenceService(db);
  const inbox = buildInboxService(db, config);
  const integrations = createIntegrationService(db, config);
  const workspace = db ? createWorkspaceService(db) : null;
  const drafts = db ? buildAiDraftService(db) : null;
  const billing = db ? createBillingService(db, config) : null;
  const team = db ? createTeamService(db) : null;
  const search = db ? createSearchService(config, db) : createSearchService(config, {} as any); // db might be null in some cases
  const regionalBrief = db ? createRegionalBriefService(db) : null;
  const tamService = db ? createCountryIndustryTamService(db) : null;

  const createdExports: ExportArtifact[] = [];
  const createdSequenceIds: string[] = [];
  let pendingToolPreview: ToolActionPreview | null = null;

  const handlers: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
    get_workspace_overview: async () => {
      if (!db) throw new Error("database_unavailable");
      const value = await dashboard.getSummary(workspaceId);
      return evidenceClaim(db, workspaceId, "get_workspace_overview", "workspace", workspaceId, value);
    },

    get_cro_summary: async () => {
      if (!isAdmin) throw new Error("get_cro_summary is admin-only");
      if (!db) throw new Error("database_unavailable");
      const value = await computeCroSummary(db, workspaceId);
      return evidenceClaim(db, workspaceId, "get_cro_summary", "workspace", workspaceId, value);
    },

    get_credit_analytics: async (args) => {
      if (!db) throw new Error("database_unavailable");
      const days = clampInt(args.days, 30, 7, 90);
      const report = await analytics.getReport(workspaceId, days);
      const value = {
        period: report.period,
        credits: report.credits,
        enrichment: report.enrichment,
        lists: report.lists,
      };
      return evidenceClaim(db, workspaceId, "get_credit_analytics", "workspace", workspaceId, value);
    },

    get_credit_transactions: (args) => {
      if (!workspace) throw new Error("database_unavailable");
      const limit = clampInt(args.limit, 25, 1, MAX_ROWS);
      const offset = clampInt(args.offset, 0, 0, 100_000);
      return workspace.getCreditTransactions(workspaceId, limit, offset);
    },

    list_lists: () => enrichment.listLists(workspaceId),

    get_list_detail: async (args) => {
      const listId = String(args.listId ?? "");
      if (!listId) throw new Error("listId is required");
      const detail = await enrichment.getListDetail(workspaceId, listId);
      if (!detail) return null;
      const members = Array.isArray(detail.members) ? detail.members : [];
      return {
        list: detail.list,
        memberCount: members.length,
        members: members.slice(0, MAX_ROWS),
      };
    },

    get_icp: () => getWorkspaceIcp(db, workspaceId),

    list_sequences: () => {
      if (!sequence) throw new Error("database_unavailable");
      return sequence.listSequences(workspaceId);
    },

    get_sequence: (args) => {
      if (!sequence) throw new Error("database_unavailable");
      const id = String(args.sequenceId ?? "");
      if (!id) throw new Error("sequenceId is required");
      return sequence.getSequenceById(workspaceId, id);
    },

    get_sequence_analytics: async (args) => {
      if (!sequence) throw new Error("database_unavailable");
      if (!db) throw new Error("database_unavailable");
      const id = String(args.sequenceId ?? "");
      if (!id) throw new Error("sequenceId is required");
      const value = await sequence.getAnalytics(workspaceId, id);
      return evidenceClaim(db, workspaceId, "get_sequence_analytics", "sequence", id, value);
    },

    list_inboxes: () => {
      if (!inbox) throw new Error("database_unavailable");
      return inbox.listInboxes(workspaceId);
    },

    get_inbox_unread_counts: () => {
      if (!inbox) throw new Error("database_unavailable");
      return inbox.getUnreadCounts(workspaceId);
    },

    list_threads: (args) => {
      if (!inbox) throw new Error("database_unavailable");
      const limit = clampInt(args.limit, 25, 1, MAX_ROWS);
      const offset = clampInt(args.offset, 0, 0, 100_000);
      const status = typeof args.status === "string" ? args.status : undefined;
      return inbox.listThreads(workspaceId, {
        limit,
        offset,
        ...(status ? { status: status as never } : {}),
      });
    },

    get_thread: async (args) => {
      if (!inbox) throw new Error("database_unavailable");
      const threadId = String(args.threadId ?? "");
      if (!threadId) throw new Error("threadId is required");
      const [context, messages] = await Promise.all([
        inbox.getThreadContext(workspaceId, threadId),
        inbox.listMessages(workspaceId, threadId, { limit: MAX_ROWS, offset: 0 }),
      ]);
      if (!context) return null;
      return { context, messages };
    },

    get_deliverability: async () => {
      if (!db) throw new Error("database_unavailable");
      const value = await getDeliverabilityMetrics(db, workspaceId);
      return evidenceClaim(db, workspaceId, "get_deliverability", "workspace", workspaceId, value);
    },

    list_ai_drafts: (args) => {
      if (!drafts) throw new Error("database_unavailable");
      const limit = clampInt(args.limit, 25, 1, MAX_ROWS);
      const status = typeof args.status === "string" ? args.status : undefined;
      return drafts.list(workspaceId, {
        limit,
        ...(status ? { status: status as never } : {}),
      });
    },

    list_integrations: () => integrations.list(workspaceId),

    list_team_members: () => {
      if (!team) throw new Error("database_unavailable");
      return team.listMembers(workspaceId);
    },

    list_invoices: () => {
      if (!billing) throw new Error("database_unavailable");
      return billing.listInvoices(workspaceId);
    },

    export_dataset: async (args) => {
      const dataset = String(args.dataset ?? "") as ExportDataset;
      if (!EXPORT_DATASETS.includes(dataset)) {
        throw new Error(`unknown_dataset:${dataset}`);
      }
      const built = await buildDatasetCsv(db, config, workspaceId, dataset, {
        listId: typeof args.listId === "string" ? args.listId : undefined,
        days: typeof args.days === "number" ? args.days : undefined,
      });
      if (!built) return { empty: true, message: "No rows to export for this dataset." };
      const artifact = await storeAiExport(config, workspaceId, dataset, built);
      createdExports.push(artifact);
      // Return only metadata to the model — the UI surfaces a download button.
      return {
        dataset: artifact.dataset,
        filename: artifact.filename,
        rowCount: artifact.rowCount,
        ready: true,
      };
    },

    search_prospects: async (args) => {
      const query = typeof args.query === "string" ? args.query.trim() : undefined;
      const filters: {
        industry?: string;
        country?: string;
        seniority?: z.infer<typeof seniorityEnum>;
        jobTitle?: string;
      } = {};
      if (typeof args.industry === "string" && args.industry.trim())
        filters.industry = args.industry.trim();
      if (typeof args.country === "string" && args.country.trim())
        filters.country = args.country.trim();
      if (typeof args.title === "string" && args.title.trim()) filters.jobTitle = args.title.trim();
      const seniorityRaw = typeof args.seniority === "string" ? args.seniority.trim() : "";
      if ((seniorityEnum.options as readonly string[]).includes(seniorityRaw)) {
        filters.seniority = seniorityRaw as z.infer<typeof seniorityEnum>;
      }

      const result = await search.searchProspects(
        {
          query: query || undefined,
          filters: Object.keys(filters).length ? filters : undefined,
          page: 1,
          pageSize: 10,
        },
        { workspaceId }
      );

      return {
        freePreview: true,
        creditsCharged: 0,
        total: result.total,
        source: result.source,
        results: result.results.map((p) => ({
          prospectId: p.prospectId,
          fullName: p.fullName,
          title: p.title,
          companyName: p.companyName,
          companyDomain: p.companyDomain,
          industry: p.industry,
          country: p.country,
          seniority: p.seniority,
          icpScore: p.icpScore ?? null,
        })),
        hint: "Open /prospects/search for full filters and paid pagination.",
      };
    },

    get_prospect: async (args) => {
      const prospectId = String(args.prospectId ?? "").trim();
      if (!prospectId) throw new Error("prospectId is required");
      const detail = await search.getProspectById(prospectId, workspaceId);
      if (!detail) return null;
      return {
        prospectId: detail.prospectId,
        fullName: detail.fullName,
        title: detail.title,
        seniority: detail.seniority,
        email: detail.email,
        companyName: detail.companyName,
        companyDomain: detail.companyDomain,
        industry: detail.industry,
        country: detail.country,
        employeeCount: detail.employeeCount,
        icpScore: detail.icpScore,
        intentScore: detail.intentScore,
        outreachReadiness: detail.outreachReadiness,
        painPoints: detail.painPoints,
        signals: detail.signals,
        linkedinUrl: detail.linkedinUrl,
      };
    },

    list_enrichment_jobs: async (args) => {
      const limit = clampInt(args.limit, 20, 1, MAX_ROWS);
      const jobs = await enrichment.listJobs(workspaceId);
      return jobs.slice(0, limit).map((j) => ({
        id: j.id,
        prospectId: j.prospectId,
        status: j.status,
        creditsUsed: j.creditsUsed,
        queuedAt: j.queuedAt,
        completedAt: j.completedAt,
        errorMessage: j.errorMessage,
      }));
    },

    list_app_routes: async () => APP_ROUTES,

    get_regional_selling_brief: async (args) => {
      if (!regionalBrief) throw new Error("database_unavailable");
      if (!db) throw new Error("database_unavailable");
      const country = String(args.country ?? "").trim();
      const industry = args.industry ? String(args.industry).trim() : undefined;
      if (!country) return { error: "country is required" };
      const value = await regionalBrief.resolveRegionalBrief({ countryIso: country, industry, workspaceId });
      return evidenceClaim(
        db,
        workspaceId,
        "get_regional_selling_brief",
        "regional_brief",
        `${country}:${industry ?? "*"}`,
        value
      );
    },

    get_market_tam: async (args) => {
      if (!tamService) throw new Error("database_unavailable");
      if (!db) throw new Error("database_unavailable");
      const country = String(args.country ?? "").trim();
      const industry = String(args.industry ?? "").trim();
      if (!country || !industry) return { error: "country and industry are required" };
      const icpPct = typeof args.icpFitPct === "number" ? args.icpFitPct : undefined;
      const acvUsd = typeof args.acvUsd === "number" ? args.acvUsd : undefined;
      const value = await tamService.getTam({
        countryIso: country,
        naicsCode: industry,
        icpPctOverride: icpPct,
        acvUsdOverride: acvUsd,
      });
      return evidenceClaim(db, workspaceId, "get_market_tam", "country_industry_tam", `${country}:${industry}`, value);
    },

    create_outbound_sequence: async (args) => {
      if (!sequence) throw new Error("database_unavailable");
      const name =
        typeof args.name === "string" && args.name.trim() ? args.name.trim() : "Outbound Cadence";
      const rawSteps = Array.isArray(args.steps) ? (args.steps as Record<string, unknown>[]) : [];
      if (rawSteps.length === 0) {
        return { error: "at_least_one_step_required" };
      }
      const formattedSteps = ensureGoalEnd(normalizeGeneratedSteps(rawSteps, { fillDefaults: true }));

      const seq = await sequence.createGeneratedSequence(workspaceId, {
        name,
        source: "dexter",
        mode: "A",
        steps: formattedSteps,
      });

      createdSequenceIds.push(seq.id);

      return {
        success: true,
        sequenceId: seq.id,
        name: seq.name,
        stepsCount: seq.steps.length,
        status: seq.status,
        path: `/sequences/${seq.id}`,
        message: `Sequence "${seq.name}" with ${seq.steps.length} steps created successfully in your workspace!`,
      };
    },

    enroll_list: async (args) => {
      if (!db) throw new Error("database_unavailable");
      const listId = String(args.listId ?? "");
      const sequenceId = String(args.sequenceId ?? "");
      if (!listId || !sequenceId) return { error: "listId and sequenceId are required" };
      if (!userId) return { error: "actor_unknown" };
      return enrollListWithSideEffects(db, config, workspaceId, listId, sequenceId, userId, agent);
    },

    start_enrichment_run: async (args) => {
      if (!db) throw new Error("database_unavailable");
      const workbookId = String(args.workbookId ?? "");
      const listId = String(args.listId ?? "");
      const mode = String(args.mode ?? "");
      if (!workbookId || !listId || !mode) return { error: "workbookId, listId, and mode are required" };
      if (!["sample", "selected", "changed_rows", "scheduled"].includes(mode)) {
        return { error: "invalid_mode" };
      }
      const selectedProspectIds = Array.isArray(args.selectedProspectIds)
        ? (args.selectedProspectIds as unknown[]).map(String)
        : undefined;
      // The same permission as the route that starts a run: the assistant gives nobody more than they have.
      if (userId) {
        const held = await getMemberPermissions(db, workspaceId, userId);
        if (!held.includes("enrichment:capture") || !held.includes("enrichment.run")) {
          return { error: "permission_denied", message: "You need permission to run enrichment to start a run." };
        }
      }
      try {
        const run = await startWorkbookRun(db, config, workspaceId, workbookId, {
          listId,
          mode: mode as "sample" | "selected" | "changed_rows" | "scheduled",
          selectedProspectIds,
        });
        // The run has started: a record that can't be written must not be reported as a run that didn't.
        await auditLegacyWorkbook(db, { workspaceId, userId: userId ?? null }, workbookId, "legacy_workbook.change_requested", { tool: "start_enrichment_run", runId: run.id }).catch((error) =>
          log.error("could not record a run the assistant started", undefined, { runId: run.id, error: error instanceof Error ? error.name : "unknown" })
        );
        return {
          success: true,
          runId: run.id,
          status: run.status,
          totalRows: run.totalRows,
          path: `/workbooks/${workbookId}/runs/${run.id}`,
          message: `Enrichment run started — processing ${run.totalRows} row(s).`,
        };
      } catch (err) {
        if (err instanceof WorkbookArchivedError) return { error: ARCHIVED_CODE, message: ARCHIVED_MESSAGE };
        return { error: err instanceof Error ? err.message : "failed_to_start_run" };
      }
    },

    draft_content: async (args) => {
      if (!db || !drafts) throw new Error("database_unavailable");
      const prospectId = String(args.prospectId ?? "").trim();
      const prompt = String(args.prompt ?? "").trim();
      if (!prospectId || !prompt) return { error: "prospectId and prompt are required" };

      const generated = await aiService.generateEmail(prompt, config.OPENROUTER_API_KEY);
      const draft = await drafts.create(workspaceId, {
        prospectId,
        subject: generated.subject,
        body: generated.html,
        model: resolveModel("email_generate"),
      });

      // F-22: an auto-approved draft is sent like one created on the drafts page, and the
      // message says what actually happened rather than always "pending review".
      const { draft: final, send } = await sendDraftIfApproved(db, config, workspaceId, draft);
      const message =
        final.status !== "approved" && final.status !== "sent"
          ? `Draft "${final.subject}" created and waiting for review.`
          : send?.sent
            ? `Draft "${final.subject}" was auto-approved by your workspace settings and sent.`
            : `Draft "${final.subject}" was auto-approved but not sent${send && !send.sent ? ` (${send.reason})` : ""}.`;
      return {
        success: true,
        draftId: final.id,
        subject: final.subject,
        status: final.status,
        sent: Boolean(send?.sent),
        path: "/ai/drafts",
        message,
      };
    },

    explain_score: async (args) => {
      if (!db) throw new Error("database_unavailable");
      const prospectId = String(args.prospectId ?? "").trim();
      if (!prospectId) return { error: "prospectId is required" };

      const prospect = await search.getProspectById(prospectId, workspaceId);
      if (!prospect) return { error: "prospect_not_found" };

      const icp = await getWorkspaceIcp(db, workspaceId);
      const icpVersion = await getWorkspaceIcpVersion(db, workspaceId);
      const scoreInput: ScoreInput = {
        prospectId: prospect.prospectId,
        fullName: prospect.fullName ?? undefined,
        title: prospect.title ?? undefined,
        seniority: prospect.seniority ?? undefined,
        industry: prospect.industry ?? undefined,
        country: prospect.country ?? undefined,
        employeeCount: prospect.employeeCount ?? undefined,
        companyDomain: prospect.companyDomain ?? undefined,
        signals: (prospect.signals ?? []).map((s) => s.type),
      };
      // Local heuristic scorer, not the LLM path (scoreProspectIcp) — this is a free, synchronous
      // re-derivation of the same weighting logic already used as apps/ai's fallback, appropriate
      // for a read-only "explain" tool that shouldn't itself cost credits or call an external model.
      const icpBreakdown = scoreIcpFitLocally(scoreInput, icp);

      const signalRows = await listSignalsForEntity(db, prospectId, { workspaceId, entityType: "prospect" });
      const weights = signalStackWeightsFromEnv(config);
      const signalStack = computeSignalStackScore(signalRows, { weights });

      const value = {
        prospectId,
        icp: {
          score: icpBreakdown.icpScore,
          band: icpBreakdown.icpBand,
          version: icpVersion,
          source: icpBreakdown.source,
          dimensions: icpBreakdown.dimensions,
          reasoning: icpBreakdown.reasoning,
        },
        signalStack: {
          score: signalStack.score,
          band: signalStack.band,
          distinctSignalTypes: signalStack.distinctSignalTypes,
          reachableDecisionMaker: signalStack.reachableDecisionMaker,
          contributingSignals: signalStack.contributingSignals,
          weights,
        },
      };
      return evidenceClaim(db, workspaceId, "explain_score", "prospect", prospectId, value);
    },
  };

  const previewBuilders: Record<string, (args: Record<string, unknown>) => ActionPreview | Promise<ActionPreview>> = {
    create_outbound_sequence: (args) => {
      const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : "Outbound Cadence";
      const rawSteps = Array.isArray(args.steps) ? (args.steps as Record<string, unknown>[]) : [];
      const sentSteps = normalizeGeneratedSteps(rawSteps, { fillDefaults: true });
      const steps = ensureGoalEnd(sentSteps);
      // Conditions with nothing on their yes/no paths go back to the model to fix before the user
      // ever sees a preview (thrown errors reach the model as the tool result). A missing final goal
      // is added automatically instead.
      const problems = validateSequenceStructure(steps);
      if (problems.length > 0) {
        throw new Error(
          `Fix the sequence and call create_outbound_sequence again: ${problems.join(" ")} ` +
            `Put the steps that depend on each condition inside its "yes" and "no" arrays.`
        );
      }
      return {
        toolName: "create_outbound_sequence",
        scope: `Create a new outbound sequence "${name}" with ${steps.length} step(s), including ${
          steps.filter((s) => s.stepType === "condition").length
        } condition(s).`,
        assumptions: [
          ...(sentSteps.length === 0 ? ["No steps provided — the sequence will fail validation."] : []),
          ...(steps.length > sentSteps.length ? ["A closing \"Meeting booked\" goal step is added at the end."] : []),
        ],
        // The added goal is a marker, not an action, so it doesn't count towards needing confirmation.
        affectedRecordCount: sentSteps.length,
        creditCost: 0,
        externalSideEffects: steps.some((s) => s.stepType === "linkedin")
          ? ["Will send LinkedIn actions once prospects are enrolled into this sequence"]
          : [],
      };
    },

    enroll_list: async (args) => {
      const listId = String(args.listId ?? "");
      const sequenceId = String(args.sequenceId ?? "");
      let memberCount = 0;
      if (db && listId) {
        const [row] = await db
          .select({ count: count() })
          .from(listMembers)
          .innerJoin(lists, eq(lists.id, listMembers.listId))
          .where(scopedTo(lists, workspaceId, eq(listMembers.listId, listId)));
        memberCount = row?.count ?? 0;
      }
      return {
        toolName: "enroll_list",
        scope: `Enroll ${memberCount} prospect(s) from this list into the sequence.`,
        assumptions: !listId || !sequenceId ? ["Missing listId or sequenceId — will fail validation."] : [],
        affectedRecordCount: memberCount,
        creditCost: 0,
        externalSideEffects: ["Enqueues outreach sends for each newly enrolled prospect", "Dispatches a prospect.enrolled webhook per enrollment"],
      };
    },

    start_enrichment_run: async (args) => {
      const workbookId = String(args.workbookId ?? "");
      const listId = String(args.listId ?? "");
      const mode = String(args.mode ?? "");
      let memberCount = 0;
      let budgetCreditsPerRun: number | null = null;
      if (db && listId) {
        const [row] = await db
          .select({ count: count() })
          .from(listMembers)
          .innerJoin(lists, eq(lists.id, listMembers.listId))
          .where(and(eq(listMembers.listId, listId), eq(lists.workspaceId, workspaceId)));
        memberCount = row?.count ?? 0;
      }
      if (db && workbookId) {
        const workbook = await getWorkbook(db, workspaceId, workbookId);
        budgetCreditsPerRun = workbook?.budgetCreditsPerRun ?? null;
      }
      const assumptions: string[] = [];
      if (!workbookId || !listId || !mode) assumptions.push("Missing workbookId, listId, or mode — will fail validation.");
      if (mode === "sample") assumptions.push("'sample' mode only processes a small test batch, not the full list count shown here.");
      return {
        toolName: "start_enrichment_run",
        scope: `Run the enrichment workbook against ~${memberCount} prospect(s) on this list (mode: ${mode || "unspecified"}).`,
        assumptions,
        affectedRecordCount: memberCount,
        creditCost: budgetCreditsPerRun ?? 0,
        externalSideEffects: ["Calls enrichment providers per row, consuming workspace credits"],
      };
    },

    draft_content: (args) => {
      const prospectId = String(args.prospectId ?? "");
      const prompt = String(args.prompt ?? "").trim();
      return {
        toolName: "draft_content",
        scope: prospectId
          ? `Draft an outreach email for prospect ${prospectId}: "${prompt.slice(0, 120)}"`
          : "Draft an outreach email.",
        assumptions: !prospectId || !prompt ? ["Missing prospectId or prompt — will fail validation."] : [],
        affectedRecordCount: 1,
        creditCost: 0,
        externalSideEffects: ["Calls the configured LLM provider to generate content", "Creates a pending-review AI draft"],
      };
    },
  };

  let tools =
    agent === "cro"
      ? WORKSPACE_TOOL_DEFS.filter((t) => t.type === "function" && CRO_AGENT_TOOLS.has(t.function.name))
      : WORKSPACE_TOOL_DEFS;
  if (personaToolNames) {
    tools = tools.filter((t) => t.type === "function" && personaToolNames.has(t.function.name));
  }

  return {
    tools,
    getCreatedExports: () => createdExports,
    getCreatedSequenceIds: () => createdSequenceIds,
    getPendingToolPreview: () => pendingToolPreview,
    async confirmPreview(previewId) {
      if (!userId) return { ok: false, status: 403, error: "actor_unknown" };
      let toolName: string;
      let storedArgs: Record<string, unknown>;
      let payloadHash: string;
      let approvalId: string | null = null;
      if (persistsApprovals(db)) {
        // Phase C — the preview is an approval request: one-shot, owner-only, payload-hash bound.
        const claimed = await claimApproval(db, { workspaceId, approvalId: previewId, userId });
        if (!claimed.ok) {
          const map = {
            not_found: [404, "preview_not_found"],
            not_yours: [404, "preview_not_yours"],
            not_pending: [404, "preview_not_found"],
            expired: [410, "preview_expired"],
            payload_changed: [409, "preview_changed"],
          } as const;
          const [status, error] = map[claimed.error];
          return { ok: false, status: status as 404 | 410, error };
        }
        if (!claimed.approval.actionKey.startsWith("copilot.")) return { ok: false, status: 404, error: "preview_not_found" };
        toolName = claimed.approval.actionKey.slice("copilot.".length);
        storedArgs = claimed.approval.payload as Record<string, unknown>;
        payloadHash = claimed.approval.payloadHash;
        approvalId = claimed.approval.id;
      } else {
        const taken = consumeToolPreview({ previewId, workspaceId, userId });
        if (!taken.ok) {
          return { ok: false, status: taken.error === "preview_expired" ? 410 : 404, error: taken.error };
        }
        ({ toolName, args: storedArgs, payloadHash } = taken.preview);
      }
      const settle = async (status: "executed" | "failed", result: unknown) => {
        if (approvalId && persistsApprovals(db)) await completeApproval(db, approvalId, { status, result }).catch(() => undefined);
      };
      const handler = handlers[toolName];
      if (!handler || !MUTATING_TOOL_NAMES.has(toolName)) return { ok: false, status: 404, error: "unknown_tool" };
      if (agent === "cro" && !CRO_AGENT_TOOLS.has(toolName)) return { ok: false, status: 403, error: "tool_not_available_for_agent" };

      let decisionId: string | undefined;
      if (db) {
        // A person clicked Confirm on this exact payload: that is the approval. Role limits still apply.
        let policy: ClassifyResult;
        try {
          policy = await classifyAndRecord(db, {
            workspaceId,
            actionKey: copilotToolActionKey(toolName),
            actorUserId: userId,
            priorApproval: true,
            detail: { tool: toolName, stage: "confirm", previewId, payloadHash },
          });
        } catch (err) {
          // Fail closed: no policy record, no side effect.
          const message = err instanceof Error ? err.message : String(err);
          log.warn("policy check failed at confirm", { tool: toolName, workspaceId, err: message });
          await settle("failed", { error: "policy_unavailable" });
          return { ok: false, status: 503, error: "policy_unavailable" };
        }
        if (policy.deniedBy) {
          await settle("failed", { error: policy.deniedBy });
          return { ok: false, status: 403, error: policy.deniedBy === "role" ? "not_allowed_for_your_role" : `refused_${policy.deniedBy}` };
        }
        decisionId = policy.decisionId;
      }
      try {
        const result = await handler(storedArgs);
        await settle("executed", { output: result });
        return { ok: true, toolName, output: serialize(result), decisionId };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn("confirmed workspace tool failed", { tool: toolName, workspaceId, err: message });
        await settle("failed", { error: message });
        return { ok: true, toolName, output: serialize({ error: message }), decisionId };
      }
    },
    async run(name, args) {
      if (agent === "cro" && !CRO_AGENT_TOOLS.has(name)) {
        log.warn("cro agent attempted a non-allowlisted tool call", { tool: name, workspaceId });
        return serialize({ error: `tool_not_available_for_agent:${name}` });
      }
      if (personaToolNames && !personaToolNames.has(name)) {
        log.warn("persona attempted a tool outside its allowlist", { tool: name, persona, workspaceId });
        return serialize({ error: `tool_not_available_for_persona:${name}` });
      }
      const handler = handlers[name];
      if (!handler) return serialize({ error: `unknown_tool:${name}` });

      const previewBuilder = previewBuilders[name];
      // Strip any model-supplied confirmation: the model can never confirm its own action.
      const { confirmed: _modelConfirm, ...execArgs } = args ?? {};
      if (previewBuilder) {
        const actionKey = copilotToolActionKey(name);
        let preview: ActionPreview;
        try {
          preview = await previewBuilder(execArgs);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log.warn("preview builder failed", { tool: name, workspaceId, err: message });
          return serialize({ error: message });
        }

        let policy: ClassifyResult | null = null;
        if (db) {
          try {
            policy = await classifyAndRecord(db, {
              workspaceId,
              actionKey,
              actorUserId: userId,
              // The model is acting for the user: an agent actor, refused the §8.3 namespaces.
              actorType: "agent",
              detail: { tool: name, stage: "preview", preview: preview as unknown as Record<string, unknown> },
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            log.warn("failed to record tool-call policy decision", { tool: name, workspaceId, err: message });
          }
        }
        if (policy?.deniedBy === "role") {
          return serialize({ error: "not_allowed_for_your_role", actionKey });
        }
        // Spending credits needs the same permissions as the run route; refuse before offering a
        // Confirm button the person could never use (the handler checks again at confirm time).
        if (name === "start_enrichment_run" && userId && persistsApprovals(db)) {
          const held = await getMemberPermissions(db, workspaceId, userId);
          if (!held.includes("enrichment:capture") || !held.includes("enrichment.run")) {
            return serialize({ error: "permission_denied", message: "You need permission to run enrichment to start a run." });
          }
        }
        if (policy?.deniedBy) {
          return serialize({ error: `not_allowed_${policy.deniedBy}`, actionKey });
        }

        const needsConfirm = requiresConfirmation(preview);
        // Auto mode runs without a confirm only when an admin set this action to "auto".
        const autoAllowed = autoModeRequested && policy?.outcome === "allowed";
        if (needsConfirm && !autoAllowed) {
          // Without a known user the preview is shown but cannot be confirmed (no previewId).
          if (userId && persistsApprovals(db)) {
            const meta = COPILOT_APPROVAL_META[name] ?? { kind: "content" as const, requiredPermission: null };
            const approval = await createApprovalRequest(db, {
              workspaceId,
              kind: meta.kind,
              actionKey: `copilot.${name}`,
              policyKey: actionKey,
              requestedBy: { type: "agent", id: `copilot:${agent}` },
              decidableByUserId: userId,
              payload: execArgs,
              preview: preview as unknown as Record<string, unknown>,
              policyDecisionId: policy?.decisionId ?? null,
              requiredPermission: meta.requiredPermission,
              ttlMs: COPILOT_APPROVAL_TTL_MS,
            });
            pendingToolPreview = { ...preview, args: approval.payload as Record<string, unknown>, previewId: approval.id };
          } else if (userId) {
            const stored = issueToolPreview({ workspaceId, userId, toolName: name, args: execArgs });
            pendingToolPreview = { ...preview, args: stored.args, previewId: stored.previewId };
          }
          return serialize({
            preview,
            requiresConfirmation: true,
            nextStep:
              "Nothing has happened yet. Describe this preview to the user in your reply and stop. The user confirms it with the Confirm button shown under your reply; you cannot confirm it yourself, and calling this tool again will only make a new preview.",
          });
        }
      }

      try {
        const result = await handler(execArgs);
        return serialize(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn("workspace tool failed", { tool: name, workspaceId, err: message });
        return serialize({ error: message });
      }
    },
  };
}