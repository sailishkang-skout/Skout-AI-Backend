import { and, desc, eq, gte, ilike, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, recordEvidence, getLatestEvidenceByAttribute } from "@skout/db";
import { appendCopsEvent, createCopsEvent, type DealCreateInput, type DealUpdateInput } from "@skout/shared";
import { HttpError } from "@skout/auth";
import type { CompaniesService } from "./companies.service.js";
import type { PipelinesService } from "./pipelines.service.js";
import type { ActivitiesService } from "./activities.service.js";
import { buildAuditService, type AuditService } from "./audit.service.js";
import { serviceLog } from "../lib/obs.js";
import {
  asFieldSourcesMap,
  filterAutoFillablePatch,
  mergeAutoFillSources,
  DEFAULT_AUTO_FILL_CONFIDENCE,
  type FieldSource,
  type FieldSourcesMap,
} from "../utils/field-sources.js";
import { emitSkoutEvent } from "./skout-event.service.js";
import type { Env } from "../config/env.js";

const log = serviceLog("deals");
const { deals, pipelines, pipelineStages } = schema;

export interface DealDto {
  id: string;
  workspaceId: string;
  companyId: string | null;
  pipelineId: string;
  stageId: string;
  ownerId: string | null;
  name: string;
  amount: number | null;
  currency: string;
  closeDate: string | null;
  /** When it was won or lost; null while open. */
  closedAt: string | null;
  probability: number | null;
  status: string;
  leadSource: string | null;
  leadSourceDetail: string | null;
  fieldSources: FieldSourcesMap;
  createdAt: string;
  updatedAt: string;
}

/** R16.3 — fields an LLM transcript extraction (or other auto-fill source) may set: budget → amount, timeline → closeDate. */
export interface DealAutoFillPatch {
  amount?: number;
  closeDate?: string;
}

export interface CurrencyValue {
  currency: string;
  value: number;
}

export interface DealsSummaryDto {
  workspaceId: string;
  openDeals: number;
  /** Open pipeline value, broken out per currency — deal amounts are never summed across
   *  currencies (a $50k deal and a ₹50k deal are not the same 50k). */
  valueByCurrency: CurrencyValue[];
  stages: { stageId: string; name: string; count: number; valueByCurrency: CurrencyValue[] }[];
}

function toDto(row: typeof deals.$inferSelect): DealDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    companyId: row.companyId,
    pipelineId: row.pipelineId,
    stageId: row.stageId,
    ownerId: row.ownerId,
    name: row.name,
    amount: row.amount === null ? null : Number(row.amount),
    currency: row.currency,
    closeDate: row.closeDate,
    closedAt: row.closedAt?.toISOString() ?? null,
    probability: row.probability,
    status: row.status,
    leadSource: row.leadSource,
    leadSourceDetail: row.leadSourceDetail,
    fieldSources: asFieldSourcesMap(row.fieldSources),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface WinLossOutcome {
  count: number;
  valueByCurrency: CurrencyValue[];
  /** Mean days from creation to close; null when nothing closed. */
  averageDaysToClose: number | null;
}

export interface WinLossDto {
  workspaceId: string;
  months: number;
  won: WinLossOutcome;
  lost: WinLossOutcome;
  /** Won / (won + lost), 0 to 1; null when nothing closed. */
  winRate: number | null;
  /** Oldest first, one entry per calendar month (UTC), including empty ones. */
  byMonth: { month: string; won: number; lost: number; wonValueByCurrency: CurrencyValue[] }[];
  byLeadSource: { source: string | null; won: number; lost: number }[];
  byOwner: { ownerId: string | null; ownerName: string | null; won: number; lost: number }[];
  recent: {
    id: string;
    name: string;
    companyName: string | null;
    outcome: "won" | "lost";
    amount: number | null;
    currency: string;
    closedAt: string;
  }[];
}

/** Closed deals needed before the market (TAM) gate passes; same number as REGIONAL_TAM_MIN_DEALS in apps/api. */
const TAM_MIN_CLOSED_DEALS = 4;

function isQualifiedStage(stageName: string | undefined): boolean {
  return stageName?.trim().toLowerCase() === "qualified";
}

async function appendOpportunityQualified(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  input: { workspaceId: string; opportunityId: string; companyId: string | null; actorId?: string }
): Promise<void> {
  if (!input.companyId) {
    log.warn("qualified opportunity has no linked company; COPS event was not created", {
      workspaceId: input.workspaceId,
      opportunityId: input.opportunityId,
    });
    return;
  }
  await tx
    .insert(schema.copsLifecycleStates)
    .values({
      workspaceId: input.workspaceId,
      dimension: "opportunity",
      entityId: input.opportunityId,
      state: "qualified",
    })
    .onConflictDoNothing();
  const event = createCopsEvent({
    eventType: "OpportunityQualified",
    tenantId: input.workspaceId,
    aggregateType: "opportunity",
    aggregateId: input.opportunityId,
    actor: { type: input.actorId ? "user" : "system", id: input.actorId ?? null },
    payload: { opportunity_id: input.opportunityId, account_id: input.companyId },
  });
  await appendCopsEvent(tx as never, event);
}

interface ClosedDealRow {
  id: string;
  name: string;
  status: string;
  amount: string | null;
  currency: string;
  leadSource: string | null;
  ownerId: string | null;
  ownerName: string | null;
  ownerEmail: string | null;
  companyName: string | null;
  createdAt: Date;
  closedAt: Date | null;
}

const RECENT_RESULTS = 8;

export function summarizeWinLoss(workspaceId: string, months: number, start: Date, rows: ClosedDealRow[]): WinLossDto {
  const addValue = (list: CurrencyValue[], row: ClosedDealRow) => {
    if (row.amount === null) return;
    const found = list.find((v) => v.currency === row.currency);
    if (found) found.value += Number(row.amount);
    else list.push({ currency: row.currency, value: Number(row.amount) });
  };
  const outcome = (status: "won" | "lost"): WinLossOutcome => {
    const own = rows.filter((r) => r.status === status);
    const valueByCurrency: CurrencyValue[] = [];
    own.forEach((r) => addValue(valueByCurrency, r));
    const days = own.map((r) => Math.max(0, (r.closedAt!.getTime() - r.createdAt.getTime()) / 86_400_000));
    return {
      count: own.length,
      valueByCurrency,
      averageDaysToClose: days.length ? Math.round(days.reduce((a, b) => a + b, 0) / days.length) : null,
    };
  };
  const byMonth = Array.from({ length: months }, (_, i) => ({
    month: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1)).toISOString().slice(0, 7),
    won: 0,
    lost: 0,
    wonValueByCurrency: [] as CurrencyValue[],
  }));
  const sources = new Map<string | null, { source: string | null; won: number; lost: number }>();
  const owners = new Map<string | null, { ownerId: string | null; ownerName: string | null; won: number; lost: number }>();
  for (const row of rows) {
    const key = row.status === "won" ? "won" : "lost";
    const month = byMonth.find((m) => m.month === row.closedAt!.toISOString().slice(0, 7));
    if (month) {
      month[key] += 1;
      if (key === "won") addValue(month.wonValueByCurrency, row);
    }
    const source = sources.get(row.leadSource) ?? { source: row.leadSource, won: 0, lost: 0 };
    source[key] += 1;
    sources.set(row.leadSource, source);
    const owner = owners.get(row.ownerId) ?? { ownerId: row.ownerId, ownerName: row.ownerName ?? row.ownerEmail, won: 0, lost: 0 };
    owner[key] += 1;
    owners.set(row.ownerId, owner);
  }
  const won = outcome("won");
  const lost = outcome("lost");
  const bySize = <T extends { won: number; lost: number }>(list: Iterable<T>) => [...list].sort((a, b) => b.won + b.lost - (a.won + a.lost));
  return {
    workspaceId,
    months,
    won,
    lost,
    winRate: rows.length ? won.count / rows.length : null,
    byMonth,
    byLeadSource: bySize(sources.values()),
    byOwner: bySize(owners.values()),
    recent: rows.slice(0, RECENT_RESULTS).map((r) => ({
      id: r.id,
      name: r.name,
      companyName: r.companyName,
      outcome: r.status === "won" ? "won" : "lost",
      amount: r.amount === null ? null : Number(r.amount),
      currency: r.currency,
      closedAt: r.closedAt!.toISOString(),
    })),
  };
}

export class DealsService {
  constructor(
    private readonly db: Db,
    private readonly companiesService: CompaniesService,
    private readonly pipelinesService: PipelinesService,
    private readonly activitiesService: ActivitiesService,
    private readonly auditService: AuditService,
    private readonly config?: Env
  ) {}

  async list(
    workspaceId: string,
    options: { limit: number; offset: number; stageId?: string; status?: string; ownerId?: string; search?: string }
  ): Promise<{ data: DealDto[]; total: number }> {
    const conditions = [eq(deals.workspaceId, workspaceId), isNull(deals.deletedAt)];
    if (options.stageId) conditions.push(eq(deals.stageId, options.stageId));
    if (options.status) conditions.push(eq(deals.status, options.status));
    if (options.ownerId) conditions.push(eq(deals.ownerId, options.ownerId));
    if (options.search) conditions.push(ilike(deals.name, `%${options.search}%`));

    const rows = await this.db
      .select()
      .from(deals)
      .where(and(...conditions))
      // Newest first, so a deal just created is at the top.
      .orderBy(desc(deals.createdAt), desc(deals.id))
      .limit(options.limit)
      .offset(options.offset);

    const all = await this.db
      .select({ id: deals.id })
      .from(deals)
      .where(and(...conditions));

    return { data: rows.map(toDto), total: all.length };
  }

  async getById(workspaceId: string, id: string): Promise<DealDto | null> {
    const [row] = await this.db
      .select()
      .from(deals)
      .where(and(eq(deals.id, id), eq(deals.workspaceId, workspaceId), isNull(deals.deletedAt)))
      .limit(1);
    return row ? toDto(row) : null;
  }

  /**
   * R16.3 — auto-fill budget/timeline (amount/closeDate) extracted from a meeting transcript.
   * Same provenance rules as R13.3's contact/company autoFill: a manually-edited field is never
   * overwritten, and every applied field carries a confidence value.
   */
  async autoFill(
    workspaceId: string,
    id: string,
    patch: DealAutoFillPatch,
    source: FieldSource,
    confidence?: number
  ): Promise<{ deal: DealDto; applied: string[]; skipped: string[] } | null> {
    if (source === "manual") {
      throw new HttpError("invalid_auto_fill_source", 400, { reason: "use update() for manual edits" });
    }
    const existing = await this.getById(workspaceId, id);
    if (!existing) return null;

    const evidenceByAttribute = await getLatestEvidenceByAttribute(this.db, workspaceId, "deal", id);
    const { applied, skipped } = filterAutoFillablePatch(patch, existing.fieldSources, evidenceByAttribute);
    const appliedFields = Object.keys(applied);
    if (appliedFields.length === 0) {
      return { deal: existing, applied: [], skipped };
    }

    const nextFieldSources = mergeAutoFillSources(existing.fieldSources, appliedFields, source, confidence);

    const [row] = await this.db
      .update(deals)
      .set({
        ...(applied.amount !== undefined ? { amount: String(applied.amount) } : {}),
        ...(applied.closeDate !== undefined ? { closeDate: applied.closeDate } : {}),
        fieldSources: nextFieldSources,
        updatedAt: new Date(),
      })
      .where(and(eq(deals.id, id), eq(deals.workspaceId, workspaceId)))
      .returning();

    const dto = toDto(row);
    await this.auditService.record(workspaceId, undefined, "update", "deal", id, existing, dto);
    log.info("deal auto-filled", { workspaceId, dealId: id, source, applied: appliedFields, skipped });

    // §5.3 Task 37 — dual-write provenance into the canonical Evidence Ledger, closing the
    // parity gap with ContactsService.autoFill / CompaniesService.autoFill (both of which
    // already do this). Best-effort: must never fail the auto-fill itself.
    for (const field of appliedFields) {
      try {
        await recordEvidence(this.db, {
          workspaceId,
          entityType: "deal",
          entityId: id,
          attribute: field,
          value: (applied as Record<string, unknown>)[field as keyof typeof applied],
          source,
          observedAt: new Date(),
          confidence: confidence ?? DEFAULT_AUTO_FILL_CONFIDENCE[source],
          method: "crm_autofill",
        });
      } catch (err) {
        log.error("evidence ledger dual-write failed for deal auto-fill", { err, workspaceId, dealId: id, field });
      }
    }

    if (this.config) {
      await emitSkoutEvent(this.db, this.config, {
        type: "opportunity.updated",
        tenantId: workspaceId,
        aggregateId: id,
        data: {
          workspaceId,
          dealId: id,
          stageId: dto.stageId,
          status: dto.status,
          amount: dto.amount,
          currency: dto.currency,
          updatedBy: null,
          trigger: "auto_fill",
        },
      }).catch((err: unknown) => log.warn("failed to emit opportunity.updated", { err, workspaceId, dealId: id }));
    }

    return { deal: dto, applied: appliedFields, skipped };
  }

  async create(workspaceId: string, ownerId: string | undefined, input: DealCreateInput): Promise<DealDto> {
    if (!(await this.companiesService.existsInWorkspace(workspaceId, input.companyId))) {
      throw new HttpError("company_not_found", 404);
    }

    let pipelineId = input.pipelineId;
    let stageId = input.stageId;
    if (!pipelineId || !stageId) {
      const defaultPipeline = await this.pipelinesService.ensureDefaultPipeline(workspaceId);
      pipelineId = pipelineId ?? defaultPipeline.id;
      stageId = stageId ?? defaultPipeline.stages[0]?.id;
    }
    if (!stageId) throw new HttpError("pipeline_stage_required", 400);

    const dto = await this.db.transaction(async (tx) => {
      // No source given: the deal takes its company's (set once on the company, reused on every deal).
      let inheritedSource: { leadSource: string | null; leadSourceDetail: string | null } | undefined;
      if (input.leadSource === undefined && input.companyId) {
        [inheritedSource] = await tx
          .select({ leadSource: schema.companies.leadSource, leadSourceDetail: schema.companies.leadSourceDetail })
          .from(schema.companies)
          .where(and(eq(schema.companies.id, input.companyId), eq(schema.companies.workspaceId, workspaceId)))
          .limit(1);
      }
      const [row] = await tx
        .insert(deals)
        .values({
          workspaceId,
          companyId: input.companyId,
          pipelineId,
          stageId,
          ownerId: input.ownerId ?? ownerId,
          name: input.name,
          amount: input.amount?.toString(),
          currency: input.currency,
          closeDate: input.closeDate,
          probability: input.probability,
          status: await this.statusForStage(tx as unknown as Db, workspaceId, stageId),
          leadSource: input.leadSource !== undefined ? input.leadSource : inheritedSource?.leadSource ?? null,
          leadSourceDetail: input.leadSource !== undefined ? input.leadSourceDetail?.trim() || null : inheritedSource?.leadSourceDetail ?? null,
        })
        .returning();

      const created = toDto(row);
      const txAuditService = buildAuditService(tx as never);
      await txAuditService?.record(workspaceId, ownerId, "create", "deal", created.id, null, created);
      const [stage] = await tx
        .select({ name: pipelineStages.name })
        .from(pipelineStages)
        .where(and(eq(pipelineStages.id, stageId), eq(pipelineStages.pipelineId, pipelineId)))
        .limit(1);
      if (isQualifiedStage(stage?.name)) {
        await appendOpportunityQualified(tx, {
          workspaceId,
          opportunityId: created.id,
          companyId: created.companyId,
          actorId: ownerId,
        });
      }
      return created;
    });
    log.info("deal created", { workspaceId, dealId: dto.id });

    if (this.config) {
      await emitSkoutEvent(this.db, this.config, {
        type: "opportunity.updated",
        tenantId: workspaceId,
        aggregateId: dto.id,
        data: {
          workspaceId,
          dealId: dto.id,
          stageId: dto.stageId,
          status: dto.status,
          amount: dto.amount,
          currency: dto.currency,
          updatedBy: ownerId ?? null,
          trigger: "created",
        },
      }).catch((err: unknown) => log.warn("failed to emit opportunity.updated", { err, workspaceId, dealId: dto.id }));
    }
    if (dto.status === "won" || dto.status === "lost") await this.announceTamGate(workspaceId);

    return dto;
  }

  /**
   * A deal's status always follows its stage: won or lost in a closed stage, open anywhere else.
   * Reports, forecasts and the open pipeline read the status, so a stage move alone used to leave a
   * closed deal counted as open. Same rule as the ops portal's stage route (apps/api account-360).
   */
  private async statusForStage(db: Db, workspaceId: string, stageId: string): Promise<"open" | "won" | "lost"> {
    const [stage] = await db
      .select({ won: pipelineStages.isClosedWon, lost: pipelineStages.isClosedLost })
      .from(pipelineStages)
      .innerJoin(pipelines, eq(pipelines.id, pipelineStages.pipelineId))
      .where(and(eq(pipelineStages.id, stageId), eq(pipelines.workspaceId, workspaceId)))
      .limit(1);
    if (!stage) throw new HttpError("pipeline_stage_not_found", 404);
    return stage.won ? "won" : stage.lost ? "lost" : "open";
  }

  async update(workspaceId: string, id: string, input: DealUpdateInput, actorId: string | undefined): Promise<DealDto | null> {
    const existing = await this.getById(workspaceId, id);
    if (!existing) return null;

    if (input.companyId && !(await this.companiesService.existsInWorkspace(workspaceId, input.companyId))) {
      throw new HttpError("company_not_found", 404);
    }

    // R16.3 — a human editing amount/closeDate via this endpoint marks it "manual" so a later
    // transcript-extraction auto-fill can never silently overwrite it again.
    const editedAutoFillable = (["amount", "closeDate"] as const).filter((field) => input[field] !== undefined);
    const nextFieldSources =
      editedAutoFillable.length > 0
        ? Object.fromEntries(
            Object.entries(asFieldSourcesMap(existing.fieldSources)).concat(
              editedAutoFillable.map((field) => [field, { source: "manual" as const, setAt: new Date().toISOString() }])
            )
          )
        : undefined;

    const dto = await this.db.transaction(async (tx) => {
      const status =
        input.stageId !== undefined && input.stageId !== existing.stageId
          ? await this.statusForStage(tx as unknown as Db, workspaceId, input.stageId)
          : input.status;
      const [row] = await tx
        .update(deals)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.companyId !== undefined ? { companyId: input.companyId } : {}),
          ...(input.pipelineId !== undefined ? { pipelineId: input.pipelineId } : {}),
          ...(input.stageId !== undefined ? { stageId: input.stageId } : {}),
          ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
          ...(input.amount !== undefined ? { amount: input.amount.toString() } : {}),
          ...(input.currency !== undefined ? { currency: input.currency } : {}),
          ...(input.closeDate !== undefined ? { closeDate: input.closeDate } : {}),
          ...(input.probability !== undefined ? { probability: input.probability } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(input.leadSource !== undefined ? { leadSource: input.leadSource } : {}),
          ...(input.leadSourceDetail !== undefined ? { leadSourceDetail: input.leadSourceDetail?.trim() || null } : {}),
          ...(nextFieldSources !== undefined ? { fieldSources: nextFieldSources } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(deals.id, id), eq(deals.workspaceId, workspaceId)))
        .returning();

      if (!row) return null;
      const updated = toDto(row);
      const txAuditService = buildAuditService(tx as never);
      await txAuditService?.record(workspaceId, actorId, "update", "deal", id, existing, updated);

      if (input.stageId && input.stageId !== existing.stageId) {
        const [oldStage] = await tx
          .select({ name: pipelineStages.name })
          .from(pipelineStages)
          .where(eq(pipelineStages.id, existing.stageId))
          .limit(1);
        const [newStage] = await tx
          .select({ name: pipelineStages.name })
          .from(pipelineStages)
          .where(eq(pipelineStages.id, input.stageId))
          .limit(1);
        if (!isQualifiedStage(oldStage?.name) && isQualifiedStage(newStage?.name)) {
          await appendOpportunityQualified(tx, {
            workspaceId,
            opportunityId: updated.id,
            companyId: updated.companyId,
            actorId,
          });
        }
      }
      return updated;
    });
    // §5.3 — dual-write manual amount/closeDate into evidence_ledger (confidence 1.0). Best-effort.
    if (dto && editedAutoFillable.length > 0) {
      for (const field of editedAutoFillable) {
        try {
          await recordEvidence(this.db, {
            workspaceId,
            entityType: "deal",
            entityId: id,
            attribute: field,
            value: (dto as unknown as Record<string, unknown>)[field],
            source: "manual",
            observedAt: new Date(),
            confidence: 1.0,
            method: "crm_manual_edit",
            reviewerId: actorId,
            resolutionReason: "human_manual_edit",
          });
        } catch (err) {
          log.error("evidence ledger dual-write failed for deal manual edit", {
            err,
            workspaceId,
            dealId: id,
            field,
          });
        }
      }
    }

    if (dto && input.stageId && input.stageId !== existing.stageId) {
      const [oldStage] = await this.db
        .select({ name: pipelineStages.name })
        .from(pipelineStages)
        .where(eq(pipelineStages.id, existing.stageId))
        .limit(1);
      const [newStage] = await this.db
        .select({ name: pipelineStages.name })
        .from(pipelineStages)
        .where(eq(pipelineStages.id, input.stageId))
        .limit(1);

      await this.activitiesService.record(
        workspaceId,
        actorId,
        "deal",
        id,
        "stage_change",
        "Stage changed",
        `${oldStage?.name ?? "Unknown"} → ${newStage?.name ?? "Unknown"}`
      );
    }

    if (dto) log.info("deal updated", { workspaceId, dealId: id });
    if (dto && existing.status === "open" && dto.status !== "open") await this.announceTamGate(workspaceId);

    if (dto && this.config) {
      await emitSkoutEvent(this.db, this.config, {
        type: "opportunity.updated",
        tenantId: workspaceId,
        aggregateId: id,
        data: {
          workspaceId,
          dealId: id,
          stageId: dto.stageId,
          status: dto.status,
          amount: dto.amount,
          currency: dto.currency,
          updatedBy: actorId ?? null,
        },
      }).catch((err: unknown) => log.warn("failed to emit opportunity.updated", { err, workspaceId, dealId: id }));
    }

    return dto;
  }

  async softDelete(workspaceId: string, id: string, actorId: string | undefined): Promise<boolean> {
    const existing = await this.getById(workspaceId, id);
    if (!existing) return false;

    const [row] = await this.db
      .update(deals)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(deals.id, id), eq(deals.workspaceId, workspaceId)))
      .returning();

    const dto = row ? toDto(row) : null;
    if (dto) {
      await this.auditService.record(workspaceId, actorId, "delete", "deal", id, existing, dto);
    }
    log.info("deal soft-deleted", { workspaceId, dealId: id });

    if (dto && this.config) {
      await emitSkoutEvent(this.db, this.config, {
        type: "opportunity.updated",
        tenantId: workspaceId,
        aggregateId: id,
        data: {
          workspaceId,
          dealId: id,
          status: "deleted",
          deletedBy: actorId ?? null,
        },
      }).catch((err: unknown) => log.warn("failed to emit opportunity.updated", { err, workspaceId, dealId: id }));
    }

    return true;
  }

  async summary(workspaceId: string): Promise<DealsSummaryDto> {
    const rows = await this.db
      .select({
        stageId: deals.stageId,
        stageName: pipelineStages.name,
        currency: deals.currency,
        count: sql<number>`count(${deals.id})`,
        value: sql<string>`coalesce(sum(${deals.amount}), 0)`,
      })
      .from(deals)
      .innerJoin(pipelineStages, eq(pipelineStages.id, deals.stageId))
      .where(and(eq(deals.workspaceId, workspaceId), eq(deals.status, "open"), isNull(deals.deletedAt)))
      .groupBy(deals.stageId, pipelineStages.name, deals.currency);

    const stageOrder: string[] = [];
    const stagesById = new Map<string, { stageId: string; name: string; count: number; valueByCurrency: CurrencyValue[] }>();
    const totalByCurrency = new Map<string, number>();
    let openDeals = 0;

    for (const r of rows) {
      const count = Number(r.count);
      const value = Number(r.value);
      openDeals += count;
      totalByCurrency.set(r.currency, (totalByCurrency.get(r.currency) ?? 0) + value);

      let stage = stagesById.get(r.stageId);
      if (!stage) {
        stage = { stageId: r.stageId, name: r.stageName, count: 0, valueByCurrency: [] };
        stagesById.set(r.stageId, stage);
        stageOrder.push(r.stageId);
      }
      stage.count += count;
      stage.valueByCurrency.push({ currency: r.currency, value });
    }

    const stages = stageOrder.map((id) => stagesById.get(id)!);
    const valueByCurrency = Array.from(totalByCurrency, ([currency, value]) => ({ currency, value }));

    return { workspaceId, openDeals, valueByCurrency, stages };
  }

  /**
   * Closed Won and Closed Lost deals of the last `months` calendar months, this one included.
   * Amounts are never summed across currencies.
   */
  async winLoss(workspaceId: string, months: number): Promise<WinLossDto> {
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));
    const rows = await this.db
      .select({
        id: deals.id,
        name: deals.name,
        status: deals.status,
        amount: deals.amount,
        currency: deals.currency,
        leadSource: deals.leadSource,
        ownerId: deals.ownerId,
        ownerName: schema.users.fullName,
        ownerEmail: schema.users.email,
        companyName: schema.companies.name,
        createdAt: deals.createdAt,
        closedAt: deals.closedAt,
      })
      .from(deals)
      .leftJoin(schema.companies, and(eq(schema.companies.id, deals.companyId), isNull(schema.companies.deletedAt)))
      .leftJoin(schema.users, eq(schema.users.id, deals.ownerId))
      .where(and(eq(deals.workspaceId, workspaceId), inArray(deals.status, ["won", "lost"]), isNull(deals.deletedAt), gte(deals.closedAt, start)))
      .orderBy(desc(deals.closedAt), desc(deals.id));
    return summarizeWinLoss(workspaceId, months, start, rows);
  }

  /**
   * The market (TAM) gate passes once enough deals have closed. Announced once per workspace, when a
   * deal's close is what got it there.
   */
  private async announceTamGate(workspaceId: string): Promise<void> {
    if (!this.config) return;
    try {
      const [closed] = await this.db
        .select({ n: sql<number>`count(*)::int` })
        .from(deals)
        .where(and(eq(deals.workspaceId, workspaceId), inArray(deals.status, ["won", "lost"]), isNull(deals.deletedAt)));
      if (Number(closed?.n ?? 0) !== TAM_MIN_CLOSED_DEALS) return;
      const [sent] = await this.db
        .select({ id: schema.skoutEvents.id })
        .from(schema.skoutEvents)
        .where(and(eq(schema.skoutEvents.workspaceId, workspaceId), eq(schema.skoutEvents.type, "tam.approved")))
        .limit(1);
      if (sent) return;
      await emitSkoutEvent(this.db, this.config, {
        type: "tam.approved",
        tenantId: workspaceId,
        aggregateId: workspaceId,
        data: { dealsReviewed: TAM_MIN_CLOSED_DEALS, minDeals: TAM_MIN_CLOSED_DEALS },
      });
    } catch (err) {
      log.warn("failed to announce the TAM gate", { err, workspaceId });
    }
  }

  /**
   * GTM revamp — Pipeline Velocity chart. There's no daily snapshot of "open pipeline value on
   * that day" (deals change stage/status without a history table), so a true historical running
   * total can't be reconstructed honestly. This reports new pipeline created per day instead —
   * a real, exactly-computable "velocity" reading (how much pipeline the team is generating),
   * not a fabricated or misleading stand-in for a snapshot that doesn't exist. Limited to USD:
   * amounts are never summed across currencies elsewhere in this service either (see
   * DealsSummaryDto.valueByCurrency), and a single-line chart can't sensibly show several.
   */
  async pipelineVelocity(workspaceId: string, days = 30): Promise<{ date: string; value: number }[]> {
    const rows = await this.db
      .select({
        day: sql<string>`to_char(${deals.createdAt}, 'YYYY-MM-DD')`,
        value: sql<string>`coalesce(sum(${deals.amount}), 0)`,
      })
      .from(deals)
      .where(
        and(
          eq(deals.workspaceId, workspaceId),
          eq(deals.currency, "USD"),
          isNull(deals.deletedAt),
          sql`${deals.createdAt} >= now() - interval '${sql.raw(String(days))} days'`
        )
      )
      .groupBy(sql`to_char(${deals.createdAt}, 'YYYY-MM-DD')`);

    const valueByDay = new Map(rows.map((r) => [r.day, Number(r.value)]));
    const series: { date: string; value: number }[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = d.toISOString().slice(0, 10);
      series.push({ date: key, value: valueByDay.get(key) ?? 0 });
    }
    return series;
  }

  /**
   * GTM revamp — GTM Funnel chart's "opportunities" stage: count of deals CREATED in the
   * trailing `days` window, across every currency and status — unlike pipelineVelocity (USD-only,
   * value-summing) or summary() (open-only), "an opportunity was created" doesn't care about
   * currency or whether it's still open.
   */
  async createdCount(workspaceId: string, days = 30): Promise<number> {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const rows = await this.db
      .select({ id: deals.id })
      .from(deals)
      .where(and(eq(deals.workspaceId, workspaceId), isNull(deals.deletedAt), gte(deals.createdAt, since)));
    return rows.length;
  }
}

export function buildDealsService(
  db: Db | null,
  companiesService: CompaniesService | null,
  pipelinesService: PipelinesService | null,
  activitiesService: ActivitiesService | null,
  auditService: AuditService | null,
  config?: Env
): DealsService | null {
  return db && companiesService && pipelinesService && activitiesService && auditService
    ? new DealsService(db, companiesService, pipelinesService, activitiesService, auditService, config)
    : null;
}
