import { and, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema } from "@skout/db";
import { HttpError } from "../utils/http.js";
import {
  subscriptionAccessBlock,
  SUBSCRIPTION_ENTITLEMENT_KEY,
} from "./cops-subscription-access.js";
import { notifyPublicKeyChange } from "../lib/public-key-cache.js";

type ApiAddonRequestStatus = schema.ApiAddonRequestStatus;
const {
  workspaceApiSettings,
  apiTermsAcceptances,
  apiAddonRequests,
  entitlements,
  workspaces,
  creditTransactions,
  auditLogs,
  users,
} = schema;

/**
 * Public API add-on (PAPI-020, public API PRD ADD-1 to ADD-5, D2).
 *
 * The add-on is free. `workspace_api_settings.addon_enabled` is the switch; the `api.access`
 * entitlement (ADD-1) is written in the same transaction so entitlement listings show it too.
 * Turning it on needs a workspace Admin's approval and then Skout ops' approval (see requestAddon).
 */
export const API_ACCESS_ENTITLEMENT_KEY = "api.access";
/** Version of the API terms / acceptable use policy the approving workspace Admin accepts. Bump on change. */
export const API_TERMS_VERSION = "2026-11-25";

export type LiveKeyBlock =
  | "addon_disabled"
  | "workspace_suspended"
  /** Trial or early-access workspace that hasn't bought credits and has no CustomerOps override (ADD-4). */
  | "live_access_not_enabled"
  /** The member asking hasn't verified their email (users.is_active false), ADD-3. Per user, not per workspace. */
  | "user_not_active";

export interface AddonStatus {
  enabled: boolean;
  enabledAt: string | null;
  disabledReason: string | null;
  currentTermsVersion: string;
  acceptedTermsVersion: string | null;
  canCreateTestKeys: boolean;
  canCreateLiveKeys: boolean;
  liveKeyBlock: LiveKeyBlock | null;
  /** The workspace's latest add-on request (open or decided), so the page can show where it stands. */
  request: AddonRequestView | null;
}

async function settingsRow(db: Db, workspaceId: string) {
  const [row] = await db
    .select()
    .from(workspaceApiSettings)
    .where(eq(workspaceApiSettings.workspaceId, workspaceId))
    .limit(1);
  return row ?? null;
}

/** True for a workspace still on trial or waiting for early-access approval (ADD-4). */
async function isTrialOrPendingAccess(
  db: Db,
  workspaceId: string,
): Promise<boolean> {
  const [ws] = await db
    .select({ accessStatus: workspaces.accessStatus })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (ws && (ws.accessStatus === "pending" || ws.accessStatus === "invited"))
    return true;
  const [sub] = await db
    .select({ value: entitlements.value })
    .from(entitlements)
    .where(
      and(
        eq(entitlements.workspaceId, workspaceId),
        eq(entitlements.key, SUBSCRIPTION_ENTITLEMENT_KEY),
      ),
    )
    .limit(1);
  return (
    (sub?.value as { status?: unknown } | null | undefined)?.status === "trial"
  );
}

async function hasBoughtCredits(db: Db, workspaceId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: creditTransactions.id })
    .from(creditTransactions)
    .where(
      and(
        eq(creditTransactions.workspaceId, workspaceId),
        eq(creditTransactions.kind, "purchase"),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * Why this workspace can't create live keys right now, or null if it can (ADD-3, ADD-4).
 * Test keys only need the add-on. The per-user verified-email check happens at key creation.
 */
export async function liveKeyBlock(
  db: Db,
  workspaceId: string,
): Promise<LiveKeyBlock | null> {
  const settings = await settingsRow(db, workspaceId);
  if (!settings?.addonEnabled) return "addon_disabled";
  if (await subscriptionAccessBlock(db, workspaceId))
    return "workspace_suspended";
  if (
    !settings.liveAccessForTrial &&
    (await isTrialOrPendingAccess(db, workspaceId)) &&
    !(await hasBoughtCredits(db, workspaceId))
  ) {
    return "live_access_not_enabled";
  }
  return null;
}

/** Status for the workspace; with userId, canCreateLiveKeys also reflects that member (ADD-3). */
export async function getAddonStatus(
  db: Db,
  workspaceId: string,
  userId?: string,
): Promise<AddonStatus> {
  const settings = await settingsRow(db, workspaceId);
  const [accepted] = await db
    .select({ version: apiTermsAcceptances.termsVersion })
    .from(apiTermsAcceptances)
    .where(eq(apiTermsAcceptances.workspaceId, workspaceId))
    .orderBy(desc(apiTermsAcceptances.acceptedAt))
    .limit(1);
  let block: LiveKeyBlock | null = await liveKeyBlock(db, workspaceId);
  if (!block && userId) {
    const [u] = await db
      .select({ isActive: users.isActive })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (u?.isActive !== true) block = "user_not_active";
  }
  const enabled = Boolean(settings?.addonEnabled);
  return {
    enabled,
    enabledAt: settings?.addonEnabledAt?.toISOString() ?? null,
    disabledReason: settings?.addonDisabledReason ?? null,
    currentTermsVersion: API_TERMS_VERSION,
    acceptedTermsVersion: accepted?.version ?? null,
    canCreateTestKeys: enabled,
    canCreateLiveKeys: block === null,
    liveKeyBlock: block,
    request: await latestAddonRequest(db, workspaceId),
  };
}

/** 403 addon_disabled: every key in a workspace without the add-on is refused (ADD-5). */
export async function assertAddonEnabled(
  db: Db,
  workspaceId: string,
): Promise<void> {
  const settings = await settingsRow(db, workspaceId);
  if (!settings?.addonEnabled) {
    throw new HttpError("addon_disabled", 403, {
      message: "The API add-on is not enabled for this workspace.",
    });
  }
}

// ---- Approval flow (replaces the Owner self-serve switch of ADD-2) ------------------------------
//
// Nobody in a workspace can switch the add-on on alone:
//   1. any member asks (a Member's request waits for a workspace Owner or Admin);
//   2. a workspace Owner or Admin approves and accepts the API terms (their own request counts as this step);
//   3. Skout ops approve in CustomerOps, which enables the add-on.
// Either an Owner or Admin (step 2) or ops (step 3) can reject, with a reason.
// Owners count as Admins here (ADD-2): without that, a workspace with only its Owner could never get the add-on.

/** Owner or Admin: may accept the API terms and approve a request for the workspace (step 2). */
export function canApproveAddon(role: string | undefined | null): boolean {
  return role === "owner" || role === "admin";
}

export interface AddonRequestView {
  id: string;
  workspace_id: string;
  status: ApiAddonRequestStatus;
  requested_by: string | null;
  requested_by_email: string | null;
  requested_at: string;
  request_note: string | null;
  admin_decided_by: string | null;
  admin_decided_at: string | null;
  terms_version: string | null;
  ops_decided_at: string | null;
  decision_note: string | null;
}

type RequestRow = typeof apiAddonRequests.$inferSelect;

async function requestViews(
  db: Db,
  rows: RequestRow[],
): Promise<AddonRequestView[]> {
  const ids = [
    ...new Set(rows.map((r) => r.requestedBy).filter((x): x is string => !!x)),
  ];
  const emails = ids.length
    ? await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(inArray(users.id, ids))
    : [];
  const byId = new Map(emails.map((u) => [u.id, u.email]));
  return rows.map((r) => ({
    id: r.id,
    workspace_id: r.workspaceId,
    status: r.status,
    requested_by: r.requestedBy,
    requested_by_email: r.requestedBy
      ? (byId.get(r.requestedBy) ?? null)
      : null,
    requested_at: r.requestedAt.toISOString(),
    request_note: r.requestNote,
    admin_decided_by: r.adminDecidedBy,
    admin_decided_at: r.adminDecidedAt?.toISOString() ?? null,
    terms_version: r.termsVersion,
    ops_decided_at: r.opsDecidedAt?.toISOString() ?? null,
    decision_note: r.decisionNote,
  }));
}

/** The workspace's most recent request (open or decided), or null. */
export async function latestAddonRequest(
  db: Db,
  workspaceId: string,
): Promise<AddonRequestView | null> {
  const [row] = await db
    .select()
    .from(apiAddonRequests)
    .where(eq(apiAddonRequests.workspaceId, workspaceId))
    .orderBy(desc(apiAddonRequests.requestedAt))
    .limit(1);
  return row ? (await requestViews(db, [row]))[0]! : null;
}

function assertTerms(
  acceptTerms: boolean | undefined,
  termsVersion: string | undefined,
) {
  if (!acceptTerms || termsVersion !== API_TERMS_VERSION) {
    throw new HttpError("terms_not_accepted", 422, {
      message: "Accept the current API terms to approve the request.",
      current_terms_version: API_TERMS_VERSION,
    });
  }
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === "23505" || e?.cause?.code === "23505";
}

export interface RequestAddonInput {
  workspaceId: string;
  userId: string;
  role: string | undefined;
  note?: string;
  /** Required from an Admin, whose request also counts as the workspace approval. */
  acceptTerms?: boolean;
  termsVersion?: string;
  ip: string | null;
}

/** Step 1 (and step 2 for an Admin): ask for the add-on. */
export async function requestAddon(
  db: Db,
  input: RequestAddonInput,
): Promise<AddonRequestView> {
  if (!input.role || !["owner", "admin", "member"].includes(input.role)) {
    throw new HttpError("forbidden", 403, {
      message: "Only workspace members can ask for the API add-on.",
    });
  }
  const settings = await settingsRow(db, input.workspaceId);
  if (settings?.addonEnabled)
    throw new HttpError("already_enabled", 409, {
      message: "The API add-on is already enabled.",
    });
  const byAdmin = canApproveAddon(input.role);
  if (byAdmin) assertTerms(input.acceptTerms, input.termsVersion);
  const now = new Date();
  const note = input.note?.trim() || null;
  try {
    const row = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(apiAddonRequests)
        .values({
          workspaceId: input.workspaceId,
          status: byAdmin ? "pending_ops" : "pending_workspace_admin",
          requestedBy: input.userId,
          requestedAt: now,
          requestNote: note,
          ...(byAdmin
            ? {
                adminDecidedBy: input.userId,
                adminDecidedAt: now,
                termsVersion: API_TERMS_VERSION,
              }
            : {}),
          updatedAt: now,
        })
        .returning();
      if (byAdmin) {
        await tx.insert(apiTermsAcceptances).values({
          workspaceId: input.workspaceId,
          userId: input.userId,
          termsVersion: API_TERMS_VERSION,
          acceptedAt: now,
          ip: input.ip,
        });
      }
      await tx.insert(auditLogs).values({
        workspaceId: input.workspaceId,
        actorId: input.userId,
        action: "api_addon.requested",
        entityType: "api_addon_request",
        entityId: created!.id,
        afterState: {
          status: created!.status,
          ...(byAdmin ? { terms_version: API_TERMS_VERSION } : {}),
        },
      });
      return created!;
    });
    return (await requestViews(db, [row]))[0]!;
  } catch (err) {
    if (isUniqueViolation(err))
      throw new HttpError("request_pending", 409, {
        message:
          "A request for the API add-on is already waiting for approval.",
      });
    throw err;
  }
}

/** Moves a request from `from` to its next state; 404 if it isn't this workspace's, 409 if it already moved. */
async function transition(
  tx: Db,
  id: string,
  from: ApiAddonRequestStatus,
  set: Partial<typeof apiAddonRequests.$inferInsert>,
  workspaceId?: string,
): Promise<RequestRow> {
  const [row] = await tx
    .select()
    .from(apiAddonRequests)
    .where(eq(apiAddonRequests.id, id))
    .limit(1);
  if (!row || (workspaceId && row.workspaceId !== workspaceId))
    throw new HttpError("not_found", 404, { message: "Request not found." });
  const [moved] = await tx
    .update(apiAddonRequests)
    .set({ ...set, updatedAt: new Date() })
    .where(and(eq(apiAddonRequests.id, id), eq(apiAddonRequests.status, from)))
    .returning();
  if (!moved)
    throw new HttpError("request_already_decided", 409, {
      message: "This request has already been decided.",
    });
  return moved;
}

export interface AdminDecisionInput {
  workspaceId: string;
  userId: string;
  role: string | undefined;
  requestId: string;
  approve: boolean;
  acceptTerms?: boolean;
  termsVersion?: string;
  reason?: string;
  ip: string | null;
}

/** Step 2: a workspace Admin approves (accepting the terms) or rejects a member's request. */
export async function decideAsWorkspaceAdmin(
  db: Db,
  input: AdminDecisionInput,
): Promise<AddonRequestView> {
  if (!canApproveAddon(input.role)) {
    throw new HttpError("forbidden", 403, {
      message:
        "Only a workspace owner or admin can approve or reject API add-on requests.",
    });
  }
  const reason = input.reason?.trim() || null;
  if (input.approve) assertTerms(input.acceptTerms, input.termsVersion);
  else if (!reason)
    throw new HttpError("reason_required", 422, {
      message: "Give a reason for rejecting the request.",
    });
  const now = new Date();
  const row = await db.transaction(async (tx) => {
    const moved = await transition(
      tx as unknown as Db,
      input.requestId,
      "pending_workspace_admin",
      input.approve
        ? {
            status: "pending_ops",
            adminDecidedBy: input.userId,
            adminDecidedAt: now,
            termsVersion: API_TERMS_VERSION,
          }
        : {
            status: "rejected",
            adminDecidedBy: input.userId,
            adminDecidedAt: now,
            decisionNote: reason,
          },
      input.workspaceId,
    );
    if (input.approve) {
      await tx.insert(apiTermsAcceptances).values({
        workspaceId: input.workspaceId,
        userId: input.userId,
        termsVersion: API_TERMS_VERSION,
        acceptedAt: now,
        ip: input.ip,
      });
    }
    await tx.insert(auditLogs).values({
      workspaceId: input.workspaceId,
      actorId: input.userId,
      action: input.approve
        ? "api_addon.request_admin_approved"
        : "api_addon.request_rejected",
      entityType: "api_addon_request",
      entityId: moved.id,
      beforeState: { status: "pending_workspace_admin" },
      afterState: {
        status: moved.status,
        ...(input.approve ? { terms_version: API_TERMS_VERSION } : {}),
      },
      reason,
    });
    return moved;
  });
  return (await requestViews(db, [row]))[0]!;
}

/** CustomerOps queue: requests in one status (default: waiting for ops), newest first. */
export async function listAddonRequests(
  db: Db,
  opts: { status?: ApiAddonRequestStatus | "all"; limit?: number } = {},
): Promise<(AddonRequestView & { workspace_name: string })[]> {
  const status = opts.status ?? "pending_ops";
  const rows = await db
    .select()
    .from(apiAddonRequests)
    .where(status === "all" ? undefined : eq(apiAddonRequests.status, status))
    .orderBy(desc(apiAddonRequests.requestedAt))
    .limit(Math.min(opts.limit ?? 50, 200));
  const views = await requestViews(db, rows);
  const wsIds = [...new Set(rows.map((r) => r.workspaceId))];
  const names = wsIds.length
    ? await db
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces)
        .where(inArray(workspaces.id, wsIds))
    : [];
  const nameOf = new Map(names.map((w) => [w.id, w.name]));
  return views.map((v) => ({
    ...v,
    workspace_name: nameOf.get(v.workspace_id) ?? "",
  }));
}

export interface OpsDecisionInput {
  requestId: string;
  /** The Skout staff member deciding (a user in the internal workspace). */
  actorId: string;
  approve: boolean;
  note?: string;
}

/** Step 3: Skout ops approve (which enables the add-on) or reject a request the workspace Admin approved. */
export async function decideAsOps(
  db: Db,
  input: OpsDecisionInput,
): Promise<AddonRequestView> {
  const note = input.note?.trim() || null;
  if (!input.approve && !note)
    throw new HttpError("reason_required", 422, {
      message: "Give a reason for rejecting the request.",
    });
  const now = new Date();
  const row = await db.transaction(async (tx) => {
    const moved = await transition(
      tx as unknown as Db,
      input.requestId,
      "pending_ops",
      {
        status: input.approve ? "approved" : "rejected",
        opsDecidedBy: input.actorId,
        opsDecidedAt: now,
        decisionNote: note,
      },
    );
    const workspaceId = moved.workspaceId;
    const audit = {
      workspaceId,
      actorId: null,
      actorType: "staff",
      actorRef: input.actorId,
      reason: note,
    } as const;
    if (input.approve) {
      const [before] = await tx
        .select()
        .from(workspaceApiSettings)
        .where(eq(workspaceApiSettings.workspaceId, workspaceId))
        .limit(1);
      // addon_enabled_by is the workspace Admin who approved and accepted the terms.
      const enabledBy = moved.adminDecidedBy;
      await tx
        .insert(workspaceApiSettings)
        .values({
          workspaceId,
          addonEnabled: true,
          addonEnabledAt: now,
          addonEnabledBy: enabledBy,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: workspaceApiSettings.workspaceId,
          set: {
            addonEnabled: true,
            addonEnabledAt: now,
            addonEnabledBy: enabledBy,
            addonDisabledReason: null,
            updatedAt: now,
          },
        });
      await setAccessEntitlement(
        tx as unknown as Db,
        workspaceId,
        true,
        "customerops",
      );
      await tx.insert(auditLogs).values({
        ...audit,
        action: "api_addon.enabled",
        entityType: "workspace_api_settings",
        entityId: workspaceId,
        beforeState: { addon_enabled: Boolean(before?.addonEnabled) },
        afterState: {
          addon_enabled: true,
          terms_version: moved.termsVersion,
          request_id: moved.id,
        },
      });
    } else {
      await tx.insert(auditLogs).values({
        ...audit,
        action: "api_addon.request_rejected",
        entityType: "api_addon_request",
        entityId: moved.id,
        beforeState: { status: "pending_ops" },
        afterState: { status: "rejected" },
      });
    }
    return moved;
  });
  if (input.approve)
    await notifyPublicKeyChange({ workspaceId: row.workspaceId });
  return (await requestViews(db, [row]))[0]!;
}

export interface DisableAddonInput {
  workspaceId: string;
  /** The CustomerOps staff member (or system) turning it off. */
  actorId: string | null;
  actorType: "user" | "staff" | "system";
  reason: string;
}

/**
 * Turns the add-on off (ADD-5, used by CustomerOps). Every key in the workspace stops working
 * because the public auth hook checks `assertAddonEnabled` on each request.
 */
export async function disableAddon(
  db: Db,
  input: DisableAddonInput,
): Promise<void> {
  const reason = input.reason.trim();
  if (!reason)
    throw new HttpError("reason_required", 422, {
      message: "Give a reason for disabling the API add-on.",
    });
  const now = new Date();
  await db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(workspaceApiSettings)
      .where(eq(workspaceApiSettings.workspaceId, input.workspaceId))
      .limit(1);
    await tx
      .insert(workspaceApiSettings)
      .values({
        workspaceId: input.workspaceId,
        addonEnabled: false,
        addonDisabledReason: reason,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: workspaceApiSettings.workspaceId,
        set: {
          addonEnabled: false,
          addonDisabledReason: reason,
          updatedAt: now,
        },
      });
    await setAccessEntitlement(
      tx as unknown as Db,
      input.workspaceId,
      false,
      "customerops",
    );
    await tx.insert(auditLogs).values({
      workspaceId: input.workspaceId,
      actorId: input.actorType === "user" ? input.actorId : null,
      actorType: input.actorType,
      actorRef: input.actorType === "user" ? null : input.actorId,
      action: "api_addon.disabled",
      entityType: "workspace_api_settings",
      entityId: input.workspaceId,
      beforeState: { addon_enabled: Boolean(before?.addonEnabled) },
      afterState: { addon_enabled: false },
      reason,
    });
  });
  // ADD-5 / KEY-9: every cached key of the workspace is dropped on every instance.
  await notifyPublicKeyChange({ workspaceId: input.workspaceId });
}

/**
 * Skout ops turn the add-on back on (PAPI-090, OPS-1), e.g. after a suspension is resolved. Only for
 * a workspace whose Admin already accepted the current API terms; otherwise the workspace must go
 * through the request flow, so nobody gets the API without accepting the terms.
 */
export async function reenableAddonByOps(
  db: Db,
  input: { workspaceId: string; actorId: string; reason: string },
): Promise<void> {
  const reason = input.reason.trim();
  if (!reason)
    throw new HttpError("reason_required", 422, {
      message: "Give a reason for turning the API add-on back on.",
    });
  const [accepted] = await db
    .select({ version: apiTermsAcceptances.termsVersion })
    .from(apiTermsAcceptances)
    .where(
      and(
        eq(apiTermsAcceptances.workspaceId, input.workspaceId),
        eq(apiTermsAcceptances.termsVersion, API_TERMS_VERSION),
      ),
    )
    .limit(1);
  if (!accepted) {
    throw new HttpError("terms_not_accepted", 409, {
      message:
        "This workspace hasn't accepted the current API terms. Ask a workspace admin to request the API add-on instead.",
    });
  }
  const now = new Date();
  await db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(workspaceApiSettings)
      .where(eq(workspaceApiSettings.workspaceId, input.workspaceId))
      .limit(1);
    if (before?.addonEnabled)
      throw new HttpError("already_enabled", 409, {
        message: "The API add-on is already on.",
      });
    await tx
      .insert(workspaceApiSettings)
      .values({
        workspaceId: input.workspaceId,
        addonEnabled: true,
        addonEnabledAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: workspaceApiSettings.workspaceId,
        set: {
          addonEnabled: true,
          addonEnabledAt: now,
          addonDisabledReason: null,
          updatedAt: now,
        },
      });
    await setAccessEntitlement(
      tx as unknown as Db,
      input.workspaceId,
      true,
      "customerops",
    );
    await tx.insert(auditLogs).values({
      workspaceId: input.workspaceId,
      actorId: null,
      actorType: "staff",
      actorRef: input.actorId,
      action: "api_addon.enabled",
      entityType: "workspace_api_settings",
      entityId: input.workspaceId,
      beforeState: { addon_enabled: false },
      afterState: {
        addon_enabled: true,
        terms_version: API_TERMS_VERSION,
        via: "ops_reenable",
      },
      reason,
    });
  });
  await notifyPublicKeyChange({ workspaceId: input.workspaceId });
}

async function setAccessEntitlement(
  db: Db,
  workspaceId: string,
  enabled: boolean,
  source: string,
): Promise<void> {
  await db
    .insert(entitlements)
    .values({
      workspaceId,
      key: API_ACCESS_ENTITLEMENT_KEY,
      value: { enabled },
      source,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [entitlements.workspaceId, entitlements.key],
      set: { value: { enabled }, source, updatedAt: new Date() },
    });
}
