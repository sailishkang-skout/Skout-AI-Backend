import type { Db } from "@skout/db";
import { schema } from "@skout/db";
import { and, asc, desc, eq, inArray, lte } from "drizzle-orm";
import { createLogger } from "@skout/observability";
import { HttpError } from "../utils/http.js";
import { eraseUserAccount, eraseUserAccountInTx, ownedWorkspaces, type OwnedWorkspace } from "./account-erasure.service.js";
import { buildAccountDeletedEmail, type MailOptions } from "./mail.service.js";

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
  | { outcome: "pending_review"; id: string; created: boolean; email: string };

const OPEN = ["pending_review", "approved"] as const;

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
  if (existing) return { outcome: "pending_review", id: existing.id, created: false, email };
  const owned = await ownedWorkspaces(db, userId);
  try {
    const [row] = await db
      .insert(schema.accountDeletionRequests)
      .values({ userId, requesterEmail: email, kind: "owner_review", status: "pending_review", reason, ownedWorkspaces: owned })
      .returning({ id: schema.accountDeletionRequests.id });
    return { outcome: "pending_review", id: row!.id, created: true, email };
  } catch (err) {
    if ((err as { code?: string }).code !== "23505") throw err;
    const raced = await findOpen(db, userId);
    if (!raced) throw err;
    return { outcome: "pending_review", id: raced.id, created: false, email };
  }
}

/**
 * Non-owners are erased now. Owners get an `owner_review` request for COPS (one open request per
 * person, enforced by the partial unique index; a racing duplicate gets the existing one back).
 * Returns the real email so the caller can send the confirmation after erasure scrubs it.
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

/** Cancel the open request (pending review or in its grace period). Returns false when there is none. */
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
