import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedTo } from "@skout/db";
import { HttpError } from "../utils/http.js";
import { incrJourneyMetric } from "./journey-metrics.js";

const { automationPolicies, policyDecisions, workspaceMembers, workspaceMemberRoles } = schema;

/**
 * D7 modes — distinct from sequence Mode A/B/C. Phase C adds "off" (autonomy Level 0: the action
 * is never taken; detection and logging only).
 */
export const AUTOMATION_MODES = ["off", "ask", "auto", "draft", "approve"] as const;
export type AutomationMode = (typeof AUTOMATION_MODES)[number];

/**
 * Phase C (review §8.2) — autonomy levels over the existing modes. Level 3 ("execute with
 * permission") is "approve": it runs once a person approved that exact payload.
 */
export const AUTONOMY_LEVELS: ReadonlyArray<{ level: number; name: string; mode: AutomationMode }> = [
  { level: 0, name: "Observe", mode: "off" },
  { level: 1, name: "Recommend", mode: "ask" },
  { level: 2, name: "Prepare", mode: "draft" },
  { level: 3, name: "Execute with permission", mode: "approve" },
  { level: 4, name: "Bounded autonomous", mode: "auto" },
];

export function modeForLevel(level: number): AutomationMode | null {
  return AUTONOMY_LEVELS.find((l) => l.level === level)?.mode ?? null;
}
export function levelForMode(mode: AutomationMode): number {
  return AUTONOMY_LEVELS.find((l) => l.mode === mode)?.level ?? 1;
}

/** Workspace-wide stop for unattended actions: while its mode is "off", nothing runs without a person. */
export const KILL_SWITCH_KEY = "autonomy.kill_switch";

/**
 * Review §8.3 — namespaces an agent may never act in, whatever the mode. A person can still ask
 * Copilot to draft such a change; an admin applies it through the normal UI.
 */
const AGENT_PROHIBITED_PREFIXES = [
  "automation_policy.",
  "autonomy.",
  "role.",
  "permission.",
  "integration.credentials.",
  "api_key.",
  "audit.",
  "export.",
  "workspace.settings.",
  "sso.",
  "scim.",
  "billing.",
  "delete.",
  "dexter_trigger.",
  "automation.graph.",
];

export function isProhibitedForAgents(actionKey: string): boolean {
  return AGENT_PROHIBITED_PREFIXES.some((p) => actionKey.startsWith(p));
}

export interface PolicyLimits {
  /** Most unattended runs of this action per UTC day; past it, runs need approval. */
  dailyCap?: number;
}

export const DEFAULT_ACTION_MODES: Record<string, AutomationMode> = {
  "dexter.chat_write": "ask",
  "dexter.enroll_list": "approve",
  "dexter.plan_invoke": "approve",
  "sequence.activate": "ask",
  "sequence.enroll": "auto",
  "activation_rule.fire": "draft",
  "ai.draft_auto_approve": "draft",
  "linkedin.voice_confirm": "approve",
  "enrichment.start_run": "ask",
  /** Automation approval node (COPS-10). Was missing, so it fell back to "ask" and an approved step paused again. */
  "workflow.step_approval": "approve",
  /** Phase D / N1 — a meeting-request reply creates a follow-up task (Level 2: prepared for approval). */
  "reply.create_task": "draft",
};

/**
 * Which Policy Gateway action key governs each Copilot mutating tool. Keeps the chat on the same
 * switches an admin sets in Agent governance, instead of an unlisted `tool:<name>` key.
 */
const COPILOT_TOOL_ACTION_KEYS: Record<string, string> = {
  create_outbound_sequence: "dexter.chat_write",
  draft_content: "dexter.chat_write",
  enroll_list: "dexter.enroll_list",
  start_enrichment_run: "enrichment.start_run",
};

export function copilotToolActionKey(toolName: string): string {
  return COPILOT_TOOL_ACTION_KEYS[toolName] ?? `tool:${toolName}`;
}

export function isAutomationMode(v: string): v is AutomationMode {
  return (AUTOMATION_MODES as readonly string[]).includes(v);
}

export async function getActionMode(
  db: Db,
  workspaceId: string,
  actionKey: string
): Promise<AutomationMode> {
  const [row] = await db
    .select()
    .from(automationPolicies)
    .where(scopedTo(automationPolicies, workspaceId, eq(automationPolicies.actionKey, actionKey)))
    .limit(1);
  if (row && isAutomationMode(row.mode)) return row.mode;
  return DEFAULT_ACTION_MODES[actionKey] ?? "ask";
}

/**
 * COPS-14 per-role tool permissions, kept pure for tests: owners always pass, no list means
 * everyone passes, otherwise the member needs one of the listed roles.
 */
export function roleAllowed(allowedRoleIds: string[] | null | undefined, heldRoleIds: string[], baseRole: string | null): boolean {
  if (!allowedRoleIds || allowedRoleIds.length === 0) return true;
  if (baseRole === "owner") return true;
  return heldRoleIds.some((r) => allowedRoleIds.includes(r));
}

async function actorMayRun(db: Db, workspaceId: string, actionKey: string, userId: string): Promise<boolean> {
  const [policy] = await db
    .select({ allowed: automationPolicies.allowedRoleIds })
    .from(automationPolicies)
    .where(scopedTo(automationPolicies, workspaceId, eq(automationPolicies.actionKey, actionKey)))
    .limit(1);
  const allowed = (policy?.allowed as string[] | null | undefined) ?? null;
  if (!allowed || allowed.length === 0) return true;
  const [member] = await db
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    .limit(1);
  const held = await db
    .select({ roleId: workspaceMemberRoles.roleId })
    .from(workspaceMemberRoles)
    .where(and(eq(workspaceMemberRoles.workspaceId, workspaceId), eq(workspaceMemberRoles.userId, userId)));
  return roleAllowed(allowed, held.map((h) => h.roleId), member?.role ?? null);
}

/** Sets which roles may run an action; null clears the limit. The mode is kept. */
export async function setActionRoles(db: Db, workspaceId: string, actionKey: string, allowedRoleIds: string[] | null, userId?: string) {
  const mode = await getActionMode(db, workspaceId, actionKey);
  const [row] = await db
    .insert(automationPolicies)
    .values({ workspaceId, actionKey, mode, allowedRoleIds, updatedBy: userId, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [automationPolicies.workspaceId, automationPolicies.actionKey],
      set: { allowedRoleIds, updatedBy: userId, updatedAt: new Date() },
    })
    .returning();
  return row!;
}

export async function upsertActionMode(
  db: Db,
  workspaceId: string,
  actionKey: string,
  mode: AutomationMode,
  userId?: string
) {
  const [row] = await db
    .insert(automationPolicies)
    .values({
      workspaceId,
      actionKey,
      mode,
      updatedBy: userId,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [automationPolicies.workspaceId, automationPolicies.actionKey],
      set: { mode, updatedBy: userId, updatedAt: new Date() },
    })
    .returning();
  return row!;
}

/** Phase C — sets an action's unattended-run limits (e.g. { dailyCap: 50 }); the mode is kept. */
export async function setActionLimits(db: Db, workspaceId: string, actionKey: string, limits: PolicyLimits, userId?: string) {
  const mode = await getActionMode(db, workspaceId, actionKey);
  const [row] = await db
    .insert(automationPolicies)
    .values({ workspaceId, actionKey, mode, limits, updatedBy: userId, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [automationPolicies.workspaceId, automationPolicies.actionKey],
      set: { limits, updatedBy: userId, updatedAt: new Date() },
    })
    .returning();
  return row!;
}

/** Phase C — every governed action with its autonomy level and limits, plus the kill switch. */
export async function getAutonomySettings(db: Db, workspaceId: string) {
  const rows = await db.select().from(automationPolicies).where(scopedTo(automationPolicies, workspaceId));
  const byKey = new Map(rows.map((r) => [r.actionKey, r]));
  const actions = Object.entries(DEFAULT_ACTION_MODES).map(([actionKey, defaultMode]) => {
    const row = byKey.get(actionKey);
    const mode = row && isAutomationMode(row.mode) ? row.mode : defaultMode;
    return {
      actionKey,
      mode,
      level: levelForMode(mode),
      defaultLevel: levelForMode(defaultMode),
      limits: ((row?.limits as PolicyLimits | null) ?? {}) as PolicyLimits,
      source: row ? ("workspace" as const) : ("default" as const),
    };
  });
  const killSwitch = byKey.get(KILL_SWITCH_KEY)?.mode === "off";
  return { killSwitch, levels: AUTONOMY_LEVELS, actions };
}

/** §8.1 onboarding "autonomy" step's three choices, matching the frontend wizard's copy. */
export const ONBOARDING_AUTONOMY_MODES = ["manual", "assisted", "autonomous"] as const;
export type OnboardingAutonomyMode = (typeof ONBOARDING_AUTONOMY_MODES)[number];

/**
 * SS-09 — the onboarding "autonomy" question was captured and stored on `workspace_icp.config`
 * but never actually reached the Policy Gateway that gates real automated actions
 * (`automation_policies` / `assertAllowed`), so the choice had no server-side effect. This turns
 * it into real `automation_policies` rows across every known action key:
 *
 *  - "manual" ("you approve every send and action") — only overrides the one action key whose
 *    system default is already "auto" (`sequence.enroll`), forcing it to "ask" too. Every other
 *    key's default is already ask/draft/approve (review required), so it's left alone rather
 *    than flattened — no reason to make an approve-gated action merely ask-gated.
 *  - "assisted" ("drafts and acts on routine steps, flags anything new") — this is exactly what
 *    DEFAULT_ACTION_MODES already encodes (routine sequence.enroll auto, riskier actions
 *    ask/approve/draft), so it clears any prior override back to those system defaults rather
 *    than writing anything.
 *  - "autonomous" ("sends and acts... without a per-item review") — forces every action key to
 *    "auto", including the ones that otherwise require approval.
 *
 * Called once, when onboarding actually completes (`onboarding.completedAt` set) — not on every
 * incremental wizard-step save.
 */
export async function applyOnboardingAutonomyMode(
  db: Db,
  workspaceId: string,
  autonomyMode: OnboardingAutonomyMode,
  userId?: string
): Promise<void> {
  const actionKeys = Object.keys(DEFAULT_ACTION_MODES);

  // Reset first, every time — switching autonomy levels must be able to revert a previous
  // level's override (e.g. autonomous's "auto" on dexter.plan_invoke), not just layer a new
  // one on top of whatever rows already exist.
  await db
    .delete(automationPolicies)
    .where(and(eq(automationPolicies.workspaceId, workspaceId), inArray(automationPolicies.actionKey, actionKeys)));

  if (autonomyMode === "assisted") return; // system defaults, no override rows needed

  const targetMode: AutomationMode = autonomyMode === "autonomous" ? "auto" : "ask";
  for (const actionKey of actionKeys) {
    if (autonomyMode === "manual" && DEFAULT_ACTION_MODES[actionKey] !== "auto") continue;
    await upsertActionMode(db, workspaceId, actionKey, targetMode, userId);
  }
}

export async function listPolicies(db: Db, workspaceId: string) {
  const rows = await db
    .select()
    .from(automationPolicies)
    .where(scopedTo(automationPolicies, workspaceId));
  const keys = new Set(rows.map((r) => r.actionKey));
  const defaults = Object.entries(DEFAULT_ACTION_MODES)
    .filter(([k]) => !keys.has(k))
    .map(([actionKey, mode]) => ({
      actionKey,
      mode,
      source: "default" as const,
    }));
  return {
    policies: rows.map((r) => ({
      id: r.id,
      actionKey: r.actionKey,
      mode: r.mode,
      allowedRoleIds: (r.allowedRoleIds as string[] | null) ?? null,
      source: "workspace" as const,
      updatedAt: r.updatedAt.toISOString(),
    })),
    defaults,
  };
}

export type ClassifyResult = {
  actionKey: string;
  mode: AutomationMode;
  outcome: "allowed" | "denied" | "staged" | "proposed";
  decisionId: string;
  /** Why it was refused beyond the mode itself: role, Level 0 ("off"), or an agent in a prohibited namespace. */
  deniedBy?: "role" | "off" | "prohibited_for_agents";
  /** Why an "auto" action was turned into "needs approval": the kill switch or the daily cap. */
  heldBy?: "kill_switch" | "daily_cap";
};

async function unattendedRunsToday(db: Db, workspaceId: string, actionKey: string): Promise<number> {
  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  const [row] = await db
    .select({ n: sql<string>`count(*)` })
    .from(policyDecisions)
    .where(
      and(
        eq(policyDecisions.workspaceId, workspaceId),
        eq(policyDecisions.actionKey, actionKey),
        eq(policyDecisions.outcome, "allowed"),
        sql`${policyDecisions.detail}->>'unattended' = 'true'`,
        gte(policyDecisions.createdAt, since)
      )
    );
  return Number(row?.n ?? 0);
}

async function policyLimits(db: Db, workspaceId: string, actionKey: string): Promise<PolicyLimits> {
  const [row] = await db
    .select({ limits: automationPolicies.limits })
    .from(automationPolicies)
    .where(scopedTo(automationPolicies, workspaceId, eq(automationPolicies.actionKey, actionKey)))
    .limit(1);
  return ((row?.limits as PolicyLimits | null) ?? {}) as PolicyLimits;
}

/**
 * Classify an action and persist an audit row. Call before side effects.
 * - off → denied (autonomy Level 0)
 * - auto → allowed, unless the workspace kill switch is on or today's cap is used up, in which
 *   case it is "denied" (needs approval) with heldBy set
 * - ask → proposed (caller must not execute)
 * - draft → staged (caller should create a draft / pending artifact)
 * - approve → denied until a prior approved decision exists (caller passes priorApproval=true)
 * - priorApproval=true → allowed in ask/draft/approve/auto: pass it only when a person actually
 *   approved this exact action (never as a constant); role limits still apply, and "off" still refuses.
 * - an agent actor is denied in the prohibited namespaces (review §8.3), whatever the mode.
 */
export async function classifyAndRecord(
  db: Db,
  opts: {
    workspaceId: string;
    actionKey: string;
    actorUserId?: string;
    entityType?: string;
    entityId?: string;
    detail?: Record<string, unknown>;
    /** When mode is approve, set true after human approval to allow invoke. */
    priorApproval?: boolean;
    /** Phase C — who is acting. "agent" is refused the prohibited namespaces. Default "user". */
    actorType?: "user" | "agent" | "system";
  }
): Promise<ClassifyResult> {
  const mode = await getActionMode(db, opts.workspaceId, opts.actionKey);
  let outcome: ClassifyResult["outcome"];
  let deniedBy: ClassifyResult["deniedBy"];
  let heldBy: ClassifyResult["heldBy"];
  let unattended = false;

  if (opts.actorType === "agent" && isProhibitedForAgents(opts.actionKey)) {
    outcome = "denied";
    deniedBy = "prohibited_for_agents";
  } else if (mode === "off") {
    outcome = "denied";
    deniedBy = "off";
  } else if (opts.priorApproval) {
    // A recorded human approval satisfies every mode that asks for one.
    outcome = "allowed";
  } else if (mode === "auto") {
    outcome = "allowed";
    unattended = true;
    if ((await getActionMode(db, opts.workspaceId, KILL_SWITCH_KEY)) === "off") {
      outcome = "denied";
      heldBy = "kill_switch";
    } else {
      const cap = (await policyLimits(db, opts.workspaceId, opts.actionKey)).dailyCap;
      if (typeof cap === "number" && cap >= 0 && (await unattendedRunsToday(db, opts.workspaceId, opts.actionKey)) >= cap) {
        outcome = "denied";
        heldBy = "daily_cap";
      }
    }
  } else if (mode === "draft") outcome = "staged";
  else if (mode === "approve") outcome = "denied";
  else outcome = "proposed";

  // A member without a permitted role is denied whatever the mode; system runs carry no actor.
  if (!deniedBy && opts.actorUserId && !(await actorMayRun(db, opts.workspaceId, opts.actionKey, opts.actorUserId))) {
    outcome = "denied";
    deniedBy = "role";
    heldBy = undefined;
  }

  const detail: Record<string, unknown> = { ...(opts.detail ?? {}) };
  if (deniedBy) detail.denied_by = deniedBy;
  if (heldBy) detail.held_by = heldBy;
  if (unattended && outcome === "allowed") detail.unattended = true;

  const [decision] = await db
    .insert(policyDecisions)
    .values({
      workspaceId: opts.workspaceId,
      actionKey: opts.actionKey,
      mode,
      outcome,
      actorUserId: opts.actorUserId,
      entityType: opts.entityType,
      entityId: opts.entityId,
      detail,
    })
    .returning();

  incrJourneyMetric("policyClassify");

  return {
    actionKey: opts.actionKey,
    mode,
    outcome,
    decisionId: decision!.id,
    ...(deniedBy ? { deniedBy } : {}),
    ...(heldBy ? { heldBy } : {}),
  };
}

export async function assertAllowed(
  db: Db,
  opts: Parameters<typeof classifyAndRecord>[1]
): Promise<ClassifyResult> {
  const result = await classifyAndRecord(db, opts);
  if (result.outcome === "denied") {
    throw new HttpError(
      result.deniedBy === "role"
        ? `Your role is not allowed to run ${opts.actionKey}`
        : result.deniedBy === "off"
          ? `${opts.actionKey} is turned off for this workspace`
          : result.deniedBy === "prohibited_for_agents"
            ? `Agents may not run ${opts.actionKey}`
            : `Policy Gateway denied action ${opts.actionKey} (mode=${result.mode}${result.heldBy ? `, ${result.heldBy}` : ""}; needs approval)`,
      403,
      { policy: result }
    );
  }
  if (result.outcome === "proposed") {
    throw new HttpError(
      `Policy Gateway requires Ask confirmation for ${opts.actionKey}`,
      409,
      { policy: result }
    );
  }
  return result;
}

export async function listDecisions(db: Db, workspaceId: string, limit = 50) {
  return db
    .select()
    .from(policyDecisions)
    .where(scopedTo(policyDecisions, workspaceId))
    .orderBy(desc(policyDecisions.createdAt))
    .limit(limit);
}
