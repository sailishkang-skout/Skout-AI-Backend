import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db } from "@skout/db";
import { HttpError } from "../utils/http.js";
import { RATE_TIERS } from "../lib/public-rate-limit.js";
import {
  API_TERMS_VERSION,
  latestAddonRequest,
  type AddonRequestView,
} from "./public-api-addon.service.js";

const {
  workspaceApiSettings,
  workspaces,
  apiKeys,
  apiTermsAcceptances,
  auditLogs,
} = schema;

/** The env defaults a null per-workspace value falls back to. */
export interface ApiSettingsDefaults {
  verifyDailyQuota: number;
  searchDailyQuota: number;
  maxActiveKeys: number;
  lowBalanceThreshold: number;
}

const quota = z.number().int().min(1).max(10_000_000).nullable();

/** PUT body: any subset of the settings; null means "use the default". */
export const apiSettingsPatchSchema = z
  .object({
    live_access_for_trial: z.boolean(),
    rate_tier: z.enum(Object.keys(RATE_TIERS) as [string, ...string[]]),
    verify_daily_quota: quota,
    search_daily_quota: quota,
    monthly_credit_cap: z.number().int().min(1).max(100_000_000).nullable(),
    max_active_keys: z.number().int().min(1).max(100).nullable(),
    low_balance_threshold: z.number().int().min(0).max(10_000_000).nullable(),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, "Change at least one setting");
export type ApiSettingsPatch = z.infer<typeof apiSettingsPatchSchema>;

export interface WorkspaceApiSettingsView {
  workspace_id: string;
  workspace_name: string;
  addon: {
    enabled: boolean;
    enabled_at: string | null;
    disabled_reason: string | null;
    accepted_terms_version: string | null;
    current_terms_version: string;
  };
  request: AddonRequestView | null;
  active_keys: number;
  settings: {
    live_access_for_trial: boolean;
    rate_tier: string;
    verify_daily_quota: number | null;
    search_daily_quota: number | null;
    monthly_credit_cap: number | null;
    max_active_keys: number | null;
    low_balance_threshold: number | null;
  };
  defaults: {
    verify_daily_quota: number;
    search_daily_quota: number;
    max_active_keys: number;
    low_balance_threshold: number;
  };
  rate_tiers: { tier: string; multiplier: number }[];
  updated_at: string | null;
}

type Row = typeof workspaceApiSettings.$inferSelect;

function settingsOf(
  row: Row | undefined,
): WorkspaceApiSettingsView["settings"] {
  return {
    live_access_for_trial: row?.liveAccessForTrial ?? false,
    rate_tier: row?.rateTier ?? "standard",
    verify_daily_quota: row?.verifyDailyQuota ?? null,
    search_daily_quota: row?.searchDailyQuota ?? null,
    monthly_credit_cap: row?.monthlyCreditCap ?? null,
    max_active_keys: row?.maxActiveKeys ?? null,
    low_balance_threshold: row?.lowBalanceThreshold ?? null,
  };
}

/** PAPI-090 (OPS-1): a workspace's API add-on state and settings, with the defaults they override. */
export async function getWorkspaceApiSettings(
  db: Db,
  defaults: ApiSettingsDefaults,
  workspaceId: string,
  now = new Date(),
): Promise<WorkspaceApiSettingsView> {
  const [ws] = await db
    .select({ id: workspaces.id, name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (!ws)
    throw new HttpError("not_found", 404, { message: "Workspace not found." });
  const [[row], [accepted], keyCount, request] = await Promise.all([
    db
      .select()
      .from(workspaceApiSettings)
      .where(eq(workspaceApiSettings.workspaceId, workspaceId))
      .limit(1),
    db
      .select({ version: apiTermsAcceptances.termsVersion })
      .from(apiTermsAcceptances)
      .where(eq(apiTermsAcceptances.workspaceId, workspaceId))
      .orderBy(desc(apiTermsAcceptances.acceptedAt))
      .limit(1),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.workspaceId, workspaceId),
          isNull(apiKeys.revokedAt),
          gt(apiKeys.expiresAt, now),
          or(isNull(apiKeys.graceUntil), gt(apiKeys.graceUntil, now)),
        ),
      ),
    latestAddonRequest(db, workspaceId),
  ]);
  return {
    workspace_id: ws.id,
    workspace_name: ws.name,
    addon: {
      enabled: Boolean(row?.addonEnabled),
      enabled_at: row?.addonEnabledAt?.toISOString() ?? null,
      disabled_reason: row?.addonDisabledReason ?? null,
      accepted_terms_version: accepted?.version ?? null,
      current_terms_version: API_TERMS_VERSION,
    },
    request,
    active_keys: keyCount[0]?.n ?? 0,
    settings: settingsOf(row),
    defaults: {
      verify_daily_quota: defaults.verifyDailyQuota,
      search_daily_quota: defaults.searchDailyQuota,
      max_active_keys: defaults.maxActiveKeys,
      low_balance_threshold: defaults.lowBalanceThreshold,
    },
    rate_tiers: Object.entries(RATE_TIERS).map(([tier, multiplier]) => ({
      tier,
      multiplier,
    })),
    updated_at: row?.updatedAt?.toISOString() ?? null,
  };
}

const COLUMN: Record<keyof ApiSettingsPatch, keyof Row> = {
  live_access_for_trial: "liveAccessForTrial",
  rate_tier: "rateTier",
  verify_daily_quota: "verifyDailyQuota",
  search_daily_quota: "searchDailyQuota",
  monthly_credit_cap: "monthlyCreditCap",
  max_active_keys: "maxActiveKeys",
  low_balance_threshold: "lowBalanceThreshold",
};

/**
 * PAPI-090: change a workspace's API settings. One audit row with the old and new value of every
 * field that changed. Limits are read per request, so a change applies to the next call.
 */
export async function updateWorkspaceApiSettings(
  db: Db,
  defaults: ApiSettingsDefaults,
  input: {
    workspaceId: string;
    actorId: string;
    patch: ApiSettingsPatch;
    reason?: string;
  },
): Promise<WorkspaceApiSettingsView> {
  const [ws] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, input.workspaceId))
    .limit(1);
  if (!ws)
    throw new HttpError("not_found", 404, { message: "Workspace not found." });
  const now = new Date();
  await db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(workspaceApiSettings)
      .where(eq(workspaceApiSettings.workspaceId, input.workspaceId))
      .limit(1);
    const old = settingsOf(before);
    const set: Partial<typeof workspaceApiSettings.$inferInsert> = {
      updatedAt: now,
    };
    const changedBefore: Record<string, unknown> = {};
    const changedAfter: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(input.patch) as [
      keyof ApiSettingsPatch,
      unknown,
    ][]) {
      if (old[field] === value) continue;
      (set as Record<string, unknown>)[COLUMN[field]] = value;
      changedBefore[field] = old[field];
      changedAfter[field] = value;
    }
    if (Object.keys(changedAfter).length === 0) return;
    await tx
      .insert(workspaceApiSettings)
      .values({ workspaceId: input.workspaceId, ...set })
      .onConflictDoUpdate({ target: workspaceApiSettings.workspaceId, set });
    await tx.insert(auditLogs).values({
      workspaceId: input.workspaceId,
      actorId: null,
      actorType: "staff",
      actorRef: input.actorId,
      action: "api_settings.updated",
      entityType: "workspace_api_settings",
      entityId: input.workspaceId,
      beforeState: changedBefore,
      afterState: changedAfter,
      reason: input.reason?.trim() || null,
    });
  });
  return getWorkspaceApiSettings(db, defaults, input.workspaceId, now);
}
