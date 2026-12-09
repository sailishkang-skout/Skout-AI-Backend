import type { Db } from "@skout/db";
import { schema } from "@skout/db";
import { invalidateWorkspaceAccess } from "@skout/auth";
import { createLogger } from "@skout/observability";
import { and, asc, count, eq, inArray, ne, or, sql } from "drizzle-orm";
import { notifyPublicKeyChange } from "../lib/public-key-cache.js";
import { HttpError } from "../utils/http.js";
import { writeCopsAudit } from "./cops-platform.service.js";

const log = createLogger("account-erasure.service");

/**
 * Section 7.1 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: calendar_connections - delete by user id (owned by apps/crm)
 *   - Owning service: apps/crm (apps/api has direct Postgres access via the shared instance)
 *   - Reason: account erasure must remove the person's calendar OAuth tokens in the same
 *     transaction that anonymises the user row, so a failed erase leaves nothing half-deleted.
 *     An apps/crm call outside that transaction would lose that atomicity.
 *   - Review date: revisit when apps/crm exposes a transactional per-user erase hook
 */

export interface ErasureContext {
  /** Who triggered it: the user themselves, a COPS operator, or null for the scheduled worker. */
  actorId: string | null;
  /** The account deletion request id, when there is one. */
  requestId: string | null;
  /** Refuse (409 OWNER_REVIEW_REQUIRED) if the user owns any workspace. Used by self-serve deletion so an owner always goes to COPS review. */
  refuseIfOwner?: boolean;
}

export interface ErasureResult {
  /** Workspaces the user owned alone, now deleted with their data. */
  deletedWorkspaceIds: string[];
  /** Workspaces the user was a member of and has now left. Their data stays with the team. */
  leftWorkspaceIds: string[];
}

export interface OwnedWorkspace {
  workspaceId: string;
  name: string;
  /** Everyone in the workspace, the owner included. 1 means the owner is alone. */
  memberCount: number;
}

/** Workspaces the user owns, with how many members each has (owner included). */
export async function ownedWorkspaces(db: Db, userId: string): Promise<OwnedWorkspace[]> {
  const owned = await db
    .select({ workspaceId: schema.workspaces.id, name: schema.workspaces.name })
    .from(schema.workspaceMembers)
    .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.workspaceMembers.workspaceId))
    .where(and(eq(schema.workspaceMembers.userId, userId), eq(schema.workspaceMembers.role, "owner")))
    .orderBy(asc(schema.workspaces.createdAt), asc(schema.workspaces.id));
  if (owned.length === 0) return [];

  const counts = await db
    .select({ workspaceId: schema.workspaceMembers.workspaceId, n: count() })
    .from(schema.workspaceMembers)
    .where(inArray(schema.workspaceMembers.workspaceId, owned.map((w) => w.workspaceId)))
    .groupBy(schema.workspaceMembers.workspaceId);
  const byId = new Map(counts.map((c) => [c.workspaceId, Number(c.n)]));
  return owned.map((w) => ({ ...w, memberCount: byId.get(w.workspaceId) ?? 0 }));
}

/**
 * Permanently erase a person's account, in one transaction:
 *  1. refuse (409 OWNER_WITH_TEAM) if they own a workspace that has anyone else in it;
 *     workspaces they own alone are deleted with their data;
 *  2. delete their sign-in and other personal rows;
 *  3. remove their memberships, RBAC grants and every invite to their email; expire approvals only
 *     they could decide; scrub their early-access and deletion requests, cancelling any other open one;
 *  4. anonymise the users row (it stays, so records they made keep a "Deleted user" owner);
 *  5. audit `account.erased` (ids only) in every workspace they left, and log it.
 *
 * After commit, cached workspace access and public API keys of deleted workspaces are dropped
 * (best effort). Safe to run again: a second call finds nothing left and returns empty lists.
 */
export async function eraseUserAccount(db: Db, userId: string, ctx: ErasureContext): Promise<ErasureResult> {
  const { result, afterCommit } = await db.transaction((tx) => eraseUserAccountInTx(tx as unknown as Db, userId, ctx));
  await afterCommit();
  return result;
}

/**
 * All the database work of {@link eraseUserAccount} on the given transaction, nothing else. Returns the
 * cache clean-up as `afterCommit`; the caller must run it only once its transaction has committed.
 * `afterCommit` never throws (every step is guarded and logged).
 */
export async function eraseUserAccountInTx(
  db: Db,
  userId: string,
  ctx: ErasureContext
): Promise<{ result: ErasureResult; afterCommit: () => Promise<void> }> {
  const result = await (async () => {
    const tx = db;
    // Lock the person so two erasures (or an erasure and a sign-in) run one at a time.
    const [user] = await tx
      .select({ id: schema.users.id, email: schema.users.email })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for("update");
    if (!user) throw new HttpError("User not found.", 404);

    const memberships = await tx
      .select({ workspaceId: schema.workspaceMembers.workspaceId, role: schema.workspaceMembers.role })
      .from(schema.workspaceMembers)
      .where(eq(schema.workspaceMembers.userId, userId))
      .orderBy(asc(schema.workspaceMembers.joinedAt), asc(schema.workspaceMembers.workspaceId))
      // Locked so a role change (e.g. an ownership transfer to this user) can't commit between
      // this read and the membership delete below.
      .for("update");

    if (ctx.refuseIfOwner && memberships.some((m) => m.role === "owner")) {
      throw new HttpError("OWNER_REVIEW_REQUIRED", 409);
    }

    // 1. Owned workspaces. Locking the workspace rows stops anyone joining meanwhile
    // (a new membership row takes a key-share lock on its workspace).
    const deletedWorkspaceIds = memberships.filter((m) => m.role === "owner").map((m) => m.workspaceId);
    const leftWorkspaceIds = memberships.filter((m) => m.role !== "owner").map((m) => m.workspaceId);
    let deletedKeyPrefixes: string[] = [];
    if (deletedWorkspaceIds.length > 0) {
      await tx
        .select({ id: schema.workspaces.id })
        .from(schema.workspaces)
        .where(inArray(schema.workspaces.id, deletedWorkspaceIds))
        .for("update");
      const [withTeam] = await tx
        .select({ workspaceId: schema.workspaceMembers.workspaceId })
        .from(schema.workspaceMembers)
        .where(
          and(inArray(schema.workspaceMembers.workspaceId, deletedWorkspaceIds), ne(schema.workspaceMembers.userId, userId))
        )
        .limit(1);
      if (withTeam) throw new HttpError("OWNER_WITH_TEAM", 409);

      // Public API keys of these workspaces, so their cached copies can be dropped after commit.
      const keys = await tx
        .select({ prefix: schema.apiKeys.prefix })
        .from(schema.apiKeys)
        .where(inArray(schema.apiKeys.workspaceId, deletedWorkspaceIds));
      deletedKeyPrefixes = keys.map((k) => k.prefix);

      // These link to workspaces with NO ACTION / RESTRICT, so deleting the workspace cannot
      // cascade through them. Remove them first; their own children cascade from here.
      await tx.delete(schema.sequenceExperiments).where(inArray(schema.sequenceExperiments.workspaceId, deletedWorkspaceIds));
      await tx.delete(schema.prospectActivations).where(inArray(schema.prospectActivations.workspaceId, deletedWorkspaceIds));
      await tx.delete(schema.lists).where(inArray(schema.lists.workspaceId, deletedWorkspaceIds));
      await tx.delete(schema.workspaces).where(inArray(schema.workspaces.id, deletedWorkspaceIds));
    }

    // 2. Personal rows: sign-in, credentials, tokens, and things only this person used.
    await tx.delete(schema.authIdentities).where(eq(schema.authIdentities.userId, userId));
    await tx.delete(schema.authSessions).where(eq(schema.authSessions.userId, userId)); // refresh tokens cascade
    await tx.delete(schema.userCredentials).where(eq(schema.userCredentials.userId, userId));
    await tx.delete(schema.authVerificationTokens).where(eq(schema.authVerificationTokens.userId, userId));
    await tx.delete(schema.inviteSessions).where(eq(schema.inviteSessions.userId, userId));
    await tx.delete(schema.userAvatars).where(eq(schema.userAvatars.userId, userId));
    await tx.delete(schema.googleSheetsConnections).where(eq(schema.googleSheetsConnections.userId, userId));
    await tx.delete(schema.calendarConnections).where(eq(schema.calendarConnections.userId, userId));
    await tx.delete(schema.notifications).where(eq(schema.notifications.userId, userId));
    await tx.delete(schema.recentSearches).where(eq(schema.recentSearches.userId, userId));
    await tx.delete(schema.notificationPreferences).where(eq(schema.notificationPreferences.userId, userId));
    await tx
      .delete(schema.copsSavedViews)
      .where(and(eq(schema.copsSavedViews.ownerUserId, userId), eq(schema.copsSavedViews.shared, false)));
    await tx.delete(schema.workbookExports).where(eq(schema.workbookExports.createdBy, userId));
    await tx.delete(schema.workbookActionConfirmations).where(eq(schema.workbookActionConfirmations.userId, userId));

    // 3. Membership and what only exists because of it.
    await tx.delete(schema.workbookCreditLimits).where(eq(schema.workbookCreditLimits.userId, userId));
    await tx.delete(schema.copsMemberDataScopes).where(eq(schema.copsMemberDataScopes.userId, userId));
    await tx.delete(schema.copsTrackerDepartmentMembers).where(eq(schema.copsTrackerDepartmentMembers.userId, userId));
    await tx.delete(schema.workspaceMemberRoles).where(eq(schema.workspaceMemberRoles.userId, userId));
    await tx.delete(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, userId));
    // Every invite addressed to them, open or accepted: the row only holds their email.
    // Invites are stored normalised (trim + lower); compare the same way in case of older rows.
    await tx
      .delete(schema.workspaceInvites)
      .where(sql`lower(trim(${schema.workspaceInvites.email})) = lower(trim(${user.email}))`);
    // Approvals only this person could decide can never be decided now.
    await tx
      .update(schema.approvalRequests)
      .set({ status: "expired" })
      .where(and(eq(schema.approvalRequests.decidableByUserId, userId), eq(schema.approvalRequests.status, "pending")));

    const anonymisedEmail = `deleted+${userId}@deleted.skout.invalid`;
    // Early-access requests: keep the status and decision for COPS history, drop who they were.
    await tx
      .update(schema.accessRequests)
      .set({
        email: anonymisedEmail,
        fullName: null,
        company: null,
        roleTitle: null,
        useCase: null,
        decisionNote: null,
        updatedAt: new Date(),
      })
      .where(
        or(
          eq(schema.accessRequests.userId, userId),
          sql`lower(trim(${schema.accessRequests.email})) = lower(trim(${user.email}))`
        )
      );
    // Their deletion requests keep no email (the column is required) and no free-text reason.
    await tx
      .update(schema.accountDeletionRequests)
      .set({ requesterEmail: anonymisedEmail, reason: null })
      .where(eq(schema.accountDeletionRequests.userId, userId));
    // Any other request still open would linger in the COPS queue for an account that is gone.
    // The request being executed (ctx.requestId) is left for its caller to complete.
    const now = new Date();
    await tx
      .update(schema.accountDeletionRequests)
      .set({ status: "cancelled", cancelledAt: now, updatedAt: now })
      .where(
        and(
          eq(schema.accountDeletionRequests.userId, userId),
          inArray(schema.accountDeletionRequests.status, ["pending_review", "approved", "needs_review"]),
          ctx.requestId ? ne(schema.accountDeletionRequests.id, ctx.requestId) : undefined
        )
      );

    // 4. Anonymise. The row stays so owner_id / created_by links show a "Deleted user".
    await tx
      .update(schema.users)
      .set({
        email: anonymisedEmail,
        fullName: null,
        phone: null,
        clerkUserId: null,
        status: "deleted",
        isBlocked: true,
        isActive: false,
        updatedAt: new Date(),
      })
      .where(eq(schema.users.id, userId));

    // 5. Audit, ids only. A deleted workspace takes its own audit rows with it, so the entry
    // goes into each workspace the person left; the log line below covers the rest.
    const after = { userId, requestId: ctx.requestId, deletedWorkspaceIds, leftWorkspaceIds };
    for (const workspaceId of leftWorkspaceIds) {
      await writeCopsAudit(tx, {
        tenantId: workspaceId,
        actor: ctx.actorId ? { type: "user", id: ctx.actorId } : { type: "system", id: null },
        entityType: "user",
        entityId: userId,
        action: "account.erased",
        after,
        correlationId: ctx.requestId ?? `account-erasure:${userId}`,
        sourceChannel: ctx.actorId ? "api" : "worker",
      });
    }

    return { deletedWorkspaceIds, leftWorkspaceIds, deletedKeyPrefixes };
  })();

  const afterCommit = async () => {
    // Best effort after commit: the database is already right, so cache clean-up never throws.
    for (const workspaceId of result.deletedWorkspaceIds) {
      try {
        invalidateWorkspaceAccess(workspaceId);
        await notifyPublicKeyChange({ workspaceId });
      } catch (err) {
        log.warn("cache clean-up after account erasure failed", { userId, workspaceId, err: (err as Error).message });
      }
    }
    if (result.deletedKeyPrefixes.length > 0) {
      try {
        await notifyPublicKeyChange({ prefixes: result.deletedKeyPrefixes });
      } catch (err) {
        log.warn("public key clean-up after account erasure failed", { userId, err: (err as Error).message });
      }
    }
    log.info("account erased", {
      userId,
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      deletedWorkspaceIds: result.deletedWorkspaceIds,
      leftWorkspaceIds: result.leftWorkspaceIds,
    });
  };
  return {
    result: { deletedWorkspaceIds: result.deletedWorkspaceIds, leftWorkspaceIds: result.leftWorkspaceIds },
    afterCommit,
  };
}
