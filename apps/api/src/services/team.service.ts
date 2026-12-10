import { grantOpsAccessFromInvite } from "./ops-access.service.js";
import { randomBytes } from "node:crypto";
import type { Db } from "@skout/db";
import { schema, scopedTo, scopedById } from "@skout/db";
import { normalizeEmail } from "@skout/shared";
import { createLogger } from "@skout/observability";
import { and, count, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { HttpError } from "../utils/http.js";
import { getCustomerSubscription } from "./cops-subscriptions.service.js";

const log = createLogger("team.service");

/** Running workbook columns and pushing to a CRM: the one permission that spends Data Credits (PRD WB-2). */
export const ENRICHMENT_RUN = "enrichment.run";
export const ENRICHMENT_RUNNER_ROLE_KEY = "enrichment_runner";

/** A Drizzle handle: the pool or a transaction on it. */
export type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

export type WorkspaceRole = "owner" | "admin" | "member";

const VALID_ROLES: WorkspaceRole[] = ["owner", "admin", "member"];
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WORKSPACE_MEMBER_LIMIT = 50;

function assertRole(role: string): asserts role is WorkspaceRole {
  if (!VALID_ROLES.includes(role as WorkspaceRole)) {
    throw new HttpError(`Invalid role "${role}". Must be owner, admin, or member.`, 400);
  }
}

function requireMinRole(requestingRole: string | undefined, ...allowed: WorkspaceRole[]) {
  if (!requestingRole || !allowed.includes(requestingRole as WorkspaceRole)) {
    throw new HttpError(`Requires role: ${allowed.join(" or ")}`, 403);
  }
}

/**
 * §11.1 — keep workspace_member_roles in sync with workspace_members.role so
 * RBAC_ENFORCEMENT_ENABLED can be flipped on after backfill without drift on
 * invite/role-change/remove. Best-effort: missing system role rows (pre-backfill)
 * log and skip rather than failing the team mutation.
 */
async function syncFineGrainedMemberRole(
  db: DbOrTx,
  workspaceId: string,
  userId: string,
  coarseRole: WorkspaceRole,
  grantedBy?: string
): Promise<void> {
  const [roleRow] = await db
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(and(eq(schema.roles.key, coarseRole), isNull(schema.roles.workspaceId)))
    .limit(1);
  if (!roleRow) {
    log.warn("RBAC sync skipped — system role not seeded; run pnpm --filter @skout/db backfill-rbac", {
      workspaceId,
      userId,
      coarseRole,
    });
    return;
  }

  // Replace only the base role grant. CustomerOps and custom roles granted through COPS-14's
  // member role API stay as they are.
  const baseRoles = await db
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(and(inArray(schema.roles.key, ["owner", "admin", "member"]), isNull(schema.roles.workspaceId)));
  if (baseRoles.length) {
    await db.delete(schema.workspaceMemberRoles).where(
      scopedTo(
        schema.workspaceMemberRoles,
        workspaceId,
        eq(schema.workspaceMemberRoles.userId, userId),
        inArray(schema.workspaceMemberRoles.roleId, baseRoles.map((r) => r.id))
      )
    );
  }

  await db.insert(schema.workspaceMemberRoles).values({
    workspaceId,
    userId,
    roleId: roleRow.id,
    grantedBy: grantedBy ?? null,
  });
}

/**
 * Make `toUserId` the workspace owner and demote `fromUserId` (the current owner) to admin, keeping
 * workspace_member_roles in sync. Atomic: runs in its own transaction on a Db, or as a savepoint when
 * the caller passes a transaction.
 */
export async function transferOwnership(
  db: DbOrTx,
  input: { workspaceId: string; fromUserId: string; toUserId: string; actorId: string }
): Promise<void> {
  const { workspaceId, fromUserId, toUserId, actorId } = input;
  if (toUserId === fromUserId) throw new HttpError("Choose someone other than the current owner.", 400);

  await db.transaction(async (tx) => {
    const members = await tx
      .select({ userId: schema.workspaceMembers.userId, role: schema.workspaceMembers.role })
      .from(schema.workspaceMembers)
      .where(
        scopedTo(schema.workspaceMembers, workspaceId, inArray(schema.workspaceMembers.userId, [fromUserId, toUserId]))
      )
      .for("update");
    const from = members.find((m) => m.userId === fromUserId);
    const to = members.find((m) => m.userId === toUserId);
    if (!to) throw new HttpError("Member not found.", 404);
    if (from?.role !== "owner") throw new HttpError("That user is not the workspace owner.", 409);
    // Plain read, no lock: erasure locks the user row before its memberships, so locking here could deadlock.
    const [target] = await tx
      .select({ status: schema.users.status, isBlocked: schema.users.isBlocked })
      .from(schema.users)
      .where(eq(schema.users.id, toUserId))
      .limit(1);
    if (target?.status !== "active" || target.isBlocked) {
      throw new HttpError("The new owner must have an active account.", 409);
    }

    await tx
      .update(schema.workspaceMembers)
      .set({ role: "owner" })
      .where(scopedTo(schema.workspaceMembers, workspaceId, eq(schema.workspaceMembers.userId, toUserId)));
    await tx
      .update(schema.workspaceMembers)
      .set({ role: "admin" })
      .where(scopedTo(schema.workspaceMembers, workspaceId, eq(schema.workspaceMembers.userId, fromUserId)));

    await syncFineGrainedMemberRole(tx, workspaceId, toUserId, "owner", actorId);
    await syncFineGrainedMemberRole(tx, workspaceId, fromUserId, "admin", actorId);
  });

  log.info("workspace ownership transferred", { workspaceId, fromUserId, toUserId, actorId });
}

export function createTeamService(db: Db) {
  return {
    async listMembers(workspaceId: string) {
      const rows = await db
        .select({
          userId: schema.workspaceMembers.userId,
          role: schema.workspaceMembers.role,
          joinedAt: schema.workspaceMembers.joinedAt,
          email: schema.users.email,
          fullName: schema.users.fullName,
          status: schema.users.status,
          // A session starts at sign-in and is touched on every token refresh.
          lastLoginAt: sql<Date | string | null>`(select max(s.created_at) from auth_sessions s where s.user_id = ${schema.users.id})`,
          lastActiveAt: sql<Date | string | null>`(select max(s.last_used_at) from auth_sessions s where s.user_id = ${schema.users.id})`,
          // Granted by their own role (Owner, Admin) or beside it, per member (PRD WB-2).
          runsEnrichment: sql<boolean>`EXISTS (
            SELECT 1 FROM workspace_member_roles mr
            JOIN role_permissions rp ON rp.role_id = mr.role_id
            WHERE mr.workspace_id = ${schema.workspaceMembers.workspaceId}
              AND mr.user_id = ${schema.workspaceMembers.userId}
              AND rp.permission_key = ${ENRICHMENT_RUN})`,
        })
        .from(schema.workspaceMembers)
        .innerJoin(schema.users, eq(schema.users.id, schema.workspaceMembers.userId))
        .where(scopedTo(schema.workspaceMembers, workspaceId));

      const iso = (v: Date | string | null) => (v ? new Date(v).toISOString() : null);
      return rows.map((r) => ({
        userId: r.userId,
        email: r.email,
        fullName: r.fullName,
        role: r.role as WorkspaceRole,
        joinedAt: r.joinedAt.toISOString(),
        status: r.status === "active" ? ("active" as const) : ("deactivated" as const),
        lastLoginAt: iso(r.lastLoginAt),
        lastActiveAt: iso(r.lastActiveAt),
        canRunEnrichment: Boolean(r.runsEnrichment),
        // An Owner or Admin always has it; only a member's can be switched.
        canChangeRunEnrichment: r.role === "member",
      }));
    },

    async listPendingInvites(workspaceId: string) {
      const now = new Date();
      const rows = await db
        .select()
        .from(schema.workspaceInvites)
        .where(
          scopedTo(schema.workspaceInvites, workspaceId, isNull(schema.workspaceInvites.acceptedAt), gt(schema.workspaceInvites.expiresAt, now))
        );

      return rows.map((r) => ({
        id: r.id,
        email: r.email,
        role: r.role as WorkspaceRole,
        expiresAt: r.expiresAt.toISOString(),
        createdAt: r.createdAt.toISOString(),
      }));
    },

    async inviteMember(
      workspaceId: string,
      invitedByUserId: string,
      email: string,
      _role: WorkspaceRole,
      requestingRole: string | undefined
    ) {
      requireMinRole(requestingRole, "owner", "admin");

      // An invite can make an admin or a member, never an owner. Only the owner may invite an admin,
      // the same rule as changing a role later.
      const role: WorkspaceRole = _role === "admin" ? "admin" : "member";
      if (role === "admin" && requestingRole !== "owner") {
        throw new HttpError("Only the workspace owner can invite an admin.", 403);
      }
      const normalizedEmail = normalizeEmail(email);

      // Enforce workspace member limit (members + pending invites)
      const [memberCount] = await db
        .select({ value: count() })
        .from(schema.workspaceMembers)
        .where(scopedTo(schema.workspaceMembers, workspaceId));

      const now = new Date();
      const [pendingCount] = await db
        .select({ value: count() })
        .from(schema.workspaceInvites)
        .where(
          scopedTo(schema.workspaceInvites, workspaceId, isNull(schema.workspaceInvites.acceptedAt), gt(schema.workspaceInvites.expiresAt, now))
        );

      const total = (memberCount?.value ?? 0) + (pendingCount?.value ?? 0);
      if (total >= WORKSPACE_MEMBER_LIMIT) {
        throw new HttpError(
          `Workspace has reached the ${WORKSPACE_MEMBER_LIMIT}-member limit.`,
          409
        );
      }

      // A paying customer's workspace holds only the seats they bought (Skout's own workspace has
      // no subscription, so only the limit above applies). A re-invite of a pending email is not a
      // new seat.
      const subscription = await getCustomerSubscription(db, workspaceId, now).catch(() => null);
      const seats = subscription?.seats ?? 0;
      if (seats > 0) {
        const [samePending] = await db
          .select({ value: count() })
          .from(schema.workspaceInvites)
          .where(
            scopedTo(schema.workspaceInvites, workspaceId, isNull(schema.workspaceInvites.acceptedAt), gt(schema.workspaceInvites.expiresAt, now), eq(schema.workspaceInvites.email, normalizedEmail))
          );
        const used = total - (samePending?.value ?? 0);
        if (used >= seats) {
          throw new HttpError(`All ${seats} seats are in use (${used} of ${seats}, counting pending invites). Ask Skout to add seats, or remove someone first.`, 409);
        }
      }

      // check not already a member
      const [existing] = await db
        .select({ userId: schema.workspaceMembers.userId })
        .from(schema.workspaceMembers)
        .innerJoin(schema.users, eq(schema.users.id, schema.workspaceMembers.userId))
        .where(
          scopedTo(schema.workspaceMembers, workspaceId, eq(schema.users.email, normalizedEmail))
        )
        .limit(1);

      if (existing) {
        throw new HttpError("This person is already a member of the workspace.", 409);
      }

      // upsert: if a pending invite exists for this email, replace it
      const [pendingForEmail] = await db
        .select({ id: schema.workspaceInvites.id })
        .from(schema.workspaceInvites)
        .where(
          scopedTo(schema.workspaceInvites, workspaceId, eq(schema.workspaceInvites.email, normalizedEmail), isNull(schema.workspaceInvites.acceptedAt))
        )
        .limit(1);

      const token = randomBytes(32).toString("hex");
      const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);

      if (pendingForEmail) {
        await db
          .update(schema.workspaceInvites)
          .set({ role, token, expiresAt, createdAt: now })
          .where(eq(schema.workspaceInvites.id, pendingForEmail.id));
      } else {
        await db.insert(schema.workspaceInvites).values({
          workspaceId,
          invitedByUserId,
          email: normalizedEmail,
          role,
          token,
          expiresAt,
        });
      }

      log.info("team invite created", {
        workspaceId,
        invitedByUserId,
        email: normalizedEmail,
        role,
        refreshed: Boolean(pendingForEmail),
      });

      return { token, email: normalizedEmail, role, expiresAt };
    },

    async getInviteByToken(token: string) {
      const [invite] = await db
        .select({
          id: schema.workspaceInvites.id,
          workspaceId: schema.workspaceInvites.workspaceId,
          email: schema.workspaceInvites.email,
          role: schema.workspaceInvites.role,
          expiresAt: schema.workspaceInvites.expiresAt,
          acceptedAt: schema.workspaceInvites.acceptedAt,
          workspaceName: schema.workspaces.name,
        })
        .from(schema.workspaceInvites)
        .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.workspaceInvites.workspaceId))
        .where(eq(schema.workspaceInvites.token, token))
        .limit(1);

      if (!invite) return null;

      return {
        id: invite.id,
        workspaceId: invite.workspaceId,
        workspaceName: invite.workspaceName,
        email: invite.email,
        role: invite.role as WorkspaceRole,
        expiresAt: invite.expiresAt.toISOString(),
        accepted: !!invite.acceptedAt,
        expired: new Date() > invite.expiresAt,
      };
    },

    async acceptInvite(token: string, userId: string, userEmail: string) {
      const [invite] = await db
        .select()
        .from(schema.workspaceInvites)
        .where(eq(schema.workspaceInvites.token, token))
        .limit(1);

      if (!invite) throw new HttpError("Invite not found.", 404);
      if (new Date() > invite.expiresAt) throw new HttpError("This invite has expired.", 410);

      if (normalizeEmail(invite.email) !== normalizeEmail(userEmail)) {
        throw new HttpError(
          `This invite was sent to ${invite.email}. Sign in with that email to accept.`,
          403
        );
      }

      // If already accepted (e.g. auto-accepted by SSO resolveOrProvisionUser),
      // check if this user is already a member — if so return idempotent 200
      const [alreadyMember] = await db
        .select({ userId: schema.workspaceMembers.userId })
        .from(schema.workspaceMembers)
        .where(
          scopedTo(schema.workspaceMembers, invite.workspaceId, eq(schema.workspaceMembers.userId, userId))
        )
        .limit(1);

      if (alreadyMember) {
        // Already a member — idempotent (invite may have been auto-accepted via SSO flow)
        if (!invite.acceptedAt) {
          await db
            .update(schema.workspaceInvites)
            .set({ acceptedAt: new Date() })
            .where(eq(schema.workspaceInvites.id, invite.id));
        }
        return { workspaceId: invite.workspaceId, role: invite.role as WorkspaceRole };
      }

      if (invite.acceptedAt) throw new HttpError("This invite has already been accepted.", 409);

      await db.insert(schema.workspaceMembers).values({
        workspaceId: invite.workspaceId,
        userId,
        role: invite.role,
      });

      try {
        await syncFineGrainedMemberRole(db, invite.workspaceId, userId, invite.role as WorkspaceRole);
      } catch (err) {
        log.warn("RBAC workspace_member_roles sync failed on invite accept", {
          err,
          workspaceId: invite.workspaceId,
          userId,
        });
      }
      // COPS-15: an ops-portal invite with Ops access grants it now (the inviter was checked then).
      await grantOpsAccessFromInvite(db, invite, userId);

      await db
        .update(schema.workspaceInvites)
        .set({ acceptedAt: new Date() })
        .where(eq(schema.workspaceInvites.id, invite.id));

      log.info("team invite accepted", {
        workspaceId: invite.workspaceId,
        userId,
        role: invite.role,
      });

      return { workspaceId: invite.workspaceId, role: invite.role as WorkspaceRole };
    },

    /**
     * Lets one member run workbook columns and push to a CRM, or takes it back (PRD WB-2). It is granted beside the
     * member's own role, so changing their role later leaves it alone. Owners and Admins already hold it through
     * their role and are refused here, so nobody is given a grant that does nothing and cannot be taken back.
     */
    async setMemberEnrichmentRun(
      workspaceId: string,
      targetUserId: string,
      allowed: boolean,
      requestingUserId: string,
      requestingRole: string | undefined
    ) {
      requireMinRole(requestingRole, "owner", "admin");
      if (targetUserId === requestingUserId) throw new HttpError("You cannot change your own access.", 400);

      const [target] = await db
        .select({ role: schema.workspaceMembers.role })
        .from(schema.workspaceMembers)
        .where(scopedTo(schema.workspaceMembers, workspaceId, eq(schema.workspaceMembers.userId, targetUserId)))
        .limit(1);
      if (!target) throw new HttpError("Member not found.", 404);
      if (target.role !== "member") {
        throw new HttpError("Owners and admins can already run enrichment. Change their role instead.", 400);
      }

      const [role] = await db
        .select({ id: schema.roles.id })
        .from(schema.roles)
        .where(and(eq(schema.roles.key, ENRICHMENT_RUNNER_ROLE_KEY), isNull(schema.roles.workspaceId)))
        .limit(1);
      if (!role) throw new HttpError("This workspace cannot change that yet. Try again shortly.", 503);

      if (allowed) {
        await db
          .insert(schema.workspaceMemberRoles)
          .values({ workspaceId, userId: targetUserId, roleId: role.id, grantedBy: requestingUserId })
          .onConflictDoNothing();
      } else {
        await db.delete(schema.workspaceMemberRoles).where(
          scopedTo(
            schema.workspaceMemberRoles,
            workspaceId,
            eq(schema.workspaceMemberRoles.userId, targetUserId),
            eq(schema.workspaceMemberRoles.roleId, role.id)
          )
        );
      }
      log.info("workbook run access changed", { workspaceId, targetUserId, allowed, by: requestingUserId });
      return { userId: targetUserId, canRunEnrichment: allowed };
    },

    async updateMemberRole(
      workspaceId: string,
      targetUserId: string,
      newRole: WorkspaceRole,
      requestingUserId: string,
      requestingRole: string | undefined
    ) {
      requireMinRole(requestingRole, "owner");

      if (targetUserId === requestingUserId) {
        throw new HttpError("You cannot change your own role.", 400);
      }

      assertRole(newRole);
      if (newRole === "owner") {
        throw new HttpError("Use Transfer ownership to make someone the owner.", 400);
      }

      const [target] = await db
        .select({ role: schema.workspaceMembers.role })
        .from(schema.workspaceMembers)
        .where(
          scopedTo(schema.workspaceMembers, workspaceId, eq(schema.workspaceMembers.userId, targetUserId))
        )
        .limit(1);

      if (!target) throw new HttpError("Member not found.", 404);
      if (target.role === "owner") throw new HttpError("Cannot change the role of an owner.", 403);

      await db
        .update(schema.workspaceMembers)
        .set({ role: newRole })
        .where(
          scopedTo(schema.workspaceMembers, workspaceId, eq(schema.workspaceMembers.userId, targetUserId))
        );

      try {
        await syncFineGrainedMemberRole(db, workspaceId, targetUserId, newRole, requestingUserId);
      } catch (err) {
        log.warn("RBAC workspace_member_roles sync failed on role update", {
          err,
          workspaceId,
          targetUserId,
          newRole,
        });
      }

      log.info("team member role updated", {
        workspaceId,
        targetUserId,
        newRole,
        requestingUserId,
      });

      return { userId: targetUserId, role: newRole };
    },

    async removeMember(
      workspaceId: string,
      targetUserId: string,
      requestingUserId: string,
      requestingRole: string | undefined
    ) {
      requireMinRole(requestingRole, "owner", "admin");

      if (targetUserId === requestingUserId) {
        throw new HttpError("You cannot remove yourself.", 400);
      }

      const [target] = await db
        .select({ role: schema.workspaceMembers.role })
        .from(schema.workspaceMembers)
        .where(
          scopedTo(schema.workspaceMembers, workspaceId, eq(schema.workspaceMembers.userId, targetUserId))
        )
        .limit(1);

      if (!target) throw new HttpError("Member not found.", 404);
      if (target.role === "owner") throw new HttpError("Cannot remove the owner.", 403);

      await db
        .delete(schema.workspaceMembers)
        .where(
          scopedTo(schema.workspaceMembers, workspaceId, eq(schema.workspaceMembers.userId, targetUserId), ne(schema.workspaceMembers.role, "owner"))
        );

      try {
        await db
          .delete(schema.workspaceMemberRoles)
          .where(
            scopedTo(schema.workspaceMemberRoles, workspaceId, eq(schema.workspaceMemberRoles.userId, targetUserId))
          );
      } catch (err) {
        log.warn("RBAC workspace_member_roles cleanup failed on member remove", {
          err,
          workspaceId,
          targetUserId,
        });
      }

      log.info("team member removed", { workspaceId, targetUserId, requestingUserId });
    },

    /**
     * Turn a member's sign-in off (or back on). Sign-in, token refresh and every request already
     * refuse a user whose status is not active; deactivating also ends their open sessions.
     * The status lives on the user, so a user who also belongs to another workspace is not
     * deactivated from here (that would lock them out there too); remove them instead.
     */
    async setMemberStatus(
      workspaceId: string,
      targetUserId: string,
      requestingUserId: string,
      requestingRole: string | undefined,
      status: "active" | "deactivated"
    ) {
      requireMinRole(requestingRole, "owner", "admin");
      if (targetUserId === requestingUserId) throw new HttpError("You cannot deactivate yourself.", 400);
      const [target] = await db
        .select({ role: schema.workspaceMembers.role, status: schema.users.status })
        .from(schema.workspaceMembers)
        .innerJoin(schema.users, eq(schema.users.id, schema.workspaceMembers.userId))
        .where(scopedTo(schema.workspaceMembers, workspaceId, eq(schema.workspaceMembers.userId, targetUserId)))
        .limit(1);
      if (!target) throw new HttpError("Member not found.", 404);
      if (target.role === "owner") throw new HttpError("The owner cannot be deactivated.", 403);
      const [elsewhere] = await db
        .select({ n: count() })
        .from(schema.workspaceMembers)
        .where(and(eq(schema.workspaceMembers.userId, targetUserId), ne(schema.workspaceMembers.workspaceId, workspaceId)));
      if (Number(elsewhere?.n ?? 0) > 0) {
        throw new HttpError("This person is also a member of another workspace. Remove them from this workspace instead.", 409);
      }
      const before = target.status === "active" ? "active" : "deactivated";
      if (before === status) return { userId: targetUserId, status, changed: false };
      await db.transaction(async (tx) => {
        await tx.update(schema.users).set({ status, updatedAt: new Date() }).where(eq(schema.users.id, targetUserId));
        if (status === "deactivated") {
          await tx
            .update(schema.authSessions)
            .set({ revokedAt: new Date(), revokedReason: "deactivated" })
            .where(and(eq(schema.authSessions.userId, targetUserId), isNull(schema.authSessions.revokedAt)));
        }
      });
      log.info("team member status changed", { workspaceId, targetUserId, requestingUserId, from: before, to: status });
      return { userId: targetUserId, status, changed: true, before };
    },

    async revokeInvite(
      workspaceId: string,
      inviteId: string,
      requestingRole: string | undefined
    ) {
      requireMinRole(requestingRole, "owner", "admin");

      const [invite] = await db
        .select({ id: schema.workspaceInvites.id })
        .from(schema.workspaceInvites)
        .where(
          scopedById(schema.workspaceInvites, workspaceId, inviteId)
        )
        .limit(1);

      if (!invite) throw new HttpError("Invite not found.", 404);

      await db
        .delete(schema.workspaceInvites)
        .where(eq(schema.workspaceInvites.id, inviteId));

      log.info("team invite revoked", { workspaceId, inviteId });
    },
  };
}