import type { Db } from "@skout/db";
import { schema } from "@skout/db";
type AccountDeletionPlanEntry = schema.AccountDeletionPlanEntry;
type AccountDeletionTiming = schema.AccountDeletionTiming;
import { and, asc, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { createLogger } from "@skout/observability";
import { HttpError } from "../utils/http.js";
import { eraseUserAccount, eraseUserAccountInTx, ownedWorkspaces, type OwnedWorkspace } from "./account-erasure.service.js";
import { buildAccountDeletedEmail, type MailOptions } from "./mail.service.js";
import { transferOwnership } from "./team.service.js";
import { writeCopsAudit } from "./cops-platform.service.js";

const log = createLogger("account-deletion.service");

export interface OpenDeletionRequest {
  id: string;
  status: string;
  executeAfter: string | null;
}

export interface DeletionStatus {
  mode: "immediate" | "owner_review";
  ownedWorkspaces: OwnedWorkspace[];
  openRequest: OpenDeletionRequest | null;
}

export type RequestDeletionResult =
  | { outcome: "completed"; email: string }
  | { outcome: "pending_review"; id: string; created: boolean; email: string; status: OpenStatus };

/** A request still in progress: awaiting COPS, in its grace period, or back with COPS after a failed run. */
const OPEN = ["pending_review", "approved", "needs_review"] as const;
type OpenStatus = (typeof OPEN)[number];

function toOpen(row: { id: string; status: string; executeAfter: Date | null }): OpenDeletionRequest {
  return { id: row.id, status: row.status, executeAfter: row.executeAfter?.toISOString() ?? null };
}

async function findOpen(db: Db, userId: string) {
  const [row] = await db
    .select({ id: schema.accountDeletionRequests.id, status: schema.accountDeletionRequests.status, executeAfter: schema.accountDeletionRequests.executeAfter })
    .from(schema.accountDeletionRequests)
    .where(and(eq(schema.accountDeletionRequests.userId, userId), inArray(schema.accountDeletionRequests.status, [...OPEN])))
    .orderBy(desc(schema.accountDeletionRequests.createdAt))
    .limit(1);
  return row ?? null;
}

export async function getDeletionStatus(db: Db, userId: string): Promise<DeletionStatus> {
  const owned = await ownedWorkspaces(db, userId);
  const open = await findOpen(db, userId);
  return { mode: owned.length > 0 ? "owner_review" : "immediate", ownedWorkspaces: owned, openRequest: open ? toOpen(open) : null };
}

/** Test seam: replace the ownership pre-check and the erase. */
export interface RequestDeletionDeps {
  ownedWorkspaces?: typeof ownedWorkspaces;
  erase?: typeof eraseUserAccount;
}

async function createOwnerReview(db: Db, userId: string, email: string, reason: string | null): Promise<RequestDeletionResult> {
  const existing = await findOpen(db, userId);
  if (existing) return { outcome: "pending_review", id: existing.id, created: false, email, status: existing.status as OpenStatus };
  const owned = await ownedWorkspaces(db, userId);
  try {
    const [row] = await db
      .insert(schema.accountDeletionRequests)
      .values({ userId, requesterEmail: email, kind: "owner_review", status: "pending_review", reason, ownedWorkspaces: owned })
      .returning({ id: schema.accountDeletionRequests.id });
    return { outcome: "pending_review", id: row!.id, created: true, email, status: "pending_review" };
  } catch (err) {
    if ((err as { code?: string }).code !== "23505") throw err;
    const raced = await findOpen(db, userId);
    if (!raced) throw err;
    return { outcome: "pending_review", id: raced.id, created: false, email, status: raced.status as OpenStatus };
  }
}

/**
 * Non-owners are erased now. Owners get an `owner_review` request for COPS (one open request per
 * person, enforced by the partial unique index; a racing duplicate gets the existing one back).
 * Returns the real email so the caller can send the confirmation after erasure scrubs it.
 * Anyone with an open request gets it back, owner or not: an owner whose grace-period approval already
 * handed their workspaces over is no longer an owner, but must not skip that grace period.
 *
 * The immediate path records its `completed` row first, then erases with `refuseIfOwner`, so a user
 * who becomes an owner after the check is routed to review. If erasure fails the row is removed again.
 */
export async function requestDeletion(
  db: Db,
  userId: string,
  opts: { reason?: string },
  deps: RequestDeletionDeps = {}
): Promise<RequestDeletionResult> {
  const [user] = await db.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (!user) throw new HttpError("User not found.", 404);
  const email = user.email;
  const reason = opts.reason?.trim() || null;
  const existing = await findOpen(db, userId);
  if (existing) return { outcome: "pending_review", id: existing.id, created: false, email, status: existing.status as OpenStatus };
  const owned = await (deps.ownedWorkspaces ?? ownedWorkspaces)(db, userId);

  if (owned.length > 0) return createOwnerReview(db, userId, email, reason);

  const [row] = await db
    .insert(schema.accountDeletionRequests)
    .values({ userId, requesterEmail: email, kind: "self_serve", status: "completed", reason, completedAt: new Date() })
    .returning({ id: schema.accountDeletionRequests.id });
  try {
    await (deps.erase ?? eraseUserAccount)(db, userId, { actorId: userId, requestId: row?.id ?? null, refuseIfOwner: true });
  } catch (err) {
    if (row) await db.delete(schema.accountDeletionRequests).where(eq(schema.accountDeletionRequests.id, row.id));
    if (err instanceof HttpError && err.message === "OWNER_REVIEW_REQUIRED") return createOwnerReview(db, userId, email, reason);
    throw err;
  }
  return { outcome: "completed", email };
}

/** Cancel the open request (pending review, back with COPS, or in its grace period). Returns false when there is none. */
export async function cancelDeletion(db: Db, userId: string): Promise<boolean> {
  const now = new Date();
  const rows = await db
    .update(schema.accountDeletionRequests)
    .set({ status: "cancelled", cancelledAt: now, updatedAt: now })
    .where(and(eq(schema.accountDeletionRequests.userId, userId), inArray(schema.accountDeletionRequests.status, [...OPEN])))
    .returning({ id: schema.accountDeletionRequests.id });
  return rows.length > 0;
}

type AccountDeletionStatus = typeof schema.accountDeletionRequests.$inferSelect["status"];

export interface ExecuteDeps {
  /** Sends a mail best-effort. Failures are logged here and never thrown. */
  notify?: (mail: MailOptions) => Promise<void>;
  /** Test seam: replace the in-transaction erase. */
  erase?: typeof eraseUserAccountInTx;
}

/**
 * Carry out ONE approved request now. Used by the daily worker and by COPS "delete now" / "execute now".
 *
 * - Only acts on `approved`. For any other status it returns that status unchanged and does nothing
 *   (so a second concurrent caller, or a stale click, just sees "completed"/"cancelled"/...).
 * - The request row is locked FOR UPDATE and the whole run (re-check, erase, completion) happens in
 *   that one transaction, so the worker and a COPS click cannot both run it. Erasure runs on the same
 *   transaction (a savepoint) because it updates this very row; a second connection would deadlock on the lock.
 * - Goes to `needs_review`, erasing nothing, if the user now owns a workspace with other members, or a solo
 *   workspace the plan does not delete (no workspace is deleted without COPS approving it), or if erasure throws.
 * - The real email is read before erasure; the confirmation mail is best-effort, sent after commit.
 */
export async function executeApprovedRequest(
  db: Db,
  requestId: string,
  ctx: { actorId: string | null },
  deps: ExecuteDeps = {}
): Promise<AccountDeletionStatus> {
  const erase = deps.erase ?? eraseUserAccountInTx;
  const outcome = await db.transaction(async (tx) => {
    const [req] = await tx
      .select({ id: schema.accountDeletionRequests.id, userId: schema.accountDeletionRequests.userId, status: schema.accountDeletionRequests.status, plan: schema.accountDeletionRequests.plan })
      .from(schema.accountDeletionRequests)
      .where(eq(schema.accountDeletionRequests.id, requestId))
      .for("update");
    if (!req) throw new HttpError("Deletion request not found.", 404);
    if (req.status !== "approved") return { status: req.status, email: null as string | null, afterCommit: null as (() => Promise<void>) | null };

    const markNeedsReview = async () => {
      const now = new Date();
      await tx
        .update(schema.accountDeletionRequests)
        .set({ status: "needs_review", updatedAt: now })
        .where(eq(schema.accountDeletionRequests.id, requestId));
      return { status: "needs_review" as const, email: null as string | null, afterCommit: null as (() => Promise<void>) | null };
    };

    if (!req.userId) return markNeedsReview();
    const [user] = await tx.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, req.userId)).limit(1);
    if (!user) return markNeedsReview();

    const covered = new Set((req.plan ?? []).filter((p) => p.action === "delete_workspace").map((p) => p.workspaceId));
    const owned = await ownedWorkspaces(tx as unknown as Db, req.userId);
    if (owned.some((w) => w.memberCount > 1 || !covered.has(w.workspaceId))) return markNeedsReview();

    let afterCommit: () => Promise<void>;
    try {
      // A savepoint, so a failed erase rolls back its partial work and the outer tx stays usable.
      ({ afterCommit } = await tx.transaction((sp) => erase(sp as unknown as Db, req.userId!, { actorId: ctx.actorId, requestId })));
    } catch (err) {
      log.warn("account deletion execution failed; moved to needs_review", { requestId, err: (err as Error).message });
      return markNeedsReview();
    }
    const now = new Date();
    await tx
      .update(schema.accountDeletionRequests)
      .set({ status: "completed", completedAt: now, updatedAt: now })
      .where(eq(schema.accountDeletionRequests.id, requestId));
    return { status: "completed" as const, email: user.email, afterCommit: afterCommit as (() => Promise<void>) | null };
  });

  // Only after the outer commit: cache clean-up (never throws) and the mail (best effort).
  if (outcome.afterCommit) {
    try {
      await outcome.afterCommit();
    } catch (err) {
      log.warn("account erasure clean-up failed", { requestId, err: (err as Error).message });
    }
  }
  if (outcome.status === "completed" && outcome.email && deps.notify) {
    try {
      await deps.notify(buildAccountDeletedEmail({ to: outcome.email }));
    } catch (err) {
      log.warn("account deleted email failed", { requestId, err: (err as Error).message });
    }
  }
  return outcome.status;
}

/** Process approved requests whose grace period has passed, one at a time. One failure never stops the rest. */
export async function executeDueDeletions(
  db: Db,
  now: Date = new Date(),
  deps: ExecuteDeps = {}
): Promise<{ completed: number; needsReview: number }> {
  const due = await db
    .select({ id: schema.accountDeletionRequests.id })
    .from(schema.accountDeletionRequests)
    .where(and(eq(schema.accountDeletionRequests.status, "approved"), lte(schema.accountDeletionRequests.executeAfter, now)))
    .orderBy(asc(schema.accountDeletionRequests.executeAfter));
  const result = { completed: 0, needsReview: 0 };
  for (const { id } of due) {
    try {
      const status = await executeApprovedRequest(db, id, { actorId: null }, deps);
      if (status === "completed") result.completed += 1;
      else if (status === "needs_review") result.needsReview += 1;
    } catch (err) {
      log.error("account deletion request failed", err, { requestId: id });
    }
  }
  return result;
}

// ---- COPS review ---------------------------------------------------------------------------

export const OPEN_REVIEW_STATUSES: AccountDeletionStatus[] = ["pending_review", "needs_review", "approved"];

export interface ReviewMember {
  userId: string;
  fullName: string | null;
  email: string;
  role: string;
  joinedAt: string;
  /** users.status is active and not blocked: a valid new-owner candidate. */
  active: boolean;
}
export interface ReviewWorkspace {
  workspaceId: string;
  name: string;
  members: ReviewMember[];
  suggestedNewOwnerUserId: string | null;
}
export interface ReviewRequest {
  id: string;
  status: AccountDeletionStatus;
  requesterEmail: string;
  reason: string | null;
  createdAt: string;
  executeAfter: string | null;
  ownedWorkspaces: ReviewWorkspace[];
}

const isActive = (m: { userStatus: string; isBlocked: boolean }) => m.userStatus === "active" && !m.isBlocked;

/** Earliest-joined active admin, else earliest-joined active member, else null. Members arrive sorted by joinedAt. */
function suggestOwner(members: Array<ReviewMember & { active: boolean }>): string | null {
  const live = members.filter((m) => m.active);
  return (live.find((m) => m.role === "admin") ?? live.find((m) => m.role === "member"))?.userId ?? null;
}

/** Requests for COPS, newest first, each with the user's CURRENT owned workspaces and their members. */
export async function listDeletionRequests(db: Db, statuses: AccountDeletionStatus[] = OPEN_REVIEW_STATUSES): Promise<ReviewRequest[]> {
  const rows = await db
    .select()
    .from(schema.accountDeletionRequests)
    .where(inArray(schema.accountDeletionRequests.status, statuses))
    .orderBy(desc(schema.accountDeletionRequests.createdAt))
    .limit(200);
  const out: ReviewRequest[] = [];
  for (const r of rows) {
    const owned = r.userId ? await ownedWorkspaces(db, r.userId) : [];
    const workspaces: ReviewWorkspace[] = [];
    for (const w of owned) {
      const members = await db
        .select({
          userId: schema.users.id,
          fullName: schema.users.fullName,
          email: schema.users.email,
          role: schema.workspaceMembers.role,
          joinedAt: schema.workspaceMembers.joinedAt,
          userStatus: schema.users.status,
          isBlocked: schema.users.isBlocked,
        })
        .from(schema.workspaceMembers)
        .innerJoin(schema.users, eq(schema.users.id, schema.workspaceMembers.userId))
        .where(eq(schema.workspaceMembers.workspaceId, w.workspaceId))
        .orderBy(asc(schema.workspaceMembers.joinedAt), asc(schema.users.id));
      const mapped = members
        .filter((m) => m.userId !== r.userId)
        .map((m) => ({ userId: m.userId, fullName: m.fullName, email: m.email, role: m.role, joinedAt: m.joinedAt.toISOString(), active: isActive(m) }));
      workspaces.push({
        workspaceId: w.workspaceId,
        name: w.name,
        members: mapped,
        suggestedNewOwnerUserId: suggestOwner(mapped),
      });
    }
    out.push({
      id: r.id,
      status: r.status,
      requesterEmail: r.requesterEmail,
      reason: r.reason,
      createdAt: r.createdAt.toISOString(),
      executeAfter: r.executeAfter?.toISOString() ?? null,
      ownedWorkspaces: workspaces,
    });
  }
  return out;
}

export interface ApproveResult {
  userId: string | null;
  requesterEmail: string;
  executeAfter: Date;
  timing: AccountDeletionTiming;
}

/**
 * COPS approval. One transaction, request row locked FOR UPDATE: validate the plan against the user's
 * CURRENT owned workspaces (exactly one entry each, valid targets), run every transfer (each audited as
 * `team.ownership_transferred` in the customer workspace, ids only, the operator as actor), then mark
 * approved. Any failure rolls everything back, including transfers already made.
 */
export async function approveDeletion(
  db: Db,
  requestId: string,
  input: { actorId: string; plan: AccountDeletionPlanEntry[]; note?: string; timing: AccountDeletionTiming; correlationId?: string }
): Promise<ApproveResult> {
  return db.transaction(async (tx) => {
    const [req] = await tx
      .select({ userId: schema.accountDeletionRequests.userId, status: schema.accountDeletionRequests.status, requesterEmail: schema.accountDeletionRequests.requesterEmail })
      .from(schema.accountDeletionRequests)
      .where(eq(schema.accountDeletionRequests.id, requestId))
      .for("update");
    if (!req) throw new HttpError("Deletion request not found.", 404);
    if (req.status !== "pending_review" && req.status !== "needs_review") {
      throw new HttpError(`This request is ${req.status} and cannot be approved.`, 409);
    }
    if (!req.userId) throw new HttpError("The requester no longer exists.", 409);
    const userId = req.userId;

    const owned = await ownedWorkspaces(tx as unknown as Db, userId);
    const ownedIds = new Set(owned.map((w) => w.workspaceId));
    const planned = new Set(input.plan.map((p) => p.workspaceId));
    if (planned.size !== input.plan.length) throw new HttpError("The plan has more than one entry for a workspace.", 400);
    if (planned.size !== ownedIds.size || [...planned].some((id) => !ownedIds.has(id))) {
      throw new HttpError("The plan must cover exactly the workspaces this person currently owns.", 409);
    }

    for (const entry of input.plan) {
      const ws = owned.find((w) => w.workspaceId === entry.workspaceId)!;
      if (entry.action === "delete_workspace") {
        if (ws.memberCount !== 1) throw new HttpError(`${ws.name} has other members, so it cannot be deleted. Transfer it instead.`, 409);
        continue;
      }
      if (entry.newOwnerUserId === userId) throw new HttpError("The new owner must be someone else.", 409);
      const [target] = await tx
        .select({ status: schema.users.status, isBlocked: schema.users.isBlocked })
        .from(schema.workspaceMembers)
        .innerJoin(schema.users, eq(schema.users.id, schema.workspaceMembers.userId))
        .where(and(eq(schema.workspaceMembers.workspaceId, entry.workspaceId), eq(schema.workspaceMembers.userId, entry.newOwnerUserId)))
        .limit(1);
      if (!target) throw new HttpError(`The chosen new owner is no longer a member of ${ws.name}.`, 409);
      if (target.status !== "active" || target.isBlocked) throw new HttpError(`The chosen new owner of ${ws.name} does not have an active account.`, 409);
    }
    for (const entry of input.plan) {
      if (entry.action === "transfer") {
        await transferOwnership(tx as unknown as Db, { workspaceId: entry.workspaceId, fromUserId: userId, toUserId: entry.newOwnerUserId, actorId: input.actorId });
        await writeCopsAudit(tx, {
          tenantId: entry.workspaceId,
          actor: { type: "user", id: input.actorId },
          entityType: "workspace",
          entityId: entry.workspaceId,
          action: "team.ownership_transferred",
          after: { fromUserId: userId, toUserId: entry.newOwnerUserId, requestId },
          correlationId: input.correlationId ?? requestId,
          sourceChannel: "api",
        });
      }
    }

    const executeAfter = input.timing === "grace" ? sql`now() + interval '14 days'` : sql`now()`;
    const [updated] = await tx
      .update(schema.accountDeletionRequests)
      .set({
        status: "approved",
        plan: input.plan,
        timing: input.timing,
        decidedBy: input.actorId,
        decidedAt: sql`now()`,
        decisionNote: input.note?.trim() || null,
        executeAfter,
        updatedAt: sql`now()`,
      })
      .where(eq(schema.accountDeletionRequests.id, requestId))
      .returning({ executeAfter: schema.accountDeletionRequests.executeAfter });
    return { userId, requesterEmail: req.requesterEmail, executeAfter: updated!.executeAfter!, timing: input.timing };
  });
}

/**
 * COPS rejection (also a stop during a grace period). Allowed from pending_review, needs_review or approved.
 * Rejecting an approved request does NOT undo ownership transfers that approval already made: those are
 * real workspace changes and stay as they are.
 */
export async function rejectDeletion(db: Db, requestId: string, input: { actorId: string; note: string }): Promise<{ userId: string | null; requesterEmail: string }> {
  return db.transaction(async (tx) => {
    const [req] = await tx
      .select({ userId: schema.accountDeletionRequests.userId, status: schema.accountDeletionRequests.status, requesterEmail: schema.accountDeletionRequests.requesterEmail })
      .from(schema.accountDeletionRequests)
      .where(eq(schema.accountDeletionRequests.id, requestId))
      .for("update");
    if (!req) throw new HttpError("Deletion request not found.", 404);
    if (!OPEN_REVIEW_STATUSES.includes(req.status)) throw new HttpError(`This request is ${req.status} and cannot be rejected.`, 409);
    await tx
      .update(schema.accountDeletionRequests)
      .set({ status: "rejected", decidedBy: input.actorId, decidedAt: sql`now()`, decisionNote: input.note, updatedAt: sql`now()` })
      .where(eq(schema.accountDeletionRequests.id, requestId));
    return { userId: req.userId, requesterEmail: req.requesterEmail };
  });
}

/** COPS "execute now": only an `approved` request (e.g. mid-grace). Returns the final status. */
export async function executeNow(db: Db, requestId: string, ctx: { actorId: string }, deps: ExecuteDeps = {}): Promise<{ status: AccountDeletionStatus; userId: string | null }> {
  const [req] = await db
    .select({ status: schema.accountDeletionRequests.status, userId: schema.accountDeletionRequests.userId })
    .from(schema.accountDeletionRequests)
    .where(eq(schema.accountDeletionRequests.id, requestId))
    .limit(1);
  if (!req) throw new HttpError("Deletion request not found.", 404);
  if (req.status !== "approved") throw new HttpError(`This request is ${req.status}; only an approved request can be executed now.`, 409);
  const status = await executeApprovedRequest(db, requestId, ctx, deps);
  // The locked re-check found it no longer approved (rejected, cancelled or completed in the meantime).
  if (status !== "completed" && status !== "needs_review") throw new HttpError(`This request is ${status}; nothing was executed.`, 409);
  return { status, userId: req.userId };
}
