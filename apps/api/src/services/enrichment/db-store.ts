import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedTo, scopedById, postCreditTransaction, CreditLedgerError, type CreditKind } from "@skout/db";
import type { FieldResult, AttemptLog, AttemptStatus } from "@skout/pal";
import {
  InsufficientCreditsError,
  type ActivationRecord,
  type EnrichmentBatch,
  type EnrichmentJob,
  type EnrichmentStore,
  type JobStatus,
  type ListJobsOptions,
  type ProspectList,
  type ProspectScore,
} from "./types.js";
import { trackCreditAdd, trackCreditSpend } from "../analytics-events.js";
import { assertSubscriptionAllowsUse } from "../cops-subscription-access.js";
import { availableCredits } from "../api-credits.service.js";

const {
  creditBalances,
  prospectActivations,
  lists,
  listMembers,
  enrichmentJobs,
  enrichmentResults,
  enrichmentAttempts,
  enrichmentBatches,
  prospectScores,
} = schema;

/** Job ids per detail query, well under PostgreSQL's 65,535 bind parameters. */
const JOB_DETAIL_CHUNK = 1000;

/** Drizzle/PostgreSQL implementation — used when DATABASE_URL is configured. */
export class DbStore implements EnrichmentStore {
  constructor(private readonly db: Db) {}

  async getCreditBalance(workspaceId: string): Promise<number> {
    const [row] = await this.db
      .select()
      .from(creditBalances)
      .where(scopedTo(creditBalances, workspaceId));
    return row?.balance ?? 0;
  }

  /** Mirrors deductCredits' checks (subscription access, balance minus active holds) without spending. */
  async canSpend(workspaceId: string, amount: number): Promise<boolean> {
    try {
      await assertSubscriptionAllowsUse(this.db, workspaceId);
      const { available } = await availableCredits(this.db, workspaceId);
      return available >= amount;
    } catch {
      return false;
    }
  }

  /** Positive amounts are refunds of earlier spend (e.g. a failed export) unless they are grants. */
  async addCredits(workspaceId: string, amount: number, action: string, ref?: string): Promise<number> {
    if (amount === 0) return this.getCreditBalance(workspaceId);
    const kind: CreditKind = amount < 0 ? "consume" : action.endsWith("_refund") ? "refund" : "grant";
    const { balance } = await postCreditTransaction(this.db, {
      workspaceId,
      amount,
      kind,
      action,
      referenceId: ref ?? null,
      allowNegativeBalance: true,
    });
    if (amount > 0) trackCreditAdd(workspaceId, amount, action, ref);
    else if (amount < 0) trackCreditSpend(workspaceId, Math.abs(amount), action, ref);
    return balance;
  }

  /** The balance check and the write happen under the wallet lock, so two spends cannot overdraw. */
  async deductCredits(workspaceId: string, amount: number, action: string, ref?: string): Promise<number> {
    if (amount <= 0) return this.getCreditBalance(workspaceId);
    // COPS-08: a workspace restricted or suspended for an unpaid bill cannot spend new credits.
    await assertSubscriptionAllowsUse(this.db, workspaceId);
    try {
      const { balance } = await postCreditTransaction(this.db, {
        workspaceId,
        amount: -amount,
        kind: "consume",
        action,
        referenceId: ref ?? null,
      });
      trackCreditSpend(workspaceId, amount, action, ref);
      return balance;
    } catch (error) {
      if (error instanceof CreditLedgerError && error.code === "INSUFFICIENT_CREDITS") {
        // Credits held for in-flight public API requests aren't spendable, so they aren't "available" either.
        throw new InsufficientCreditsError(amount, Math.max(0, Number(error.details.balance ?? 0) - Number(error.details.held ?? 0)));
      }
      throw error;
    }
  }

  async upsertActivation(
    workspaceId: string,
    prospectId: string,
    companyId: string,
    snapshot: Record<string, unknown>
  ): Promise<ActivationRecord> {
    const patch = JSON.stringify(snapshot);
    const [row] = await this.db
      .insert(prospectActivations)
      .values({ workspaceId, prospectId, companyId, snapshot })
      .onConflictDoUpdate({
        target: [prospectActivations.workspaceId, prospectActivations.prospectId],
        set: {
          snapshot: sql`coalesce(${prospectActivations.snapshot}, '{}'::jsonb) || ${patch}::jsonb`,
          companyId,
          updatedAt: new Date(),
        },
      })
      .returning();
    return this.toActivation(row);
  }

  async listActivations(workspaceId: string): Promise<ActivationRecord[]> {
    const rows = await this.db
      .select()
      .from(prospectActivations)
      .where(scopedTo(prospectActivations, workspaceId))
      .orderBy(desc(prospectActivations.updatedAt));
    return rows.map((r) => this.toActivation(r));
  }

  async getActivation(workspaceId: string, prospectId: string): Promise<ActivationRecord | null> {
    const [row] = await this.db
      .select()
      .from(prospectActivations)
      .where(
        scopedTo(prospectActivations, workspaceId, eq(prospectActivations.prospectId, prospectId))
      );
    return row ? this.toActivation(row) : null;
  }

  async createList(workspaceId: string, name: string, prospectIds: string[]): Promise<ProspectList> {
    const [row] = await this.db.insert(lists).values({ workspaceId, name }).returning();
    if (prospectIds.length) {
      await this.db
        .insert(listMembers)
        .values(prospectIds.map((prospectId) => ({ listId: row.id, prospectId })))
        .onConflictDoNothing();
    }
    return {
      id: row.id,
      workspaceId,
      name: row.name,
      prospectCount: prospectIds.length,
      createdAt: row.createdAt.toISOString(),
    };
  }

  async addListMembers(
    workspaceId: string,
    listId: string,
    prospectIds: string[]
  ): Promise<ProspectList | null> {
    const [list] = await this.db
      .select()
      .from(lists)
      .where(scopedById(lists, workspaceId, listId));
    if (!list) return null;
    if (prospectIds.length) {
      await this.db
        .insert(listMembers)
        .values(prospectIds.map((prospectId) => ({ listId, prospectId })))
        .onConflictDoNothing();
    }
    const members = await this.db.select().from(listMembers).where(eq(listMembers.listId, listId));
    return {
      id: list.id,
      workspaceId,
      name: list.name,
      prospectCount: members.length,
      createdAt: list.createdAt.toISOString(),
    };
  }

  async listLists(workspaceId: string): Promise<ProspectList[]> {
    const rows = await this.db
      .select()
      .from(lists)
      .where(scopedTo(lists, workspaceId))
      .orderBy(desc(lists.createdAt));
    const out: ProspectList[] = [];
    for (const r of rows) {
      const members = await this.db.select().from(listMembers).where(eq(listMembers.listId, r.id));
      out.push({
        id: r.id,
        workspaceId,
        name: r.name,
        prospectCount: members.length,
        createdAt: r.createdAt.toISOString(),
      });
    }
    return out;
  }

  async renameList(workspaceId: string, listId: string, name: string): Promise<ProspectList | null> {
    const [row] = await this.db
      .update(lists)
      .set({ name, updatedAt: new Date() })
      .where(scopedById(lists, workspaceId, listId))
      .returning();
    if (!row) return null;
    const members = await this.db.select().from(listMembers).where(eq(listMembers.listId, listId));
    return { id: row.id, workspaceId, name: row.name, prospectCount: members.length, createdAt: row.createdAt.toISOString() };
  }

  async deleteList(workspaceId: string, listId: string): Promise<boolean> {
    const result = await this.db
      .delete(lists)
      .where(scopedById(lists, workspaceId, listId))
      .returning({ id: lists.id });
    return result.length > 0;
  }

  async removeMembersFromList(workspaceId: string, listId: string, prospectIds: string[]): Promise<ProspectList | null> {
    const [list] = await this.db
      .select()
      .from(lists)
      .where(scopedById(lists, workspaceId, listId));
    if (!list) return null;
    await this.db
      .delete(listMembers)
      .where(and(eq(listMembers.listId, listId), inArray(listMembers.prospectId, prospectIds)));
    const members = await this.db.select().from(listMembers).where(eq(listMembers.listId, listId));
    return { id: list.id, workspaceId, name: list.name, prospectCount: members.length, createdAt: list.createdAt.toISOString() };
  }

  async getListMemberIds(workspaceId: string, listId: string): Promise<string[]> {
    const [list] = await this.db
      .select()
      .from(lists)
      .where(scopedById(lists, workspaceId, listId));
    if (!list) return [];
    const rows = await this.db.select().from(listMembers).where(eq(listMembers.listId, listId));
    return rows.map((r) => r.prospectId);
  }

  async createJob(job: Omit<EnrichmentJob, "id">): Promise<EnrichmentJob> {
    const [row] = await this.db
      .insert(enrichmentJobs)
      .values({
        workspaceId: job.workspaceId,
        prospectId: job.prospectId,
        activationId: job.activationId!,
        batchId: job.batchId ?? undefined,
        status: job.status,
        trigger: job.trigger,
        fieldsRequested: job.fieldsRequested,
        creditsUsed: job.creditsUsed,
      })
      .returning();
    const created = await this.getJob(job.workspaceId, row.id);
    return (
      created ?? {
        ...job,
        id: row.id,
        queuedAt: row.queuedAt.toISOString(),
        startedAt: row.startedAt?.toISOString() ?? null,
        completedAt: row.completedAt?.toISOString() ?? null,
      }
    );
  }

  async updateJob(id: string, patch: Partial<EnrichmentJob>): Promise<EnrichmentJob | null> {
    const set: Record<string, unknown> = {};
    if (patch.status !== undefined) set.status = patch.status;
    if (patch.creditsUsed !== undefined) set.creditsUsed = patch.creditsUsed;
    if (patch.errorMessage !== undefined) set.errorMessage = patch.errorMessage;
    if (patch.startedAt !== undefined) set.startedAt = patch.startedAt ? new Date(patch.startedAt) : null;
    if (patch.completedAt !== undefined) set.completedAt = patch.completedAt ? new Date(patch.completedAt) : null;

    if (Object.keys(set).length) {
      await this.db.update(enrichmentJobs).set(set).where(eq(enrichmentJobs.id, id));
    }

    const [job] =
      patch.results !== undefined || patch.attempts !== undefined
        ? await this.db.select().from(enrichmentJobs).where(eq(enrichmentJobs.id, id))
        : [];

    if (patch.results !== undefined && job) {
      await this.db.delete(enrichmentResults).where(eq(enrichmentResults.enrichmentJobId, id));
      if (patch.results.length) {
        await this.db.insert(enrichmentResults).values(
          patch.results.map((r) => this.toResultRow(id, job.workspaceId, job.prospectId, r))
        );
      }
    }

    if (patch.attempts !== undefined && job) {
      await this.db.delete(enrichmentAttempts).where(eq(enrichmentAttempts.enrichmentJobId, id));
      if (patch.attempts.length) {
        await this.db.insert(enrichmentAttempts).values(
          patch.attempts.map((a) => ({
            enrichmentJobId: id,
            workspaceId: job.workspaceId,
            attemptOrder: a.order,
            provider: a.provider,
            operation: a.operation,
            status: a.status,
            latencyMs: a.latencyMs,
            errorMessage: a.detail ?? null,
            requestInput: {},
            completedAt: new Date(),
          }))
        );
      }
    }

    const [updated] = await this.db.select().from(enrichmentJobs).where(eq(enrichmentJobs.id, id));
    return updated
      ? this.toJob(updated, await this.loadResults(id), await this.loadAttempts(id))
      : null;
  }

  async getJob(workspaceId: string, id: string): Promise<EnrichmentJob | null> {
    const [row] = await this.db
      .select()
      .from(enrichmentJobs)
      .where(and(scopedById(enrichmentJobs, workspaceId, id), eq(enrichmentJobs.kind, "contact_waterfall")));
    return row ? this.toJob(row, await this.loadResults(id), await this.loadAttempts(id)) : null;
  }

  async listJobs(workspaceId: string, opts: ListJobsOptions = {}): Promise<EnrichmentJob[]> {
    const query = this.db
      .select()
      .from(enrichmentJobs)
      // Provider profile jobs (ENR-04) have their own read model in provider-jobs.service.ts.
      .where(
        scopedTo(
          enrichmentJobs,
          workspaceId,
          eq(enrichmentJobs.kind, "contact_waterfall"),
          ...(opts.since ? [gte(enrichmentJobs.queuedAt, opts.since)] : [])
        )
      )
      .orderBy(desc(enrichmentJobs.queuedAt));
    const rows = await (opts.limit !== undefined ? query.limit(opts.limit) : query);
    if (opts.withoutDetails) return rows.map((row) => this.toJob(row, [], []));

    // One query per chunk of jobs rather than two per job.
    const ids = rows.map((row) => row.id);
    const results = new Map<string, FieldResult[]>();
    const attempts = new Map<string, AttemptLog[]>();
    for (let i = 0; i < ids.length; i += JOB_DETAIL_CHUNK) {
      const chunk = ids.slice(i, i + JOB_DETAIL_CHUNK);
      const [resultRows, attemptRows] = await Promise.all([
        this.db
          .select()
          .from(enrichmentResults)
          .where(scopedTo(enrichmentResults, workspaceId, inArray(enrichmentResults.enrichmentJobId, chunk))),
        this.db
          .select()
          .from(enrichmentAttempts)
          .where(scopedTo(enrichmentAttempts, workspaceId, inArray(enrichmentAttempts.enrichmentJobId, chunk)))
          .orderBy(enrichmentAttempts.attemptOrder),
      ]);
      for (const r of resultRows) {
        const list = results.get(r.enrichmentJobId);
        if (list) list.push(this.toFieldResult(r));
        else results.set(r.enrichmentJobId, [this.toFieldResult(r)]);
      }
      for (const r of attemptRows) {
        const list = attempts.get(r.enrichmentJobId);
        if (list) list.push(this.toAttempt(r));
        else attempts.set(r.enrichmentJobId, [this.toAttempt(r)]);
      }
    }
    return rows.map((row) => this.toJob(row, results.get(row.id) ?? [], attempts.get(row.id) ?? []));
  }

  async createBatch(batch: Omit<EnrichmentBatch, "id">): Promise<EnrichmentBatch> {
    const [row] = await this.db
      .insert(enrichmentBatches)
      .values({
        workspaceId: batch.workspaceId,
        listId: batch.listId ?? undefined,
        total: batch.total,
        done: batch.done,
        failed: batch.failed,
        status: batch.status,
      })
      .returning();
    return { ...batch, id: row.id };
  }

  async updateBatch(id: string, patch: Partial<EnrichmentBatch>): Promise<EnrichmentBatch | null> {
    const set: Record<string, unknown> = {};
    if (patch.done !== undefined) set.done = patch.done;
    if (patch.failed !== undefined) set.failed = patch.failed;
    if (patch.status !== undefined) set.status = patch.status;
    if (Object.keys(set).length) {
      await this.db.update(enrichmentBatches).set(set).where(eq(enrichmentBatches.id, id));
    }
    const [row] = await this.db.select().from(enrichmentBatches).where(eq(enrichmentBatches.id, id));
    return row ? this.toBatch(row) : null;
  }

  async getBatch(workspaceId: string, id: string): Promise<EnrichmentBatch | null> {
    const [row] = await this.db
      .select()
      .from(enrichmentBatches)
      .where(scopedById(enrichmentBatches, workspaceId, id));
    if (!row) return null;
    const jobs = await this.db.select().from(enrichmentJobs).where(eq(enrichmentJobs.batchId, id));
    return { ...this.toBatch(row), jobIds: jobs.map((j) => j.id) };
  }

  async setScore(score: ProspectScore): Promise<ProspectScore> {
    await this.db
      .insert(prospectScores)
      .values({
        workspaceId: score.workspaceId,
        prospectId: score.prospectId,
        score: score.score,
        reasoning: score.reasoning,
        priority: score.priority,
        painPoints: score.painPoints,
        painPointsRationale: score.painPointsRationale,
        icpVersion: score.icpVersion ?? null,
        source: score.source ?? null,
        dimensions: score.dimensions ?? null,
        coverage: score.coverage ?? null,
      })
      .onConflictDoUpdate({
        target: [prospectScores.workspaceId, prospectScores.prospectId],
        set: {
          score: score.score,
          reasoning: score.reasoning,
          priority: score.priority,
          painPoints: score.painPoints,
          painPointsRationale: score.painPointsRationale,
          icpVersion: score.icpVersion ?? null,
          source: score.source ?? null,
          dimensions: score.dimensions ?? null,
          coverage: score.coverage ?? null,
          scoredAt: new Date(),
        },
      });
    return score;
  }

  async getScore(workspaceId: string, prospectId: string): Promise<ProspectScore | null> {
    const [row] = await this.db
      .select()
      .from(prospectScores)
      .where(scopedTo(prospectScores, workspaceId, eq(prospectScores.prospectId, prospectId)));
    return row
      ? {
          workspaceId,
          prospectId,
          score: row.score,
          priority: row.priority,
          reasoning: row.reasoning,
          painPoints: row.painPoints ?? [],
          painPointsRationale: row.painPointsRationale ?? null,
          scoredAt: row.scoredAt.toISOString(),
          ...scoreDetail(row),
        }
      : null;
  }

  async getScoresForProspects(workspaceId: string, prospectIds: string[]): Promise<ProspectScore[]> {
    if (!prospectIds.length) return [];
    const rows = await this.db
      .select()
      .from(prospectScores)
      .where(
        scopedTo(prospectScores, workspaceId, inArray(prospectScores.prospectId, prospectIds))
      );
    return rows.map((row) => ({
      workspaceId,
      prospectId: row.prospectId,
      score: row.score,
      priority: row.priority,
      reasoning: row.reasoning,
      painPoints: row.painPoints ?? [],
      painPointsRationale: row.painPointsRationale ?? null,
      scoredAt: row.scoredAt.toISOString(),
      ...scoreDetail(row),
    }));
  }

  async getList(workspaceId: string, listId: string): Promise<ProspectList | null> {
    const [list] = await this.db
      .select()
      .from(lists)
      .where(scopedById(lists, workspaceId, listId));
    if (!list) return null;
    const members = await this.db.select().from(listMembers).where(eq(listMembers.listId, listId));
    return {
      id: list.id,
      workspaceId,
      name: list.name,
      prospectCount: members.length,
      createdAt: list.createdAt.toISOString(),
    };
  }

  // --- mappers -------------------------------------------------------------

  private async loadAttempts(jobId: string): Promise<AttemptLog[]> {
    const rows = await this.db
      .select()
      .from(enrichmentAttempts)
      .where(eq(enrichmentAttempts.enrichmentJobId, jobId))
      .orderBy(enrichmentAttempts.attemptOrder);
    return rows.map((r) => this.toAttempt(r));
  }

  private toAttempt(r: typeof enrichmentAttempts.$inferSelect): AttemptLog {
    return {
      order: r.attemptOrder,
      provider: r.provider,
      operation: r.operation,
      status: r.status as AttemptStatus,
      latencyMs: r.latencyMs ?? 0,
      detail: r.errorMessage ?? undefined,
    };
  }

  private async loadResults(jobId: string): Promise<FieldResult[]> {
    const rows = await this.db
      .select()
      .from(enrichmentResults)
      .where(eq(enrichmentResults.enrichmentJobId, jobId));
    return rows.map((r) => this.toFieldResult(r));
  }

  private toFieldResult(r: typeof enrichmentResults.$inferSelect): FieldResult {
    return {
      field: r.fieldName,
      value: r.fieldValue ?? undefined,
      valueJson: r.fieldValueJson ?? undefined,
      provider: r.sourceProvider,
      confidence: r.confidence ? Number(r.confidence) : undefined,
      validationStatus: r.validationStatus ?? undefined,
      isPrimary: r.isPrimary,
    };
  }

  private toResultRow(
    jobId: string,
    workspaceId: string,
    prospectId: string,
    r: FieldResult
  ) {
    return {
      enrichmentJobId: jobId,
      workspaceId,
      prospectId,
      fieldName: r.field,
      fieldValue: r.value ?? null,
      fieldValueJson: r.valueJson ?? null,
      sourceProvider: r.provider,
      confidence: r.confidence != null ? r.confidence.toFixed(4) : null,
      validationStatus: r.validationStatus ?? null,
      isPrimary: r.isPrimary ?? false,
    };
  }

  private toActivation(row: typeof prospectActivations.$inferSelect): ActivationRecord {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      prospectId: row.prospectId,
      // company_id is nullable since ENR-01; ActivationRecord keeps a string, empty when unknown.
      companyId: row.companyId ?? "",
      snapshot: (row.snapshot ?? {}) as Record<string, unknown>,
      activatedAt: row.activatedAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private toJob(
    row: typeof enrichmentJobs.$inferSelect,
    results: FieldResult[],
    attempts: EnrichmentJob["attempts"] = []
  ): EnrichmentJob {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      prospectId: row.prospectId,
      activationId: row.activationId,
      batchId: row.batchId ?? null,
      status: row.status as JobStatus,
      trigger: row.trigger,
      fieldsRequested: row.fieldsRequested,
      results,
      attempts,
      creditsUsed: row.creditsUsed,
      errorMessage: row.errorMessage ?? null,
      queuedAt: row.queuedAt.toISOString(),
      startedAt: row.startedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
    };
  }

  private toBatch(row: typeof enrichmentBatches.$inferSelect): EnrichmentBatch {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      listId: row.listId ?? null,
      total: row.total,
      done: row.done,
      failed: row.failed,
      status: row.status as JobStatus,
      jobIds: [],
      createdAt: row.createdAt.toISOString(),
    };
  }
}

/** The 0216 score-detail columns; all null on rows scored before them. */
function scoreDetail(row: typeof prospectScores.$inferSelect) {
  return {
    icpVersion: row.icpVersion ?? null,
    source: row.source ?? null,
    dimensions: (row.dimensions as Record<string, unknown> | null) ?? null,
    coverage: row.coverage ?? null,
    lowConfidence: row.coverage == null ? null : row.coverage < 0.5,
  };
}
