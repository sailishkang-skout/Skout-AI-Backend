import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, not, or, sql, type SQL } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { getMemberPermissions } from "@skout/auth";
import { createLogger } from "@skout/observability";
import type { ColumnInputs, ColumnResult } from "@skout/pal";
import type { Env } from "../config/env.js";
import { creditsFor, type CellPrice } from "./workbook-billing.service.js";
import { SubscriptionRestrictedError } from "./cops-subscription-access.js";
import { recordCrmPush, recordRunFinished, recordRunStarted } from "./workbook-activity.service.js";
import { WORKBOOK_ENTITY } from "./workbook-activity-log.js";
import { writeCopsAudit } from "./cops-platform.service.js";
import { sameCellValue } from "./workbook-cell-compare.js";
import { recordCellChanges, trackingCellChanges } from "./workbook-cell-changes.js";
import { cellFromResult } from "./workbook-cell-provenance.js";
import { conditionHolds } from "./workbook-conditions.js";
import type { StoppedBy, WorkbookCreditHolds } from "./workbook-credit-holds.js";
import type { InputMapping } from "./workbook-inputs.js";
import type { ProviderThrottle } from "./workbook-provider-throttle.js";
import { earlierCells, findReusable, type EarlierCells, type Reused, type ReuseRule } from "./workbook-reuse.service.js";
import { conditionColumns, describePlan, hasValue, loadRunContext, planRows, prepared, readCells, readiness, rowInputs, type RunScope } from "./workbook-run-planner.js";
import { CONFIRM_ABOVE, refuseSpentConfirmation, useConfirmation } from "./workbook-action-confirmation.service.js";
import { ACTION_PERMISSIONS, buildAction, rowMark, type Action, type ActionInputs, type ActionResult, type ActionRow, type Attempt } from "./workbook-actions.service.js";
import { askAi, type AiColumnConfig } from "./workbook-ai.service.js";
import { aiAllowance, currentPeriod, meterAi, refundAi } from "./cops-usage.service.js";
import { refreshFormulas } from "./workbook-formulas.service.js";
import { HttpError } from "../utils/http.js";
import type { ActionOperation, ColumnShape, Condition, EnrichmentOperation } from "./workbook-v2-column-config.js";
import { rowsThatMayRun, runForRow } from "./workbook-v2-runs.service.js";
import { WorkbookV2Error, findLiveWorkbook, lockLiveWorkbook, type WorkbookActor } from "./workbook-v2.service.js";
import { buildRunProviders, runWorkbookCell, type ProviderPlan, type RunProviders } from "./workbook-waterfall.service.js";
import { availableCredits } from "./api-credits.service.js";

/**
 * Workbooks V2 runs (WB2-050; Workbooks PRD RUN-4, PRD §10).
 *
 * Starting a run writes down every row it chose, what each may cost, and the column settings, prices and provider order
 * it starts with. A worker then takes one chunk at a time under a lease: reserves the chunk's maximum, and for each
 * row asks the providers, keeps their answer, and in **one transaction** charges it, stores the cell and marks the row
 * done. A row whose input or condition column is still being run for that row waits, and the rest carry on (WB2-054).
 *
 * So a row is never charged without its value, or twice, whenever a worker stops:
 *
 *  - stopped before the answer was kept: the row is asked again (the one case a provider can be called twice);
 *  - stopped after: the kept answer is delivered, with no call;
 *  - stopped after delivery: the row is done.
 */
const { workbooks, workbookRuns, workbookRunRows, workbookCells, workbookRows, workspaceMembers, entitlements } = schema;
const log = createLogger("workbook-run-engine");

export const ROWS_PER_CHUNK = 100;
export const ROW_CONCURRENCY = 5;
export const LEASE_MS = 5 * 60_000;
const HEARTBEAT_MS = 30_000;
/** A row a provider keeps refusing for being too fast is given this many tries, further apart each time. */
export const RATE_LIMIT_TRIES = 3;
export const RATE_LIMIT_BACKOFF_MS = 30_000;
/** A row whose processing keeps dying is given up as an error rather than retried for ever. */
export const MAX_ATTEMPTS = 5;
export const RESUME_RETRY_MS = 15_000;
/** How soon a run with only waiting rows looks again; longer when what it waits for is paused. */
export const WAIT_MS = 2_000;
export const PAUSED_WAIT_MS = 30_000;
const ACTIVE = ["queued", "running", "paused"] as const;

export interface RunQueue {
  /** Whether background work can be queued right now. */
  ready(): Promise<boolean>;
  enqueue(job: { runId: string; workspaceId: string }, delayMs?: number): Promise<void>;
}

/** SERVER ONLY: what a run started with. */
interface RunSettings {
  /** Absent on runs stored before AI and action columns ran. */
  kind?: "enrichment" | "ai" | "action";
  /** The enrichment or action operation, or "ai". */
  operation: string;
  mapping: InputMapping;
  condition: Condition | null;
  /** Enrichment only. */
  price: CellPrice | null;
  rule: ReuseRule;
  /** The person confirmed that filled cells may be replaced; without it a cell holding a value is left alone. */
  overwrite: boolean;
  /** The column's settings and the workbook's columns, for AI and actions. */
  config?: Record<string, unknown>;
  columns?: ColumnShape[];
  reads?: string[];
  /** Actions: what the run was started against (such as the CRM account). */
  binding?: string;
  /** The person chose to run as many rows as the balance covers: each chunk reserves only what fits. */
  partial?: boolean;
  /** Actions on more than 100 rows: each row is acted on only as it was when confirmed (WB2-066). */
  confirmed?: { summary: string; rows: number };
}

const kindOf = (settings: RunSettings | null) => settings?.kind ?? "enrichment";
const readsOf = (columnId: string, settings: RunSettings | null): string[] =>
  settings ? (settings.reads ?? [...Object.values(settings.mapping).map((r) => r!.columnId), ...conditionColumns(settings.condition ?? undefined)].filter((id) => id !== columnId)) : [];

export interface RunDto {
  id: string;
  columnId: string;
  scope: string;
  status: string;
  /** Why a paused run stopped. */
  pauseReason: string | null;
  rows: number;
  /** `queued` includes rows being worked on now, which `running` counts. */
  counts: { queued: number; running: number; found: number; notFound: number; skipped: number; error: number; cancelled: number };
  maxCredits: number;
  creditsUsed: number;
  /** AI actions from the plan's allowance that gave a cell its value. */
  aiActionsUsed: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

// Named columns only: a run's settings and provider order never leave the server.
const publicRun = {
  id: workbookRuns.id,
  columnId: workbookRuns.columnId,
  scope: workbookRuns.scope,
  status: workbookRuns.status,
  pauseReason: workbookRuns.pauseReason,
  rowsTotal: workbookRuns.rowsTotal,
  counts: workbookRuns.counts,
  maxCredits: workbookRuns.maxCredits,
  creditsUsed: workbookRuns.creditsUsed,
  aiActionsUsed: workbookRuns.aiActionsUsed,
  createdAt: workbookRuns.createdAt,
  startedAt: workbookRuns.startedAt,
  finishedAt: workbookRuns.finishedAt,
};

async function runDtos(db: Db, where: ReturnType<typeof and>, limit: number): Promise<RunDto[]> {
  const runs = await db.select(publicRun).from(workbookRuns).where(where).orderBy(desc(workbookRuns.createdAt), desc(workbookRuns.id)).limit(limit);
  if (!runs.length) return [];
  const calling = await db
    .select({ runId: workbookRunRows.runId, n: count() })
    .from(workbookRunRows)
    // Written out, so the partial index on exactly these rows is used.
    .where(and(inArray(workbookRunRows.runId, runs.map((r) => r.id)), sql`${workbookRunRows.status} IN ('calling', 'answered')`))
    .groupBy(workbookRunRows.runId);
  const running = new Map(calling.map((r) => [r.runId, r.n]));
  return runs.map((r) => ({
    id: r.id,
    columnId: r.columnId,
    scope: r.scope,
    status: r.status,
    pauseReason: r.pauseReason,
    rows: r.rowsTotal,
    counts: {
      queued: r.counts.queued ?? 0,
      // A run that has ended is working on nothing: an answer that arrived too late stays on its row, and is among the cancelled.
      running: ["queued", "running", "paused"].includes(r.status) ? (running.get(r.id) ?? 0) : 0,
      found: r.counts.found ?? 0,
      notFound: r.counts.not_found ?? 0,
      skipped: r.counts.skipped ?? 0,
      error: r.counts.error ?? 0,
      cancelled: r.counts.cancelled ?? 0,
    },
    maxCredits: r.maxCredits,
    creditsUsed: r.creditsUsed,
    aiActionsUsed: r.aiActionsUsed,
    createdAt: r.createdAt.toISOString(),
    startedAt: r.startedAt?.toISOString() ?? null,
    finishedAt: r.finishedAt?.toISOString() ?? null,
  }));
}

export async function listRuns(db: Db, workspaceId: string, workbookId: string, limit = 50): Promise<RunDto[]> {
  await findLiveWorkbook(db, workspaceId, workbookId);
  return runDtos(db, and(eq(workbookRuns.workbookId, workbookId)), limit);
}

/** The runs a browser watching a workbook is told about: unfinished ones, and ones that just ended. */
export async function liveRuns(db: Db, workbookId: string, endedWithinMs = 10 * 60_000): Promise<RunDto[]> {
  const since = new Date(Date.now() - endedWithinMs);
  return runDtos(db, and(eq(workbookRuns.workbookId, workbookId), or(inArray(workbookRuns.status, [...ACTIVE]), gte(workbookRuns.finishedAt, since))), 50);
}

export async function getRun(db: Db, workspaceId: string, workbookId: string, runId: string): Promise<RunDto> {
  await findLiveWorkbook(db, workspaceId, workbookId);
  const [run] = await runDtos(db, and(eq(workbookRuns.workbookId, workbookId), eq(workbookRuns.id, runId)), 1);
  if (!run) throw new WorkbookV2Error("NOT_FOUND", 404, "Run not found");
  return run;
}

const unavailable = () => new WorkbookV2Error("RUNS_UNAVAILABLE", 503, "Running columns is not available yet.");

/**
 * Starts exactly the run a preview described. If anything that decides what runs or what it can cost has changed since,
 * nothing starts and the new preview is returned for the person to confirm.
 */
export async function startRun(
  db: Db,
  config: Env,
  deps: { queue: RunQueue; holds: WorkbookCreditHolds | null },
  actor: WorkbookActor,
  workbookId: string,
  input: { columnId: string; scope: RunScope; rowIds?: number[]; previewToken: string; confirmOverwrite?: boolean; confirmationToken?: string; allowPartial?: boolean }
): Promise<RunDto> {
  if (!(await deps.queue.ready())) throw unavailable();
  // Outside the transaction: checking an action may ask the CRM, which must not hold the workbook's lock.
  const first = await loadRunContext(db, config, actor.workspaceId, workbookId, input.columnId, input.rowIds);
  // Only enrichment spends Data Credits, so only it waits for the reservation system.
  if (first.kind === "enrichment" && !deps.holds) throw unavailable();
  const needed = first.kind === "action" ? ACTION_PERMISSIONS[first.column.operation as ActionOperation] : undefined;
  if (needed && !(actor.userId && (await getMemberPermissions(db, actor.workspaceId, actor.userId)).includes(needed))) {
    throw new HttpError("forbidden", 403, { requiredPermission: needed });
  }
  const ready = await readiness(db, config, first, actor.userId ?? "");
  const runId = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    // The workbook's lock: its rows and cells stay as the preview is checked, and two starts take turns.
    await lockLiveWorkbook(tx, actor.workspaceId, workbookId);
    const context = prepared(await loadRunContext(tx, config, actor.workspaceId, workbookId, input.columnId, input.rowIds), ready, actor.userId ?? "");
    if (input.confirmationToken && actor.userId) {
      await refuseSpentConfirmation(tx, { workspaceId: actor.workspaceId, workbookId, columnId: input.columnId, userId: actor.userId }, input.confirmationToken);
    }
    const [busy] = await tx
      .select({ id: workbookRuns.id })
      .from(workbookRuns)
      .where(and(eq(workbookRuns.workbookId, workbookId), eq(workbookRuns.columnId, input.columnId), inArray(workbookRuns.status, [...ACTIVE])))
      .limit(1);
    if (busy) throw new WorkbookV2Error("RUN_ALREADY_ACTIVE", 409, "This column already has a run. Wait for it, resume it or cancel it first.", { runId: busy.id });
    await refuseMutualWaiting(tx, workbookId, input.columnId, context.reads);
    const [run] = await tx
      .insert(workbookRuns)
      .values({
        workbookId,
        columnId: input.columnId,
        scope: input.scope,
        rowFilter: input.rowIds ? { rowIds: input.rowIds } : null,
        status: "queued",
        startedBy: actor.userId,
        providerPlan: context.plan as unknown as Record<string, unknown>,
        settings: {
          kind: context.kind,
          operation: context.operation ?? context.column.operation ?? "ai",
          mapping: context.mapping,
          condition: context.condition ?? null,
          price: context.price,
          rule: context.rule,
          // An action's cell says what was last done, so a later result takes its place without asking.
          overwrite: input.confirmOverwrite === true || context.kind === "action",
          reads: context.reads,
          ...(input.allowPartial && context.kind === "enrichment" ? { partial: true } : {}),
          ...(context.kind === "enrichment" ? {} : { config: context.settings, columns: context.columns }),
          ...(context.binding ? { binding: context.binding } : {}),
        } satisfies RunSettings as unknown as Record<string, unknown>,
      })
      .returning({ id: workbookRuns.id });
    let seq = 0;
    const waiting: number[] = [];
    const totals = await planRows(tx, context, input.scope, input.rowIds, async (rows) => {
      await tx.insert(workbookRunRows).values(
        rows.map((r) => ({
          runId: run!.id,
          rowId: r.rowId,
          seq: seq++,
          plannedAs: r.plannedAs,
          maxCredits: r.maxCredits,
          result: r.reuse ? ({ ...r.reuse } as Record<string, unknown>) : r.code ? { code: r.code } : r.expect ? { expect: r.expect } : null,
        }))
      );
      waiting.push(...rows.filter((r) => r.plannedAs === "waiting").map((r) => r.rowId));
    });
    if (totals.token !== input.previewToken) {
      throw new WorkbookV2Error("PREVIEW_STALE", 409, "The workbook, its settings or prices changed since the preview. Check the new one and start again.", {
        preview: await describePlan(tx, context, input.scope, totals, ready),
      });
    }
    // An action records why each row was skipped, so a run of nothing but skips is still worth having.
    if (totals.toRun + totals.waiting + totals.fromCache + totals.skipped.ineligible === 0) throw new WorkbookV2Error("NOTHING_TO_RUN", 422, "No row can run with this choice.");
    const asking = totals.toRun + totals.waiting > 0;
    if (asking && context.kind === "enrichment" && !context.plan!.steps.length) throw new WorkbookV2Error("NO_PROVIDERS", 422, "No data source is available for this column.");
    if (asking && context.kind === "ai") {
      if (!ready.sources) throw new WorkbookV2Error("AI_UNAVAILABLE", 503, "AI columns are not set up on this server.");
      const allowance = await aiAllowance(tx, actor.workspaceId);
      if (!allowance.actions) throw new WorkbookV2Error("AI_ALLOWANCE_REQUIRED", 422, "This month's AI actions are used up.");
      if (ready.webResearch && !allowance.premium) throw new WorkbookV2Error("AI_ALLOWANCE_REQUIRED", 422, "Web research uses premium AI actions, and this workspace has none left this month.");
    }
    if (totals.rerun > 0 && input.confirmOverwrite !== true) {
      throw new WorkbookV2Error("OVERWRITE_CONFIRMATION_REQUIRED", 422, `${totals.rerun} cell${totals.rerun === 1 ? " already holds" : "s already hold"} a value. Confirm that this run may replace ${totals.rerun === 1 ? "it" : "them"} with newly found values.`, {
        preview: await describePlan(tx, context, input.scope, totals, ready),
      });
    }
    // More than 100 rows: only with the confirmation shown for exactly this plan, spent in this transaction.
    let confirmed: RunSettings["confirmed"];
    if (context.kind === "action" && totals.selected > CONFIRM_ABOVE) {
      if (!input.confirmationToken || !actor.userId) {
        throw new WorkbookV2Error("CONFIRMATION_REQUIRED", 422, "This acts on more than 100 rows. Confirm what the preview shows to start it.", {
          confirmation: (await describePlan(tx, context, input.scope, totals, ready)).confirmation,
        });
      }
      confirmed = await useConfirmation(tx, { workspaceId: actor.workspaceId, workbookId, columnId: input.columnId, userId: actor.userId }, input.confirmationToken, totals.token, run!.id);
      await tx.update(workbookRuns).set({ settings: sql`settings || ${JSON.stringify({ confirmed })}::text::jsonb` }).where(eq(workbookRuns.id, run!.id));
    }
    await markQueued(tx, workbookId, input.columnId, waiting);
    await tx
      .update(workbookRuns)
      .set({ maxCredits: totals.maxCredits, rowsTotal: totals.selected, counts: { queued: totals.selected, found: 0, not_found: 0, skipped: 0, error: 0 } })
      .where(eq(workbookRuns.id, run!.id));
    await recordRunStarted(tx, actor.workspaceId, run!.id, { rows: totals.selected, ...(confirmed ? { confirmed } : {}) });
    return run!.id;
  });
  // Left queued if this fails: the sweeper picks it up.
  await deps.queue.enqueue({ runId, workspaceId: actor.workspaceId }).catch((error) => log.warn("could not queue a run", { runId, error: error instanceof Error ? error.message : "unknown" }));
  return getRun(db, actor.workspaceId, workbookId, runId);
}

/**
 * An unfinished run keeps the settings it started with, so after settings change it can still be waiting on a column
 * that now reads its own. Starting that one would leave both waiting for ever.
 */
async function refuseMutualWaiting(tx: Db, workbookId: string, columnId: string, reads: string[]) {
  const active = await tx
    .select({ id: workbookRuns.id, columnId: workbookRuns.columnId, settings: workbookRuns.settings })
    .from(workbookRuns)
    .where(and(eq(workbookRuns.workbookId, workbookId), inArray(workbookRuns.status, [...ACTIVE])));
  const waitsOn = new Map(
    active.map((run) => {
      const settings = run.settings as unknown as RunSettings | null;
      return [run.columnId, { runId: run.id, reads: readsOf(run.columnId, settings) }] as const;
    })
  );
  const seen = new Set<string>();
  const queue = reads.map((id) => ({ id, through: waitsOn.get(id)?.runId }));
  while (queue.length) {
    const next = queue.pop()!;
    if (seen.has(next.id)) continue;
    seen.add(next.id);
    const run = waitsOn.get(next.id);
    for (const id of run?.reads ?? []) {
      if (id === columnId) {
        throw new WorkbookV2Error("DEPENDENCY_CYCLE", 422, "An unfinished run is waiting for this column, which now reads that run's result. Wait for that run or cancel it first.", { columnId, runId: next.through ?? run!.runId });
      }
      queue.push({ id, through: next.through ?? run!.runId });
    }
  }
}

/** Frees a stopped run's holds, unless a worker still holds a paused run and may charge the row it is finishing. */
async function releaseRunHolds(db: Db, holds: WorkbookCreditHolds, runId: string, by: StoppedBy) {
  if (by.cause === "paused") {
    const [run] = await db.select({ until: workbookRuns.leaseExpiresAt }).from(workbookRuns).where(eq(workbookRuns.id, runId));
    if (run?.until && run.until > new Date()) return;
  }
  try {
    for (const left of await holds.releaseRun(runId, by)) log.info("released a stopped run's hold", { runId, holdId: left.holdId, released: left.released, cause: by.cause });
  } catch (error) {
    // The sweeper releases it when it expires; the run is stopped either way.
    log.warn("could not release a stopped run's hold", { runId, error: error instanceof Error ? error.message : "unknown" });
  }
}

export type RunAction = "pause" | "resume" | "cancel";

/** Pause, resume or cancel. Finished cells are always kept. */
export async function controlRun(db: Db, deps: { queue: RunQueue; holds: WorkbookCreditHolds | null }, actor: WorkbookActor, workbookId: string, runId: string, action: RunAction): Promise<RunDto> {
  // What isn't there is not found, and a run in the wrong state is a conflict, whether or not runs are available.
  const { status } = await getRun(db, actor.workspaceId, workbookId, runId);
  if (action === "resume" && status === "paused") {
    const [run] = await db.select({ settings: workbookRuns.settings }).from(workbookRuns).where(eq(workbookRuns.id, runId));
    const spends = kindOf(run?.settings as unknown as RunSettings | null) === "enrichment";
    if ((spends && !deps.holds) || !(await deps.queue.ready())) throw unavailable();
  }
  await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const [run] = await tx
      .select({ status: workbookRuns.status, columnId: workbookRuns.columnId })
      .from(workbookRuns)
      .where(and(eq(workbookRuns.workbookId, workbookId), eq(workbookRuns.id, runId)))
      .for("update");
    if (!run) throw new WorkbookV2Error("NOT_FOUND", 404, "Run not found");
    const already = { pause: "paused", resume: "queued", cancel: "cancelled" }[action];
    if (run.status === already || (action === "resume" && run.status === "running")) return;
    const allowed: Record<RunAction, readonly string[]> = { pause: ["queued", "running"], resume: ["paused"], cancel: ACTIVE };
    if (!allowed[action].includes(run.status)) throw new WorkbookV2Error("RUN_STATE_CONFLICT", 409, `A ${run.status} run can't be ${already === "queued" ? "resumed" : already}.`, { status: run.status });
    if (action !== "cancel") {
      await tx
        .update(workbookRuns)
        // A worker still finishing its last row keeps its lease, so the next one doesn't ask the same provider again.
        .set({ status: already, pauseReason: null, updatedAt: new Date() })
        .where(eq(workbookRuns.id, runId));
      // Who paused or resumed a run is audited too (SEC-11); cancelling is recorded with the run's end.
      await writeCopsAudit(tx, {
        tenantId: actor.workspaceId,
        actor: actor.userId ? { type: "user", id: actor.userId } : { type: "integration", id: null },
        entityType: WORKBOOK_ENTITY,
        entityId: workbookId,
        action: `workbook.run.${action === "pause" ? "paused" : "resumed"}`,
        after: { runId, columnId: run.columnId },
        correlationId: actor.requestId || randomUUID(),
        sourceChannel: "api",
      });
      return;
    }
    await clearWaitingCells(tx, workbookId, run.columnId, runId);
    await refundUnearned(tx, actor.workspaceId, runId);
    await tx
      .update(workbookRuns)
      .set({
        status: "cancelled",
        pauseReason: null,
        counts: sql`jsonb_set(jsonb_set(counts, '{cancelled}', coalesce(counts -> 'queued', '0'::jsonb)), '{queued}', '0'::jsonb)`,
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(workbookRuns.id, runId));
    await recordRunEnd(tx, actor.workspaceId, runId, "cancelled");
  });
  // Credits of a run that can deliver nothing more with them are free at once, also when its worker has died: a
  // cancelled run always; a paused one unless a worker still holds it and may charge the row it is finishing.
  if (action !== "resume" && deps.holds) await releaseRunHolds(db, deps.holds, runId, { cause: action === "pause" ? "paused" : "cancelled", userId: actor.userId, requestId: actor.requestId });
  // A cancelled run is over: a worker tells the person who started it (WB2-056). The sweeper does if this fails.
  // Not waited for: cancelling must not hang on a queue that is down.
  if (action === "cancel") void deps.queue.enqueue({ runId, workspaceId: actor.workspaceId }).catch(() => {});
  if (action === "resume") {
    // Twice: at once, and again for when a worker that was still letting go of the run has done so.
    for (const delay of [undefined, RESUME_RETRY_MS]) await deps.queue.enqueue({ runId, workspaceId: actor.workspaceId }, delay).catch(() => {});
  }
  return getRun(db, actor.workspaceId, workbookId, runId);
}

/** A run's end, in the workbook's activity (WB-5). A push to a CRM also says what was sent. */
async function recordRunEnd(tx: Db, workspaceId: string, runId: string, status: "completed" | "cancelled") {
  await recordRunFinished(tx, workspaceId, runId, { status });
  const [run] = await tx.select({ settings: workbookRuns.settings, counts: workbookRuns.counts }).from(workbookRuns).where(eq(workbookRuns.id, runId));
  if ((run?.settings as unknown as RunSettings | null)?.operation !== "push_to_crm") return;
  const rows = (outcome: "found" | "error" | "skipped") => run!.counts[outcome] ?? 0;
  await recordCrmPush(tx, workspaceId, runId, { status, attempted: rows("found") + rows("error"), succeeded: rows("found"), failed: rows("error"), skipped: rows("skipped") });
}

/** Gives back the AI allowance counted for rows that will never get their answer. */
async function refundUnearned(tx: Db, workspaceId: string, runId: string) {
  const counted = await tx
    .select({ rowId: workbookRunRows.rowId, metered: workbookRunRows.metered })
    .from(workbookRunRows)
    .where(and(eq(workbookRunRows.runId, runId), ne(workbookRunRows.status, "done"), isNotNull(workbookRunRows.metered)))
    .for("update");
  for (const row of counted) await giveBack(tx, workspaceId, row.metered!);
  if (counted.length) await tx.update(workbookRunRows).set({ metered: null }).where(and(eq(workbookRunRows.runId, runId), inArray(workbookRunRows.rowId, counted.map((r) => r.rowId))));
}

async function giveBack(tx: Db, workspaceId: string, metered: { period: string; premium: boolean }) {
  await refundAi(tx, workspaceId, "ai_actions", metered.period);
  if (metered.premium) await refundAi(tx, workspaceId, "premium_ai_actions", metered.period);
}

/** Shows rows that are waiting for another column as queued, where their cell holds nothing. */
async function markQueued(tx: Db, workbookId: string, columnId: string, rowIds: number[]) {
  if (!rowIds.length) return;
  await tx.execute(
    trackingCellChanges(sql`
      INSERT INTO workbook_cells (workbook_id, row_id, column_id, state)
      SELECT r.workbook_id, r.id, ${columnId}::uuid, 'queued' FROM workbook_rows r
      WHERE r.workbook_id = ${workbookId}::uuid AND r.id IN (SELECT x::bigint FROM jsonb_array_elements_text(${JSON.stringify(rowIds)}::text::jsonb) AS x)
      ON CONFLICT (workbook_id, row_id, column_id) DO UPDATE SET state = 'queued', error_code = NULL, updated_at = now() WHERE workbook_cells.value IS NULL`)
  );
}

/** Cells marked as waiting that hold no value go back to empty. */
async function clearWaitingCells(tx: Db, workbookId: string, columnId: string, runId: string) {
  await tx.execute(
    trackingCellChanges(sql`
      DELETE FROM workbook_cells USING workbook_run_rows x
      WHERE x.run_id = ${runId}::uuid AND x.status <> 'done' AND workbook_cells.workbook_id = ${workbookId}::uuid AND workbook_cells.column_id = ${columnId}::uuid
        AND workbook_cells.row_id = x.row_id AND workbook_cells.state IN ('queued', 'running') AND workbook_cells.value IS NULL`)
  );
}

/**
 * Matches rows that can't be looked up yet: an unfinished run of a column they read still has the same row to do. Rows
 * already asked, and rows that won't be looked up, wait for nothing.
 */
function blockedRows(workbookId: string, columnId: string, settings: RunSettings | null, pausedOnly = false): SQL {
  // A run stored without settings has no rows of its own making, and ends without waiting for anything.
  const upstream = readsOf(columnId, settings);
  if (!upstream.length) return sql`false`;
  return sql`(workbook_run_rows.planned_as IN ('run', 'waiting') AND workbook_run_rows.status IN ('pending', 'calling') AND EXISTS (
    SELECT 1 FROM workbook_runs u JOIN workbook_run_rows ur ON ur.run_id = u.id
    WHERE u.workbook_id = ${workbookId}::uuid AND u.status IN (${pausedOnly ? sql`'paused'` : sql`'queued', 'running', 'paused'`})
      AND u.column_id IN (SELECT c::uuid FROM jsonb_array_elements_text(${JSON.stringify(upstream)}::text::jsonb) AS c)
      AND ur.row_id = workbook_run_rows.row_id AND ur.status <> 'done'))`;
}

// ── The worker ────────────────────────────────────────────────────────────────

export interface EngineDeps {
  db: Db;
  config: Env;
  /** Null where Data Credits can't be reserved yet: enrichment runs wait, AI and action runs carry on. */
  holds: WorkbookCreditHolds | null;
  throttle?: ProviderThrottle;
  rowsPerChunk?: number;
  concurrency?: number;
  /** For tests: stops a worker at an exact point. */
  hooks?: { afterAnswer?: (rowId: number) => Promise<void> | void; beforeCommit?: (rowId: number) => Promise<void> | void };
}

export type ChunkOutcome =
  | { state: "more" }
  | { state: "delayed"; delayMs: number }
  | { state: "completed" }
  | { state: "paused"; reason: string }
  /** Another worker holds the run, or it is no longer to be worked on. */
  | { state: "stopped" };

/** Nothing more of the run can be done until a person fixes something. */
class Standstill extends Error {}

/** The run is no longer this worker's: paused, cancelled, or taken over. */
class Superseded extends Error {}

type RunRow = typeof workbookRunRows.$inferSelect;
interface Chunk {
  deps: EngineDeps;
  workspaceId: string;
  runId: string;
  workbookId: string;
  columnId: string;
  owner: string;
  settings: RunSettings;
  userId: string;
  holdId: string | null;
  /** Runs a write that locks the run's row once the chunk's earlier ones are done. */
  inTurn: <T>(write: () => Promise<T>) => Promise<T>;
  /** Enrichment only. */
  plan?: ProviderPlan;
  providers?: RunProviders;
  /** Action columns only. */
  action?: Action;
  /** Where the workspace's paid cells are, read at most once for the chunk's rows (WB2-046). */
  earlier?: EarlierCells;
}

/**
 * A chunk's rows look their values up side by side but write one at a time. Each of those writes locks the run's row, so
 * sent side by side they only queue in the database, each holding one of the process's few connections: under load most
 * of the pool was waiting for that lock while people's requests waited for a connection (WB2-110).
 */
function inTurns() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(write: () => Promise<T>): Promise<T> => {
    const turn = last.then(write);
    last = turn.catch(() => {});
    return turn;
  };
}

const SWITCHED_OFF = "Workbooks V2 is switched off for this workspace.";

async function switchedOn(db: Db, workspaceId: string): Promise<boolean> {
  const [feature] = await db.select({ value: entitlements.value }).from(entitlements).where(and(eq(entitlements.workspaceId, workspaceId), eq(entitlements.key, "feature.workbooks_v2"))).limit(1);
  return feature?.value === true;
}

/**
 * Switching V2 off is the rollback (WB2-116): it stops a working run at once, not at the end of its block of rows. No
 * further row is started and no further value charged; an answer already paid for is kept on its row, and delivered
 * and charged if the switch goes back on and a person resumes the run.
 */
async function assertSwitchedOn(db: Db, workspaceId: string) {
  if (!(await switchedOn(db, workspaceId))) throw new Standstill(SWITCHED_OFF);
}

/** Why the person who started the run may no longer run it, or null. */
async function refusal(db: Db, workspaceId: string, userId: string | null, also?: string): Promise<string | null> {
  if (!(await switchedOn(db, workspaceId))) return SWITCHED_OFF;
  const [member] = userId
    ? await db.select({ id: workspaceMembers.userId }).from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId))).limit(1)
    : [];
  const granted = member ? await getMemberPermissions(db, workspaceId, userId!) : [];
  if (!granted.includes("enrichment.run") || (also && !granted.includes(also))) {
    return "The person who started this run may no longer run columns. Cancel it and start a new one.";
  }
  return null;
}

const pausing = (error: unknown): string | null => {
  if (error instanceof Standstill) return error.message;
  if (error instanceof WorkbookV2Error && ["CREDIT_LIMIT_REACHED", "INSUFFICIENT_CREDITS", "CHARGE_OVER_HOLD", "HOLD_RELEASED"].includes(error.code)) return error.message;
  if (error instanceof HttpError && error.statusCode === 429 && (error.details as { code?: string } | undefined)?.code === "USAGE_LIMIT_REACHED") return error.message;
  if (error instanceof SubscriptionRestrictedError) return "This workspace has an unpaid subscription bill, so it can't use credits.";
  return null;
};

async function pauseRun(db: Db, runId: string, owner: string, reason: string) {
  await db
    .update(workbookRuns)
    .set({ status: "paused", pauseReason: reason, updatedAt: new Date() })
    .where(and(eq(workbookRuns.id, runId), eq(workbookRuns.leaseOwner, owner), eq(workbookRuns.status, "running")));
}

/**
 * The first rows whose ceilings together fit in `available`. When not even the first fits, it alone is returned, so
 * that reserving for it is refused and the run pauses saying why.
 */
export function affordable<T extends { maxCredits: number }>(rows: T[], available: number): T[] {
  let total = 0;
  let count = 0;
  while (count < rows.length && total + rows[count]!.maxCredits <= available) total += rows[count++]!.maxCredits;
  return rows.slice(0, Math.max(count, 1));
}

/** One chunk of one run. Safe to call at any time, from any number of workers. */
export async function processRunChunk(deps: EngineDeps, workspaceId: string, runId: string): Promise<ChunkOutcome> {
  const { db, config, holds } = deps;
  const owner = randomUUID();
  const now = new Date();
  const [claimed] = await db
    .update(workbookRuns)
    .set({ leaseOwner: owner, leaseExpiresAt: new Date(now.getTime() + LEASE_MS), status: "running", startedAt: sql`coalesce(started_at, now())`, chunk: sql`chunk + 1`, updatedAt: now })
    .where(
      and(
        eq(workbookRuns.id, runId),
        inArray(workbookRuns.status, ["queued", "running"]),
        or(isNull(workbookRuns.leaseOwner), lte(workbookRuns.leaseExpiresAt, now)),
        sql`EXISTS (SELECT 1 FROM workbooks w WHERE w.id = ${workbookRuns.workbookId} AND w.workspace_id = ${workspaceId} AND w.deleted_at IS NULL)`
      )
    )
    .returning();
  if (!claimed) return { state: "stopped" };

  let holdId: string | null = null;
  const heartbeat = setInterval(() => {
    if (holdId) void holds?.extend(holdId).catch(() => {});
    void db
      .update(workbookRuns)
      .set({ leaseExpiresAt: new Date(Date.now() + LEASE_MS), updatedAt: new Date() })
      .where(and(eq(workbookRuns.id, runId), eq(workbookRuns.leaseOwner, owner)))
      .catch(() => {});
  }, HEARTBEAT_MS);
  try {
    // A worker that died mid-block leaves its hold behind. The run is this worker's now, so those credits are free.
    for (const left of (await holds?.releaseEarlier(runId, claimed.chunk)) ?? []) log.warn("released a hold an earlier worker of this run left open", { runId, holdId: left.holdId, released: left.released });
    const settings = claimed.settings as unknown as RunSettings | null;
    const kind = kindOf(settings);
    const needed = kind === "action" ? ACTION_PERMISSIONS[settings!.operation as ActionOperation] : undefined;
    const refused = (await refusal(db, workspaceId, claimed.startedBy, needed)) ?? (kind === "enrichment" && !holds ? "Running columns that use Data Credits is not available yet." : null);
    if (refused) {
      await pauseRun(db, runId, owner, refused);
      return { state: "paused", reason: refused };
    }
    const blocked = blockedRows(claimed.workbookId, claimed.columnId, settings);
    const perChunk = deps.rowsPerChunk ?? ROWS_PER_CHUNK;
    let rows = await db
      .select()
      .from(workbookRunRows)
      .where(and(eq(workbookRunRows.runId, runId), ne(workbookRunRows.status, "done"), or(isNull(workbookRunRows.notBefore), lte(workbookRunRows.notBefore, now)), not(blocked)))
      .orderBy(asc(workbookRunRows.seq))
      .limit(perChunk);
    const nextStep = () => whatNext(deps, workspaceId, runId, owner, claimed.workbookId, claimed.columnId, settings);
    if (!rows.length) return await nextStep();

    const chunk: Chunk = { deps, workspaceId, runId, workbookId: claimed.workbookId, columnId: claimed.columnId, owner, settings: settings!, userId: claimed.startedBy!, holdId: null, inTurn: inTurns() };
    if (kind === "enrichment") chunk.earlier = earlierCells(workspaceId, settings!.operation as EnrichmentOperation);
    if (kind === "enrichment") {
      // A run chosen as partial takes rows, in order, only as far as the balance covers the most they could cost.
      if (settings?.partial) rows = affordable(rows, (await availableCredits(db, workspaceId)).available);
      // The most these rows can still cost, never past what the run was confirmed for.
      const amount = Math.min(
        rows.reduce((sum, r) => sum + r.maxCredits, 0),
        claimed.maxCredits - claimed.creditsUsed
      );
      try {
        holdId = (await holds!.reserve({ workspaceId, runId, chunk: claimed.chunk, amount: Math.max(0, amount) })).holdId;
      } catch (error) {
        // Cancelled or paused between taking the lease and reserving: there is nothing to do and nothing is held.
        if (error instanceof WorkbookV2Error && error.code === "RUN_NOT_ACTIVE") return { state: "stopped" };
        const reason = pausing(error);
        if (!reason) throw error;
        await pauseRun(db, runId, owner, reason);
        return { state: "paused", reason };
      }
      chunk.holdId = holdId;
      chunk.plan = claimed.providerPlan as unknown as ProviderPlan;
      chunk.providers = await buildRunProviders(db, config, workspaceId, chunk.plan);
      if (deps.throttle) {
        chunk.providers.providers = deps.throttle.wrap(chunk.providers.providers, workspaceId);
        chunk.providers.verifiers = deps.throttle.wrap(chunk.providers.verifiers, workspaceId);
      }
    } else if (kind === "action") {
      chunk.action = buildAction(
        settings!.operation as ActionOperation,
        { config, workspaceId, workbookId: claimed.workbookId, columnId: claimed.columnId, runId, userId: claimed.startedBy!, binding: settings!.binding },
        settings!.config!,
        settings!.columns ?? []
      );
    }

    // Marks rows whose person has opted out since, and notes their cells, before anything is done for any of them.
    const { suppressed } = await rowsThatMayRun(db, workspaceId, chunk.workbookId, chunk.columnId, rows.map((r) => r.rowId));
    const out = new Set(suppressed);

    let next = 0;
    let stop: { reason?: string; error?: unknown } | null = null;
    const work = async () => {
      while (!stop && next < rows.length) {
        const row = rows[next++]!;
        try {
          await processRow(chunk, row, out.has(row.rowId));
        } catch (error) {
          const reason = pausing(error) ?? undefined;
          // An answer that keeps failing to be stored counts against the row, which is given up in the end.
          if (!reason && !(error instanceof Superseded)) {
            await db
              .update(workbookRunRows)
              .set({ attempts: sql`attempts + 1` })
              .where(and(eq(workbookRunRows.runId, runId), eq(workbookRunRows.rowId, row.rowId), eq(workbookRunRows.status, "answered")))
              .catch(() => {});
          }
          stop ??= { reason, error };
        }
      }
    };
    // Actions go one row at a time: they write to other systems, where two rows may mean the same record.
    await Promise.all(Array.from({ length: kind === "action" ? 1 : (deps.concurrency ?? ROW_CONCURRENCY) }, work));
    const stopped = stop as { reason?: string; error?: unknown } | null;
    if (stopped) {
      if (stopped.reason) {
        await pauseRun(db, runId, owner, stopped.reason);
        return { state: "paused", reason: stopped.reason };
      }
      if (stopped.error instanceof Superseded) return { state: "stopped" };
      throw stopped.error;
    }

    return await nextStep();
  } finally {
    clearInterval(heartbeat);
    // What the chunk didn't spend is free again; the lease is given up for whoever takes the next chunk.
    if (holdId) await holds!.release(holdId).catch((error) => log.warn("could not release a run's hold", { runId, error: error instanceof Error ? error.message : "unknown" }));
    await db.update(workbookRuns).set({ leaseOwner: null, leaseExpiresAt: null }).where(and(eq(workbookRuns.id, runId), eq(workbookRuns.leaseOwner, owner)));
  }
}

/** After a chunk: more rows now, rows to come back for, or the run's end. */
async function whatNext(deps: EngineDeps, workspaceId: string, runId: string, owner: string, workbookId: string, columnId: string, settings: RunSettings | null): Promise<ChunkOutcome> {
  const due = sql`(workbook_run_rows.not_before IS NULL OR workbook_run_rows.not_before <= now())`;
  const blocked = blockedRows(workbookId, columnId, settings);
  // One row that can go is enough to know, without looking through all that are left.
  const [ready] = await deps.db
    .select({ rowId: workbookRunRows.rowId })
    .from(workbookRunRows)
    .where(and(eq(workbookRunRows.runId, runId), ne(workbookRunRows.status, "done"), due, not(blocked)))
    .orderBy(asc(workbookRunRows.seq))
    .limit(1);
  if (ready) return { state: "more" };
  const [left] = await deps.db
    .select({
      n: sql<number>`count(*)::int`,
      waiting: sql<number>`(count(*) FILTER (WHERE ${blocked}))::int`,
      stuck: sql<number>`(count(*) FILTER (WHERE ${blockedRows(workbookId, columnId, settings, true)}))::int`,
      later: sql<string | null>`min(workbook_run_rows.not_before) FILTER (WHERE workbook_run_rows.not_before > now())`,
    })
    .from(workbookRunRows)
    .where(and(eq(workbookRunRows.runId, runId), ne(workbookRunRows.status, "done")));
  if (!left!.n) return finish(deps, workspaceId, runId, owner);
  const waits = [
    ...(left!.waiting ? [left!.stuck === left!.waiting ? PAUSED_WAIT_MS : WAIT_MS] : []),
    ...(left!.later ? [Math.max(1_000, new Date(left!.later).getTime() - Date.now())] : []),
  ];
  return { state: "delayed", delayMs: waits.length ? Math.min(...waits) : WAIT_MS };
}

async function finish(deps: EngineDeps, workspaceId: string, runId: string, owner: string): Promise<ChunkOutcome> {
  return deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const [done] = await tx
      .update(workbookRuns)
      .set({ status: "completed", finishedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(workbookRuns.id, runId), eq(workbookRuns.leaseOwner, owner), eq(workbookRuns.status, "running")))
      .returning({ id: workbookRuns.id });
    if (!done) return { state: "stopped" } as const;
    await recordRunEnd(tx, workspaceId, runId, "completed");
    return { state: "completed" } as const;
  });
}

/** Whether the run is still this worker's to work on. */
async function assertOurs(db: Db, chunk: Chunk, lock = false) {
  const query = db.select({ status: workbookRuns.status, owner: workbookRuns.leaseOwner }).from(workbookRuns).where(eq(workbookRuns.id, chunk.runId));
  const [run] = await (lock ? query.for("update") : query);
  if (run?.status !== "running" || run.owner !== chunk.owner) throw new Superseded();
}

type Delivery =
  | { kind: "skip"; code: string }
  | { kind: "reuse"; reused: Reused }
  | { kind: "answer"; result: ColumnResult; inputs?: ColumnInputs }
  /** An AI column's answer or an action's result. */
  | { kind: "output"; output: Output };

/** SERVER ONLY while stored on a row: what an AI column or action came to. */
interface Output {
  outcome: "found" | "skipped" | "error";
  value?: unknown;
  code?: string;
  details?: Record<string, unknown>;
  provenance?: Record<string, unknown>;
  verification?: string;
}

async function processRow(chunk: Chunk, row: RunRow, suppressed: boolean): Promise<void> {
  const { deps, workspaceId, workbookId, columnId, settings } = chunk;
  const { db } = deps;
  const kind = kindOf(settings);
  await assertOurs(db, chunk);
  await assertSwitchedOn(db, workspaceId);
  if (suppressed) return deliver(chunk, row, { kind: "skip", code: "suppressed" });
  if (row.attempts >= MAX_ATTEMPTS) {
    if (kind !== "enrichment") return deliver(chunk, row, { kind: "output", output: { outcome: "error", code: kind === "ai" ? "ai_failed" : "action_failed" } });
    return deliver(chunk, row, { kind: "answer", result: { operation: settings.operation as EnrichmentOperation, status: "error", reason: "provider_error", credits: 0, attempts: [] } });
  }
  if (row.status === "answered") {
    if (kind === "enrichment") {
      const kept = row.result as unknown as { answer: ColumnResult; inputs?: ColumnInputs };
      return deliver(chunk, row, { kind: "answer", result: kept.answer, inputs: kept.inputs });
    }
    return deliver(chunk, row, { kind: "output", output: (row.result as unknown as { output: Output }).output });
  }
  if (row.plannedAs === "reuse") return deliver(chunk, row, { kind: "reuse", reused: row.result as unknown as Reused });
  if (row.plannedAs === "ineligible" && chunk.action?.skipped) {
    const found = await rowNow(chunk, row.rowId);
    if (found?.resolved.ok) await chunk.action.skipped(db, found.person, found.resolved.inputs as ActionInputs, (row.result as { code: string }).code);
  }
  // Opted out when the run started but not now: still left out, as the person was shown.
  if (row.plannedAs !== "run" && row.plannedAs !== "waiting") return deliver(chunk, row, { kind: "skip", code: (row.result as { code?: string } | null)?.code ?? row.plannedAs });

  // The row as it is now: an input cleared or a condition no longer met costs nothing.
  const now = await rowNow(chunk, row.rowId);
  if (!now) return deliver(chunk, row, { kind: "skip", code: "row_missing" });
  const { cells, person, resolved } = now;
  if (!resolved.ok) return deliver(chunk, row, { kind: "skip", code: resolved.code });
  if (!conditionHolds(settings.condition ?? undefined, cells)) return deliver(chunk, row, { kind: "skip", code: "condition" });
  if (kind === "action") {
    // Permission as it is now, immediately before doing anything.
    const needed = ACTION_PERMISSIONS[settings.operation as ActionOperation];
    const refused = await refusal(db, workspaceId, chunk.userId, needed);
    if (refused) throw new Standstill(refused);
    // A confirmed row that has since changed is not what the person confirmed.
    const expected = (row.result as { expect?: string } | null)?.expect;
    if (settings.confirmed && expected && expected !== rowMark(person, resolved.inputs as ActionInputs)) {
      return deliver(chunk, row, { kind: "skip", code: "changed_since_confirmation" });
    }
  }
  // Filled since the preview, in a run that wasn't confirmed to replace anything: nothing to look up.
  if (!settings.overwrite && hasValue(cells.get(columnId))) return deliver(chunk, row, { kind: "skip", code: "already_filled" });
  // A row that waited for its inputs could not be matched against stored values at the start, so it is now.
  if (kind === "enrichment" && row.plannedAs === "waiting" && row.status === "pending") {
    const reused = await storedValue(chunk, row.rowId, resolved.inputs as ColumnInputs);
    if (reused) return deliver(chunk, row, { kind: "reuse", reused });
  }

  await chunk.inTurn(() => db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await assertOurs(tx, chunk, true);
    const [current] = await tx
      .select({ metered: workbookRunRows.metered })
      .from(workbookRunRows)
      .where(and(eq(workbookRunRows.runId, chunk.runId), eq(workbookRunRows.rowId, row.rowId)))
      .for("update");
    // An AI row's allowance is counted once, in the same transaction that notes it, however often the row is tried.
    let metered = current?.metered ?? null;
    if (kind === "ai" && !metered) {
      const premium = (settings.config as unknown as AiColumnConfig).webResearch === true;
      await meterAi(tx, workspaceId, "ai_actions");
      if (premium) await meterAi(tx, workspaceId, "premium_ai_actions");
      metered = { period: currentPeriod(), premium };
    }
    await tx
      .update(workbookRunRows)
      .set({ status: "calling", attempts: sql`attempts + 1`, metered, updatedAt: new Date() })
      .where(and(eq(workbookRunRows.runId, chunk.runId), eq(workbookRunRows.rowId, row.rowId)));
    if (!hasValue(cells.get(columnId))) {
      await tx.execute(
        trackingCellChanges(sql`
          INSERT INTO workbook_cells (workbook_id, row_id, column_id, state)
          SELECT r.workbook_id, r.id, ${columnId}::uuid, 'running' FROM workbook_rows r WHERE r.workbook_id = ${workbookId}::uuid AND r.id = ${row.rowId}
          ON CONFLICT (workbook_id, row_id, column_id) DO UPDATE SET state = 'running', error_code = NULL, updated_at = now() WHERE workbook_cells.value IS NULL`)
      );
    }
  }));

  if (kind === "ai") return askForRow(chunk, row, resolved.inputs as string);
  if (kind === "action") return actForRow(chunk, row, person, resolved.inputs as ActionInputs);
  return lookUpRow(chunk, row, resolved.inputs as ColumnInputs);
}

/** What a row holds at this moment, and what its column can work from. Null when the row has gone. */
async function rowNow(chunk: Chunk, rowId: number) {
  const { deps, workbookId, columnId, settings } = chunk;
  const kind = kindOf(settings);
  const cells = (await readCells(deps.db, workbookId, [rowId], [columnId, ...readsOf(columnId, settings)])).get(rowId)!;
  const [stored] = await deps.db.select({ prospectId: workbookRows.prospectId, crmRef: workbookRows.crmRef }).from(workbookRows).where(and(eq(workbookRows.workbookId, workbookId), eq(workbookRows.id, rowId)));
  if (!stored) return null;
  const person: ActionRow = { rowId, ...stored };
  const resolved = rowInputs(
    { kind, operation: kind === "enrichment" ? (settings.operation as EnrichmentOperation) : null, mapping: settings.mapping, settings: settings.config ?? {}, columns: settings.columns ?? [], column: { id: columnId, type: kind, operation: settings.operation } },
    cells,
    person
  );
  return { cells, person, resolved };
}

/** Puts a row back to be tried again later. */
async function putOff(chunk: Chunk, row: RunRow, afterMs: number) {
  await chunk.deps.db
    .update(workbookRunRows)
    .set({ status: "pending", notBefore: new Date(Date.now() + afterMs), updatedAt: new Date() })
    .where(and(eq(workbookRunRows.runId, chunk.runId), eq(workbookRunRows.rowId, row.rowId), ne(workbookRunRows.status, "done")));
}

/** Keeps what came back before anything is charged or written: a worker that stops from here on delivers it without asking again. */
async function keep(chunk: Chunk, row: RunRow, result: Record<string, unknown>) {
  await chunk.deps.db
    .update(workbookRunRows)
    .set({ status: "answered", result, updatedAt: new Date() })
    .where(and(eq(workbookRunRows.runId, chunk.runId), eq(workbookRunRows.rowId, row.rowId), ne(workbookRunRows.status, "done")));
  await chunk.deps.hooks?.afterAnswer?.(row.rowId);
}

async function lookUpRow(chunk: Chunk, row: RunRow, inputs: ColumnInputs): Promise<void> {
  const { deps, workspaceId, workbookId, columnId, settings } = chunk;
  const done = await runForRow(deps.db, workspaceId, workbookId, columnId, row.rowId, () =>
    runWorkbookCell(deps.db, deps.config, {
      workspaceId,
      // This row's own ceiling, so no source dearer than what was reserved for it is called.
      plan: { ...chunk.plan!, maxCredits: row.maxCredits },
      run: chunk.providers!,
      inputs,
      creditsFor: creditsFor(settings.price!),
    })
  );
  if (done.skipped !== null) return deliver(chunk, row, { kind: "skip", code: done.skipped });
  const result = done.result;

  const tooFast = result.status !== "found" && result.attempts.some((a) => a.status === "error" && /\b429\b/.test(a.detail ?? ""));
  if (tooFast && row.attempts + 1 < RATE_LIMIT_TRIES) return putOff(chunk, row, RATE_LIMIT_BACKOFF_MS * (row.attempts + 1));

  await keep(chunk, row, { answer: result, inputs });
  await deliver(chunk, row, { kind: "answer", result, inputs });
}

async function askForRow(chunk: Chunk, row: RunRow, prompt: string): Promise<void> {
  const { deps, workspaceId, workbookId, columnId, settings } = chunk;
  const done = await runForRow(deps.db, workspaceId, workbookId, columnId, row.rowId, () => askAi(deps.config, settings.config as unknown as AiColumnConfig, prompt));
  if (done.skipped !== null) return deliver(chunk, row, { kind: "skip", code: done.skipped });
  const answer = done.result;
  if (!answer.ok) {
    if (answer.unavailable) throw new Standstill("The AI service can't take Skout's requests (its access, credit or model setting). Resume once it is fixed.");
    if (answer.retry && row.attempts + 1 < RATE_LIMIT_TRIES) return putOff(chunk, row, Math.max(RATE_LIMIT_BACKOFF_MS * (row.attempts + 1), answer.retryAfterMs ?? 0));
    return deliver(chunk, row, { kind: "output", output: { outcome: "error", code: answer.code } });
  }
  const output: Output = {
    outcome: "found",
    value: answer.value,
    // Only an answer with pages behind it is called researched; a search that returned none is shown as the model's own.
    verification: answer.sources.length ? "web_research" : "model_only",
    ...(answer.researched ? { details: { sources: answer.sources, citations: answer.citations } } : {}),
    provenance: { model: answer.model, researched: answer.researched, retrievedAt: new Date().toISOString(), prompt },
  };
  await keep(chunk, row, { output });
  await deliver(chunk, row, { kind: "output", output });
}

async function actForRow(chunk: Chunk, row: RunRow, person: ActionRow, inputs: ActionInputs): Promise<void> {
  const { deps, workspaceId, workbookId, columnId } = chunk;
  let done: Awaited<ReturnType<typeof runForRow<ActionResult | "committed">>>;
  try {
    done = await runForRow(deps.db, workspaceId, workbookId, columnId, row.rowId, () =>
      chunk.action!.execute(deps.db, person, inputs, async (work) => {
        // The action's writes and the row's result are saved together, or not at all.
        await deliver(chunk, row, async (tx) => ({ kind: "output", output: outputOf(await work(tx)) }));
      }, attemptFor(chunk, row.rowId))
    );
  } catch (error) {
    if (error instanceof Superseded || pausing(error)) throw error;
    // One row's failure is that row's: it is tried again, then recorded, and the others carry on.
    log.warn("an action failed on a row", { runId: chunk.runId, rowId: row.rowId, error: error instanceof Error ? error.name : "unknown" });
    done = { skipped: null, result: { outcome: "retry", code: "action_failed" } };
  }
  if (done.skipped !== null) return deliver(chunk, row, { kind: "skip", code: done.skipped });
  const result = done.result;
  if (result === "committed") return;
  if (result.outcome === "pause") throw new Standstill(result.reason);
  if (result.outcome === "retry") {
    if (row.attempts + 1 < RATE_LIMIT_TRIES) return putOff(chunk, row, Math.max(result.afterMs ?? 0, RATE_LIMIT_BACKOFF_MS * (row.attempts + 1)));
    return deliver(chunk, row, { kind: "output", output: { outcome: "error", code: result.code } });
  }
  await deliver(chunk, row, { kind: "output", output: outputOf(result) });
}

/** The note on a run row that its request may have left (`result.sending`). */
function attemptFor(chunk: Chunk, rowId: number): Attempt {
  const where = and(eq(workbookRunRows.runId, chunk.runId), eq(workbookRunRows.rowId, rowId));
  return {
    begin: () =>
      chunk.deps.db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        await assertOurs(tx, chunk, true);
        const noted = await tx
          .update(workbookRunRows)
          .set({ result: sql`coalesce(result, '{}'::jsonb) || '{"sending": true}'::jsonb` })
          .where(and(where, ne(workbookRunRows.status, "done"), sql`(result ->> 'sending') IS NULL`))
          .returning({ rowId: workbookRunRows.rowId });
        return noted.length > 0;
      }),
    release: async () => {
      await chunk.deps.db.update(workbookRunRows).set({ result: sql`result - 'sending'` }).where(where);
    },
  };
}

function outputOf(result: ActionResult): Output {
  if (result.outcome === "done") return { outcome: "found", value: result.value, details: result.details };
  if (result.outcome === "skipped") return { outcome: "skipped", code: result.code };
  return { outcome: "error", code: result.outcome === "pause" ? "action_failed" : result.code };
}

async function storedValue(chunk: Chunk, rowId: number, inputs: ColumnInputs): Promise<Reused | undefined> {
  const { deps, workspaceId, workbookId, settings } = chunk;
  const [row] = await deps.db.select({ prospectId: workbookRows.prospectId }).from(workbookRows).where(and(eq(workbookRows.workbookId, workbookId), eq(workbookRows.id, rowId)));
  if (!row) return undefined;
  try {
    const found = await findReusable(deps.db, { workspaceId, operation: settings.operation as EnrichmentOperation, rule: settings.rule, rows: [{ rowId, prospectId: row.prospectId, inputs }], earlier: chunk.earlier });
    return found.get(rowId);
  } catch (error) {
    log.warn("reuse lookup failed; the row runs as usual", { workbookId, error: error instanceof Error ? error.name : "unknown" });
    return undefined;
  }
}

/** Charges what is owed, stores the cell and marks the row done, all or nothing. */
async function deliver(chunk: Chunk, row: RunRow, toDeliver: Delivery | ((tx: Db) => Promise<Delivery>)): Promise<void> {
  const { deps, workbookId, columnId, runId } = chunk;
  try {
    await chunk.inTurn(() => deps.db.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Db;
      await assertOurs(tx, chunk, true);
      const [current] = await tx
        .select({ status: workbookRunRows.status, metered: workbookRunRows.metered })
        .from(workbookRunRows)
        .where(and(eq(workbookRunRows.runId, runId), eq(workbookRunRows.rowId, row.rowId)))
        .for("update");
      if (!current || current.status === "done") return;
      const delivery = typeof toDeliver === "function" ? await toDeliver(tx) : toDeliver;
      let earned = false;
      const [present] = await tx.select({ id: workbookRows.id }).from(workbookRows).where(and(eq(workbookRows.workbookId, workbookId), eq(workbookRows.id, row.rowId)));
      const [existing] = await tx
        .select({ value: workbookCells.value })
        .from(workbookCells)
        .where(and(eq(workbookCells.workbookId, workbookId), eq(workbookCells.rowId, row.rowId), eq(workbookCells.columnId, columnId)));
      const kept = existing !== undefined && existing.value !== null && existing.value !== "";
      let outcome: "found" | "not_found" | "skipped" | "error" = "skipped";
      let charged = 0;
      let cell: Partial<typeof workbookCells.$inferInsert> | null = null;

      if (delivery.kind === "skip") {
        // A cell with a value keeps it.
        if (!kept) cell = { state: delivery.code.startsWith("needs_") ? "needs_input" : "skipped", errorCode: delivery.code };
      } else if (delivery.kind === "reuse") {
        outcome = "found";
        const { value, verification, provenance } = delivery.reused;
        if (kept && !chunk.settings.overwrite) outcome = "skipped";
        else if (!kept || !sameCellValue(chunk.settings.operation as EnrichmentOperation, existing!.value, value)) {
          cell = { state: "found", value, verification, foundVia: "cache", creditsCharged: 0, internalProvenance: provenance };
        }
      } else if (delivery.kind === "output") {
        const { output } = delivery;
        outcome = output.outcome;
        if (output.outcome === "found") {
          earned = true;
          if (kept && !chunk.settings.overwrite) outcome = "skipped";
          else if (!kept || kindOf(chunk.settings) === "action" || !sameCellValue("ai", existing!.value, output.value)) {
            cell = { state: "found", value: output.value, verification: output.verification ?? null, details: output.details ?? null, internalProvenance: output.provenance ?? null };
          }
        } else if (!kept) cell = { state: output.outcome, errorCode: output.code ?? null };
      } else {
        const { result } = delivery;
        outcome = result.status === "found" ? "found" : result.status === "not_found" ? "not_found" : result.status === "error" ? "error" : "skipped";
        const record = cellFromResult(result);
        // A re-run replaces a value only with a different found one, and charges only for that (RUN-6).
        if (kept && !chunk.settings.overwrite) outcome = "skipped";
        const nothingNew = kept && (!chunk.settings.overwrite || result.status !== "found" || sameCellValue(chunk.settings.operation as EnrichmentOperation, existing!.value, record.value));
        if (!nothingNew) {
          if (present && result.status === "found" && result.credits > 0) {
            if (!chunk.holdId) throw new WorkbookV2Error("CHARGE_OVER_HOLD", 409, "Nothing was reserved for this value.");
            await assertSwitchedOn(tx, chunk.workspaceId);
            const charge = await deps.holds!.commit(chunk.holdId, { rowId: row.rowId, result }, tx);
            // `replayed`: this run's charge for the cell is already in the ledger.
            charged = charge.replayed ? result.credits : charge.charged;
          }
          // What was looked up is kept beside the value, so that it is only reused for the same question (WB2-046).
          cell = { ...record, creditsCharged: charged, internalProvenance: { ...record.internalProvenance, ...(delivery.inputs ? { inputs: delivery.inputs } : {}) } };
        }
      }

      if (cell && present) {
        const values = { value: null, confidence: null, creditsCharged: 0, foundVia: null, verification: null, errorCode: null, internalProvenance: null, details: null, ...cell, state: cell.state!, updatedAt: new Date() };
        await tx
          .insert(workbookCells)
          .values({ workbookId, rowId: row.rowId, columnId, ...values })
          .onConflictDoUpdate({ target: [workbookCells.workbookId, workbookCells.rowId, workbookCells.columnId], set: values });
        await recordCellChanges(tx, workbookId, columnId, [row.rowId]);
        await refreshFormulas(tx, workbookId, [row.rowId]);
      }
      // AI allowance is kept only for an answer that was delivered; anything else gives it back.
      if (current.metered && !(earned && present)) await giveBack(tx, chunk.workspaceId, current.metered);
      await tx
        .update(workbookRunRows)
        .set({ status: "done", outcome, chargedCredits: charged, result: null, metered: null, notBefore: null, updatedAt: new Date() })
        .where(and(eq(workbookRunRows.runId, runId), eq(workbookRunRows.rowId, row.rowId)));
      await tx
        .update(workbookRuns)
        .set({
          counts: sql`jsonb_set(jsonb_set(counts, '{queued}', to_jsonb(coalesce((counts ->> 'queued')::int, 0) - 1)), ${`{${outcome}}`}::text[], to_jsonb(coalesce((counts ->> ${outcome}::text)::int, 0) + 1))`,
          creditsUsed: sql`credits_used + ${charged}`,
          aiActionsUsed: sql`ai_actions_used + ${current.metered && earned && present ? (current.metered.premium ? 2 : 1) : 0}`,
          updatedAt: new Date(),
        })
        .where(eq(workbookRuns.id, runId));
      await deps.hooks?.beforeCommit?.(row.rowId);
    }));
    // Stored, so a later row of this chunk that asks the same can copy it instead of paying again.
    if (typeof toDeliver !== "function" && toDeliver.kind === "answer" && toDeliver.result.status === "found" && toDeliver.inputs) {
      await chunk.earlier?.add(toDeliver.inputs, { workbookId, rowId: row.rowId, columnId });
    }
  } catch (error) {
    // The row was deleted while its value was being charged: nothing was kept, and nothing is owed.
    if (error instanceof WorkbookV2Error && error.code === "NOT_FOUND" && typeof toDeliver !== "function") return deliver(chunk, row, { kind: "skip", code: "row_missing" });
    throw error;
  }
}

/** Runs with no worker on them: just started and not picked up, or whose worker stopped. */
export async function abandonedRuns(db: Db, idleMs = 60_000, limit = 500): Promise<Array<{ runId: string; workspaceId: string }>> {
  const idle = new Date(Date.now() - idleMs);
  return db
    .select({ runId: workbookRuns.id, workspaceId: workbooks.workspaceId })
    .from(workbookRuns)
    .innerJoin(workbooks, eq(workbooks.id, workbookRuns.workbookId))
    .where(
      and(
        inArray(workbookRuns.status, ["queued", "running"]),
        isNull(workbooks.deletedAt),
        lte(workbookRuns.updatedAt, idle),
        or(isNull(workbookRuns.leaseOwner), lte(workbookRuns.leaseExpiresAt, new Date()))
      )
    )
    .limit(limit);
}
