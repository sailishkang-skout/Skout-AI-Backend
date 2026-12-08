import type { Db } from "@skout/db";
import { schema } from "@skout/db";
import { and, desc, eq, inArray } from "drizzle-orm";
import { HttpError } from "../utils/http.js";
import { eraseUserAccount, ownedWorkspaces, type OwnedWorkspace } from "./account-erasure.service.js";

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
