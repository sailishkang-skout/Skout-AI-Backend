import { and, count, eq, isNull } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedTo, scopedById } from "@skout/db";
import { getProspectById, type OpenSearchConfig } from "@skout/opensearch";
import { createLogger } from "@skout/observability";
import { HttpError } from "../utils/http.js";
import type { Env } from "../config/env.js";
import { openSearchConfigFromEnv } from "../lib/opensearch-config.js";
import { snapshotFromCorpusDoc } from "../utils/verified-email.js";
import { buildEnrichmentService, type ProspectSnapshot } from "./enrichment/index.js";
import { buildListService } from "./list.service.js";
import { buildSequenceService } from "./sequence.service.js";
import { personalizeProspect } from "./personalize.service.js";
import { listSignalsForEntity } from "./signal.service.js";
import { applyPolicy } from "./intelligence-layer.service.js";
import { classifyAndRecord, getActionMode, type AutomationMode } from "./policy-gateway.service.js";
import { createApprovalRequest, settleApprovalByPayload } from "./approval-requests.service.js";

const { activationRules, activationRuleRuns, prospectActivations } = schema;
const log = createLogger("activation-rules.service");

/** R13.4 — hard cap on active rules per workspace; a deliberate guardrail, not a UX limit. */
export const MAX_ACTIVE_RULES_PER_WORKSPACE = 5;

export type TargetAction = "activate" | "add_to_list" | "enroll_sequence";

export interface ActivationRuleDto {
  id: string;
  workspaceId: string;
  name: string;
  scoreThreshold: number;
  signalType: string | null;
  /** SS-08 — 0-1 floor on the matching signal's own stack-weight; null = presence-only match. */
  minSignalStrength: number | null;
  targetAction: TargetAction;
  targetId: string | null;
  enabled: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ActivationRuleCreateInput {
  name: string;
  scoreThreshold: number;
  signalType?: string;
  /** SS-08 — only meaningful alongside `signalType`; ignored otherwise. */
  minSignalStrength?: number;
  targetAction: TargetAction;
  targetId?: string;
}

function toDto(row: typeof activationRules.$inferSelect): ActivationRuleDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    scoreThreshold: row.scoreThreshold,
    signalType: row.signalType,
    minSignalStrength: row.minSignalStrength,
    targetAction: row.targetAction as TargetAction,
    targetId: row.targetId,
    enabled: row.enabled,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listActivationRules(db: Db, workspaceId: string): Promise<ActivationRuleDto[]> {
  const rows = await db
    .select()
    .from(activationRules)
    .where(scopedTo(activationRules, workspaceId, isNull(activationRules.deletedAt)));
  return rows.map(toDto);
}

export async function createActivationRule(
  db: Db,
  workspaceId: string,
  createdBy: string | undefined,
  input: ActivationRuleCreateInput
): Promise<ActivationRuleDto> {
  if ((input.targetAction === "add_to_list" || input.targetAction === "enroll_sequence") && !input.targetId) {
    throw new HttpError(`targetId is required for targetAction=${input.targetAction}`, 400);
  }

  const [{ activeCount }] = await db
    .select({ activeCount: count() })
    .from(activationRules)
    .where(
      scopedTo(activationRules, workspaceId, eq(activationRules.enabled, true), isNull(activationRules.deletedAt))
    );
  if (Number(activeCount) >= MAX_ACTIVE_RULES_PER_WORKSPACE) {
    throw new HttpError(
      `Workspace already has ${MAX_ACTIVE_RULES_PER_WORKSPACE} active rules — the limit exists to keep automation reviewable. Disable one before adding another.`,
      422
    );
  }

  const [row] = await db
    .insert(activationRules)
    .values({
      workspaceId,
      name: input.name,
      scoreThreshold: input.scoreThreshold,
      signalType: input.signalType,
      minSignalStrength: input.minSignalStrength,
      targetAction: input.targetAction,
      targetId: input.targetId,
      createdBy,
    })
    .returning();
  return toDto(row);
}

export async function setActivationRuleEnabled(
  db: Db,
  workspaceId: string,
  id: string,
  enabled: boolean
): Promise<ActivationRuleDto | null> {
  if (enabled) {
    const [{ activeCount }] = await db
      .select({ activeCount: count() })
      .from(activationRules)
      .where(
        scopedTo(activationRules, workspaceId, eq(activationRules.enabled, true), isNull(activationRules.deletedAt))
      );
    if (Number(activeCount) >= MAX_ACTIVE_RULES_PER_WORKSPACE) {
      throw new HttpError(`Workspace already has ${MAX_ACTIVE_RULES_PER_WORKSPACE} active rules.`, 422);
    }
  }
  const [row] = await db
    .update(activationRules)
    .set({ enabled, updatedAt: new Date() })
    .where(scopedById(activationRules, workspaceId, id))
    .returning();
  return row ? toDto(row) : null;
}

export async function softDeleteActivationRule(db: Db, workspaceId: string, id: string): Promise<boolean> {
  const [row] = await db
    .update(activationRules)
    .set({ deletedAt: new Date(), enabled: false, updatedAt: new Date() })
    .where(scopedById(activationRules, workspaceId, id))
    .returning();
  return Boolean(row);
}

/**
 * R13.4 — decide which enabled rules match a prospect's score/signal, WITHOUT executing the
 * target action. Callers (e.g. the scoring pipeline, once wired) are responsible for actually
 * calling ListService.addMember / SequenceService.enroll / EnrichmentService.activate for each
 * matched rule and then calling `recordRuleRun` below to log it — kept as two steps so a rule
 * match is never silently un-auditable, and so this module doesn't reach into three unrelated
 * services' constructors just to decide a match.
 *
 * §6.0 — the actual matching decision now lives in intelligence-layer.service.ts's applyPolicy
 * (step 7 of the shared pipeline); this function is a thin DB-fetching wrapper around it.
 */
export async function matchActivationRules(
  db: Db,
  workspaceId: string,
  prospectScore: number,
  activeSignalTypes: string[],
  signalStrengthByType: Record<string, number> = {}
): Promise<ActivationRuleDto[]> {
  const rules = await listActivationRules(db, workspaceId);
  return applyPolicy(rules, prospectScore, activeSignalTypes, signalStrengthByType);
}

/** Log a rule firing (R13.4 AC: "every auto-action a rule takes is logged and reversible"). */
export async function recordRuleRun(
  db: Db,
  workspaceId: string,
  ruleId: string,
  prospectId: string,
  actionTaken: string
): Promise<void> {
  await db.insert(activationRuleRuns).values({ workspaceId, ruleId, prospectId, actionTaken });
}

/**
 * Reverse a logged run — R13.4 AC3 names "unenroll" / "remove from list" explicitly, so those two
 * target actions actually undo the effect (sequence.unenroll / list removeMember) before the run
 * is marked reversed. "activate" has no defined undo in the AC (there's no "deactivate" concept
 * in this codebase) — those runs are marked reversed for bookkeeping but `undone` comes back
 * false so callers can be honest about it rather than implying something was rolled back.
 *
 * If the undo action itself fails, the run is NOT marked reversed — better to leave it
 * re-triable than to record a reversal that didn't actually happen.
 */
export async function reverseRuleRun(
  db: Db,
  config: Env,
  workspaceId: string,
  runId: string
): Promise<{ reversed: boolean; undone: boolean } | null> {
  const [run] = await db
    .select()
    .from(activationRuleRuns)
    .where(scopedById(activationRuleRuns, workspaceId, runId))
    .limit(1);
  if (!run) return null;
  if (run.reversedAt) return { reversed: true, undone: false };
  // A held proposal never ran, so dismissing it has nothing to undo.
  if (isHeldAction(run.actionTaken)) {
    const [dismissed] = await db
      .update(activationRuleRuns)
      .set({ reversedAt: new Date() })
      .where(scopedById(activationRuleRuns, workspaceId, runId))
      .returning();
    await settleApprovalByPayload(db, workspaceId, ACTIVATION_RULE_RUN_ACTION, { runId }, { status: "rejected" }).catch(() => undefined);
    return dismissed ? { reversed: true, undone: false } : null;
  }

  const [rule] = await db.select().from(activationRules).where(eq(activationRules.id, run.ruleId)).limit(1);

  let undone = false;
  if (rule?.targetId) {
    if (rule.targetAction === "enroll_sequence") {
      const seqSvc = buildSequenceService(db);
      const result = seqSvc ? await seqSvc.unenroll(workspaceId, rule.targetId, run.prospectId) : null;
      undone = Boolean(result);
    } else if (rule.targetAction === "add_to_list") {
      const listSvc = buildListService(db, openSearchConfigFromEnv(config));
      undone = listSvc ? await listSvc.removeMember(workspaceId, rule.targetId, run.prospectId) : false;
    }
  }

  const [row] = await db
    .update(activationRuleRuns)
    .set({ reversedAt: new Date() })
    .where(scopedById(activationRuleRuns, workspaceId, runId))
    .returning();
  return row ? { reversed: true, undone } : null;
}

export async function listRuleRuns(db: Db, workspaceId: string, ruleId?: string) {
  return db
    .select()
    .from(activationRuleRuns)
    .where(scopedTo(activationRuleRuns, workspaceId, ruleId ? eq(activationRuleRuns.ruleId, ruleId) : undefined));
}

/**
 * Best-effort snapshot for the "activate" target action, which needs a full ProspectSnapshot
 * (companyDomain in particular). Prefers the workspace's already-activated snapshot (the common
 * case — a rule fires from the list-score pipeline, and list members are activated already), then
 * falls back to the OpenSearch corpus doc, then a minimal placeholder so activation never throws
 * for lack of enrichment data alone.
 */
async function buildSnapshotForActivate(
  db: Db,
  osCfg: OpenSearchConfig | null,
  workspaceId: string,
  prospectId: string
): Promise<ProspectSnapshot> {
  const [existing] = await db
    .select()
    .from(prospectActivations)
    .where(scopedTo(prospectActivations, workspaceId, eq(prospectActivations.prospectId, prospectId)))
    .limit(1);
  if (existing?.snapshot && typeof existing.snapshot === "object") {
    const snap = existing.snapshot as Record<string, unknown>;
    return {
      prospectId,
      // company_id is nullable since ENR-01 (discovery candidates may have no company yet).
      companyId: existing.companyId ?? undefined,
      companyDomain: typeof snap.companyDomain === "string" ? snap.companyDomain : existing.companyId ?? "",
      fullName: typeof snap.fullName === "string" ? snap.fullName : undefined,
      email: typeof snap.email === "string" ? snap.email : undefined,
      title: typeof snap.title === "string" ? snap.title : undefined,
      companyName: typeof snap.companyName === "string" ? snap.companyName : undefined,
      linkedinUrl: typeof snap.linkedinUrl === "string" ? snap.linkedinUrl : undefined,
      country: typeof snap.country === "string" ? snap.country : undefined,
    };
  }
  if (osCfg) {
    const doc = await getProspectById(osCfg, prospectId).catch(() => null);
    if (doc) {
      const snap = snapshotFromCorpusDoc(doc) as unknown as Record<string, unknown>;
      return {
        prospectId,
        companyDomain: typeof snap.companyDomain === "string" ? snap.companyDomain : prospectId,
        fullName: typeof snap.fullName === "string" ? snap.fullName : undefined,
        email: typeof snap.email === "string" ? snap.email : undefined,
        title: typeof snap.title === "string" ? snap.title : undefined,
        companyName: typeof snap.companyName === "string" ? snap.companyName : undefined,
        country: typeof snap.country === "string" ? snap.country : undefined,
      };
    }
  }
  return { prospectId, companyDomain: prospectId };
}

/** Runs the actual target action for one matched rule. Throws on failure — caller decides how to log it. */
async function executeRuleAction(
  db: Db,
  config: Env,
  workspaceId: string,
  rule: ActivationRuleDto,
  prospectId: string
): Promise<void> {
  switch (rule.targetAction) {
    case "activate": {
      const osCfg = openSearchConfigFromEnv(config);
      const snapshot = await buildSnapshotForActivate(db, osCfg, workspaceId, prospectId);
      const enrichmentSvc = buildEnrichmentService(db, config);
      await enrichmentSvc.activate(workspaceId, [snapshot]);
      return;
    }
    case "add_to_list": {
      if (!rule.targetId) throw new HttpError("add_to_list rule missing targetId", 422);
      const listSvc = buildListService(db, openSearchConfigFromEnv(config));
      if (!listSvc) throw new HttpError("list_service_unavailable", 503);
      const result = await listSvc.addMembers(workspaceId, rule.targetId, [{ prospectId }]);
      if (!result) throw new HttpError(`target list ${rule.targetId} not found`, 404);
      return;
    }
    case "enroll_sequence": {
      if (!rule.targetId) throw new HttpError("enroll_sequence rule missing targetId", 422);
      const seqSvc = buildSequenceService(db);
      if (!seqSvc) throw new HttpError("sequence_service_unavailable", 503);
      await seqSvc.enroll(rule.targetId, workspaceId, { prospectIds: [prospectId] });

      // R10.3 — a signal-triggered enrollment gets an AI draft citing the signal's own recorded
      // reason (evaluated evidence, not raw signal strength). Created pending_review, so the
      // existing HITL gate in sequence-enrollment.worker.ts still holds the send until a human
      // approves it — draft generation never bypasses that policy gate. Best-effort: a failure
      // here doesn't undo the enrollment or fail the rule run, just falls back to the sequence's
      // own template.
      if (rule.signalType) {
        try {
          const signalRecords = await listSignalsForEntity(db, prospectId, {
            workspaceId,
            entityType: "prospect",
            signalType: rule.signalType,
            limit: 1,
          });
          const reason = signalRecords[0]?.value?.reason;
          const osCfg = openSearchConfigFromEnv(config);
          const snapshot = await buildSnapshotForActivate(db, osCfg, workspaceId, prospectId);
          await personalizeProspect(db, config, workspaceId, {
            prospectId,
            fullName: snapshot.fullName,
            title: snapshot.title,
            companyDomain: snapshot.companyDomain,
            painPoints: typeof reason === "string" ? [reason] : [],
            companyCountry: snapshot.country,
          });
        } catch (err) {
          log.error("signal-triggered draft generation failed", err, {
            workspaceId,
            prospectId,
            signalType: rule.signalType,
          });
        }
      }
      return;
    }
  }
}

/**
 * R13.4 — the missing half of `matchActivationRules`: actually run the target action for every
 * matched rule and log each firing (auditable + reversible per the AC). Called from the scoring
 * pipeline (`list-score.runner.ts`) right after a prospect's score is computed.
 *
 * `activeSignalTypes` comes from the R11.2 unified signal store (see `list-score.runner.ts`,
 * which calls `listSignalsForEntity` before this) — rules with a `signalType` match against
 * whatever's currently active for the prospect; score-only rules are unaffected either way.
 *
 * `signalStrengthByType` (SS-08, optional) lets a rule additionally require its matching signal
 * clear a `minSignalStrength` floor (confidence * strength * recency), not just be present —
 * see signal.service.ts's `signalStrengthByType`. Omitted entirely by callers that don't compute
 * it, in which case every rule behaves exactly as it did before this existed.
 *
 * One rule's failure never blocks another's — each is caught and counted independently so a
 * single misconfigured target (e.g. a deleted list) can't silently swallow the rest.
 */
export async function executeActivationRules(
  db: Db,
  config: Env,
  workspaceId: string,
  prospectId: string,
  prospectScore: number,
  activeSignalTypes: string[] = [],
  signalStrengthByType: Record<string, number> = {}
): Promise<{ matched: number; executed: number; failed: number; held: number }> {
  const matches = await matchActivationRules(db, workspaceId, prospectScore, activeSignalTypes, signalStrengthByType);
  let executed = 0;
  let failed = 0;
  let held = 0;
  // R3 — the workspace's Policy Gateway mode for automated rule firing decides what runs unattended.
  const mode = matches.length > 0 ? await getActionMode(db, workspaceId, ACTIVATION_RULE_ACTION_KEY) : "auto";
  for (const rule of matches) {
    try {
      let decision = ruleFiringDecision(mode, rule.targetAction);
      if (decision === "skip") continue;
      if (decision === "execute" && mode === "auto") {
        // Phase C — an unattended firing still answers to the kill switch and the daily cap.
        const policy = await classifyAndRecord(db, {
          workspaceId,
          actionKey: ACTIVATION_RULE_ACTION_KEY,
          actorType: "system",
          entityType: "prospect",
          entityId: prospectId,
          detail: { ruleId: rule.id, targetAction: rule.targetAction },
        });
        if (policy.outcome !== "allowed") decision = "hold";
      }
      if (decision === "hold") {
        if (await holdRuleRun(db, workspaceId, rule, prospectId)) held++;
        continue;
      }
      await executeRuleAction(db, config, workspaceId, rule, prospectId);
      await recordRuleRun(db, workspaceId, rule.id, prospectId, rule.targetAction);
      executed++;
    } catch (err) {
      failed++;
      log.error("activation rule execution failed", err, {
        workspaceId,
        ruleId: rule.id,
        prospectId,
        targetAction: rule.targetAction,
      });
    }
  }
  return { matched: matches.length, executed, failed, held };
}

export const ACTIVATION_RULE_ACTION_KEY = "activation_rule.fire";
const HELD_PREFIX = "proposed:";

export function isHeldAction(actionTaken: string): boolean {
  return actionTaken.startsWith(HELD_PREFIX);
}

/**
 * R3 — what an automated rule firing may do under each Policy Gateway mode:
 *  - off (autonomy Level 0): nothing runs and nothing is held.
 *  - auto: every target action runs.
 *  - draft (the default): internal, reversible actions (activate, add to list) run; enrolling into
 *    outreach is held for a person to approve, because it leads to emails going out.
 *  - ask / approve: nothing runs; every firing is held for approval.
 */
export function ruleFiringDecision(mode: AutomationMode, targetAction: TargetAction): "execute" | "hold" | "skip" {
  if (mode === "off") return "skip";
  if (mode === "auto") return "execute";
  if (mode === "draft") return targetAction === "enroll_sequence" ? "hold" : "execute";
  return "hold";
}

/** Records a held firing once per (rule, prospect) while it is pending. Returns true when a new one was recorded. */
async function holdRuleRun(db: Db, workspaceId: string, rule: ActivationRuleDto, prospectId: string): Promise<boolean> {
  const heldAction = `${HELD_PREFIX}${rule.targetAction}`;
  const [pending] = await db
    .select({ id: activationRuleRuns.id })
    .from(activationRuleRuns)
    .where(
      scopedTo(
        activationRuleRuns,
        workspaceId,
        and(
          eq(activationRuleRuns.ruleId, rule.id),
          eq(activationRuleRuns.prospectId, prospectId),
          eq(activationRuleRuns.actionTaken, heldAction),
          isNull(activationRuleRuns.reversedAt)
        )
      )
    )
    .limit(1);
  if (pending) return false;
  const [run] = await db
    .insert(activationRuleRuns)
    .values({ workspaceId, ruleId: rule.id, prospectId, actionTaken: heldAction })
    .returning({ id: activationRuleRuns.id });
  // Phase C — the held firing also waits in the approvals inbox. Best-effort: the held run on the
  // rules page is the record of truth, so an inbox failure never loses the hold.
  await createApprovalRequest(db, {
    workspaceId,
    kind: rule.targetAction === "enroll_sequence" ? "enroll" : "crm_change",
    actionKey: ACTIVATION_RULE_RUN_ACTION,
    policyKey: ACTIVATION_RULE_ACTION_KEY,
    requestedBy: { type: "system", id: `activation_rule:${rule.id}` },
    payload: { runId: run!.id, ruleId: rule.id, prospectId, targetAction: rule.targetAction, targetId: rule.targetId ?? null },
    preview: {
      scope: `Rule "${rule.name}" wants to ${RULE_ACTION_LABEL[rule.targetAction]} prospect ${prospectId}.`,
      affectedRecordCount: 1,
      externalSideEffects: rule.targetAction === "enroll_sequence" ? ["Sends the sequence's emails on its schedule"] : [],
      reversible: rule.targetAction !== "activate",
    },
    requiredPermission: rule.targetAction === "enroll_sequence" ? "sequences:send" : "automation:manage",
  }).catch((err: unknown) => log.warn("could not add held rule firing to the approvals inbox", { runId: run!.id, err: String(err) }));
  return true;
}

export const ACTIVATION_RULE_RUN_ACTION = "activation_rule.run";
const RULE_ACTION_LABEL: Record<TargetAction, string> = {
  activate: "activate",
  add_to_list: "add to a list",
  enroll_sequence: "enroll into a sequence",
};

/**
 * R3 — a person approves a held firing: claim it (so two clicks cannot run it twice), run the
 * action, and record it as an ordinary run that can be reversed. On failure the hold is restored.
 */
export async function approveHeldRuleRun(
  db: Db,
  config: Env,
  workspaceId: string,
  runId: string,
  approverUserId?: string
): Promise<{ status: "approved" } | { status: "not_found" | "not_pending" }> {
  const [run] = await db
    .select()
    .from(activationRuleRuns)
    .where(scopedById(activationRuleRuns, workspaceId, runId))
    .limit(1);
  if (!run) return { status: "not_found" };
  if (!isHeldAction(run.actionTaken) || run.reversedAt) return { status: "not_pending" };
  const action = run.actionTaken.slice(HELD_PREFIX.length) as TargetAction;

  const [claimed] = await db
    .update(activationRuleRuns)
    .set({ actionTaken: `approving:${action}` })
    .where(and(scopedById(activationRuleRuns, workspaceId, runId), eq(activationRuleRuns.actionTaken, run.actionTaken)))
    .returning();
  if (!claimed) return { status: "not_pending" };

  try {
    const rule = (await listActivationRules(db, workspaceId)).find((r) => r.id === run.ruleId);
    if (!rule) throw new HttpError("rule_not_found", 404);
    await executeRuleAction(db, config, workspaceId, rule, run.prospectId);
  } catch (err) {
    await db
      .update(activationRuleRuns)
      .set({ actionTaken: run.actionTaken })
      .where(scopedById(activationRuleRuns, workspaceId, runId));
    throw err;
  }
  await db
    .update(activationRuleRuns)
    .set({ actionTaken: action })
    .where(scopedById(activationRuleRuns, workspaceId, runId));
  await settleApprovalByPayload(db, workspaceId, ACTIVATION_RULE_RUN_ACTION, { runId }, { status: "executed", userId: approverUserId ?? null }).catch(
    () => undefined
  );
  return { status: "approved" };
}
