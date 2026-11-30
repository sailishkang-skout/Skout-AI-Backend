import { and, eq } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { runColumnWaterfall, type ColumnInputs, type ColumnRequest, type ColumnResult, type CredentialSource } from "@skout/pal";
import { WORKBOOK_PROVIDERS_BY_OPERATION, managedOrderProblem, type WorkbookProviderOperation } from "@skout/shared";
import type { Env } from "../config/env.js";
import { getConfig } from "./cops-admin-config.service.js";
import { platformProviderKey, workbookAdapter, type WorkbookAdapter } from "./enrichment/provider-adapters.js";
import { loadWorkspaceProviderKeys } from "./enrichment/provider-connections.service.js";
import { isEmailIntelConfigured } from "./email-intel.service.js";
import { internalWorkspaceId } from "./ops-access.service.js";
import { createProviderCostRecorder, providerCallsFromAttempts } from "./provider-cost.service.js";
import { WorkbookV2Error } from "./workbook-v2.service.js";

/**
 * A workbook run's waterfall (WB2-042, WB2-044): the column's settings and Skout's managed order are resolved into one
 * provider order when the run starts, kept on the run, and used for every cell of it.
 *
 * Nothing here applies the old lead-score phone gate (WB2-041): a phone column looks up every row it is run for.
 */
const { workbooks, workbookRuns, workbookColumns } = schema;

export interface PlanStep {
  provider: string;
  /** "platform": one of Skout's. "workspace": the customer's own key. */
  source: CredentialSource;
}

/** Why a configured step is not in the order. */
export type SkipReason = "unsupported_operation" | "not_connected" | "not_configured";

/** SERVER ONLY: it names Skout's providers. Holds no key. */
export interface ProviderPlan {
  operation: WorkbookProviderOperation;
  steps: PlanStep[];
  /** For finding email: who verifies what is found. */
  verifiers: PlanStep[];
  skipped: Array<PlanStep & { reason: SkipReason }>;
  /** The column's quality rule and maximum as the run started with them. */
  rule: Record<string, unknown>;
  maxCredits: number | null;
  resolvedAt: string;
}

/** Skout's managed order for an operation, as CustomerOps last saved it; the default when it never has. */
export async function managedOrder(db: Db, config: Env, operation: WorkbookProviderOperation): Promise<string[]> {
  const internal = await internalWorkspaceId(db, config);
  // Read at every run start, so a change applies to the next run at once.
  const saved = internal ? await getConfig(db, internal, "workbook_waterfall", operation) : null;
  const providers = (saved?.value as { providers?: unknown } | undefined)?.providers;
  if (Array.isArray(providers) && !managedOrderProblem(operation, providers as string[])) return providers as string[];
  return [...WORKBOOK_PROVIDERS_BY_OPERATION[operation]];
}

const hasPlatformKey = (config: Env, provider: string) => (provider === "email-intel" ? isEmailIntelConfigured(config) : platformProviderKey(config, provider) !== null);

interface WaterfallColumn {
  operation: WorkbookProviderOperation;
  config: Record<string, unknown>;
}

/** The order a column's settings give right now. */
export async function assembleProviderPlan(db: Db, config: Env, workspaceId: string, column: WaterfallColumn, now = new Date()): Promise<ProviderPlan> {
  const { operation } = column;
  const steps = ((column.config.waterfall as { steps?: Array<{ source: "skout" | "own_key"; provider?: string; enabled: boolean }> } | undefined)?.steps ?? [{ source: "skout", enabled: true }]).filter(
    (step) => step.enabled
  );
  const own = await loadWorkspaceProviderKeys(db, config, workspaceId);
  const plan: ProviderPlan = {
    operation,
    steps: [],
    verifiers: [],
    skipped: [],
    rule: operation === "company_data" || operation === "linkedin_profile" ? { fields: column.config.fields } : ((column.config.quality as Record<string, unknown> | undefined) ?? {}),
    maxCredits: typeof column.config.maxCreditsPerRow === "number" ? column.config.maxCreditsPerRow : null,
    resolvedAt: now.toISOString(),
  };
  const add = (into: PlanStep[], step: PlanStep) => {
    if (!into.some((s) => s.provider === step.provider && s.source === step.source)) into.push(step);
  };
  /** Skout's providers for an operation that the server can call, in the managed order. */
  const managed = async (op: WorkbookProviderOperation, into: PlanStep[]) => {
    for (const provider of await managedOrder(db, config, op)) {
      if (hasPlatformKey(config, provider)) add(into, { provider, source: "platform" });
      else plan.skipped.push({ provider, source: "platform", reason: "not_configured" });
    }
  };
  const usable = WORKBOOK_PROVIDERS_BY_OPERATION[operation];
  for (const step of steps) {
    if (step.source === "skout") {
      await managed(operation, plan.steps);
      continue;
    }
    const wanted: PlanStep = { provider: step.provider!, source: "workspace" };
    if (!usable.includes(wanted.provider)) plan.skipped.push({ ...wanted, reason: "unsupported_operation" });
    else if (!own.has(wanted.provider as never)) plan.skipped.push({ ...wanted, reason: "not_connected" });
    else add(plan.steps, wanted);
  }
  if (operation === "find_email") {
    // With Skout data on, Skout's verifiers check what is found; with it off, only the workspace's own keys are used.
    if (steps.some((s) => s.source === "skout")) await managed("verify_email", plan.verifiers);
    else for (const provider of WORKBOOK_PROVIDERS_BY_OPERATION.verify_email) if (own.has(provider as never)) add(plan.verifiers, { provider, source: "workspace" });
  }
  return plan;
}

/**
 * The run's provider order: resolved from the column and the managed order the first time, then always the same, whatever
 * is changed while the run is going.
 */
export async function resolveRunProviderPlan(db: Db, config: Env, workspaceId: string, runId: string): Promise<ProviderPlan> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const [run] = await tx
      .select({ plan: workbookRuns.providerPlan, type: workbookColumns.type, operation: workbookColumns.operation, config: workbookColumns.config })
      .from(workbookRuns)
      .innerJoin(workbooks, eq(workbooks.id, workbookRuns.workbookId))
      .innerJoin(workbookColumns, and(eq(workbookColumns.workbookId, workbookRuns.workbookId), eq(workbookColumns.id, workbookRuns.columnId)))
      .where(and(eq(workbooks.workspaceId, workspaceId), eq(workbookRuns.id, runId)))
      // Two workers starting the same run resolve it once.
      .for("update", { of: workbookRuns })
      .limit(1);
    if (!run) throw new WorkbookV2Error("NOT_FOUND", 404, "Run not found");
    if (run.plan) return run.plan as unknown as ProviderPlan;
    if (run.type !== "enrichment") throw new WorkbookV2Error("COLUMN_NOT_RUNNABLE", 422, "Only an enrichment column has a provider order.");
    const plan = await assembleProviderPlan(tx, config, workspaceId, { operation: run.operation as WorkbookProviderOperation, config: run.config });
    await tx.update(workbookRuns).set({ providerPlan: plan as unknown as Record<string, unknown> }).where(eq(workbookRuns.id, runId));
    return plan;
  });
}

export interface RunProviders {
  providers: WorkbookAdapter[];
  verifiers: WorkbookAdapter[];
  /** The keys in use, so they can be removed from anything recorded. */
  secrets: string[];
}

/** The adapters for a run's order, with today's keys. A step whose key has since been removed is left out. */
export async function buildRunProviders(db: Db, config: Env, workspaceId: string, plan: ProviderPlan): Promise<RunProviders> {
  const own = await loadWorkspaceProviderKeys(db, config, workspaceId);
  const secrets = new Set<string>(own.values());
  const build = (steps: PlanStep[], operation: WorkbookProviderOperation) =>
    steps.flatMap((step) => {
      const platform = platformProviderKey(config, step.provider);
      if (platform) secrets.add(platform);
      return workbookAdapter(config, operation, step.provider, step.source, own.get(step.provider as never)) ?? [];
    });
  return { providers: build(plan.steps, plan.operation), verifiers: build(plan.verifiers, "verify_email"), secrets: [...secrets] };
}

/**
 * One cell of a run through the per-column waterfall (WB2-040). Every provider call is recorded for margin reporting
 * (BILL-5), with any key an error message quoted removed. The result still names providers: store it through
 * `cellFromResult` and never return it.
 */
export async function runWorkbookCell(
  db: Db,
  config: Env,
  input: { workspaceId: string; plan: ProviderPlan; run: RunProviders; inputs: ColumnInputs; creditsFor: (source: CredentialSource) => number }
): Promise<ColumnResult> {
  const { plan, run } = input;
  const result = await runColumnWaterfall({
    operation: plan.operation,
    inputs: input.inputs,
    creditsFor: input.creditsFor,
    providers: run.providers,
    verifiers: run.verifiers,
    rule: plan.rule,
    ...(plan.maxCredits === null ? {} : { maxCredits: plan.maxCredits }),
  } as unknown as ColumnRequest);
  for (const attempt of result.attempts) {
    if (attempt.detail) attempt.detail = run.secrets.reduce((text, secret) => text.split(secret).join("[REDACTED]"), attempt.detail);
  }
  await createProviderCostRecorder(db, config.PROVIDER_UNIT_COSTS_JSON)(providerCallsFromAttempts(result.attempts), { source: "enrichment", workspaceId: input.workspaceId });
  return result;
}
