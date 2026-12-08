import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./users.js";

export type AccountDeletionStatus = "pending_review" | "approved" | "completed" | "rejected" | "cancelled" | "needs_review";
export type AccountDeletionKind = "self_serve" | "owner_review";
export type AccountDeletionTiming = "grace" | "immediate";

export interface AccountDeletionOwnedWorkspace {
  workspaceId: string;
  name: string;
  memberCount: number;
}

export type AccountDeletionPlanEntry =
  | { workspaceId: string; action: "transfer"; newOwnerUserId: string }
  | { workspaceId: string; action: "delete_workspace" };

/**
 * A request to delete a user's account. Owners go through COPS review; COPS picks the plan per owned
 * workspace and the timing (14-day grace or immediate). `requester_email` is a snapshot, scrubbed on completion.
 */
export const accountDeletionRequests = pgTable(
  "account_deletion_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    requesterEmail: text("requester_email").notNull(),
    kind: text("kind").$type<AccountDeletionKind>().notNull(),
    status: text("status").$type<AccountDeletionStatus>().notNull().default("pending_review"),
    reason: text("reason"),
    ownedWorkspaces: jsonb("owned_workspaces").$type<AccountDeletionOwnedWorkspace[]>().notNull().default([]),
    plan: jsonb("plan").$type<AccountDeletionPlanEntry[]>(),
    /** Set by COPS approval. */
    timing: text("timing").$type<AccountDeletionTiming>(),
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    executeAfter: timestamp("execute_after", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    statusExecuteAfterIdx: index("account_deletion_requests_status_execute_idx").on(t.status, t.executeAfter),
    openUidx: uniqueIndex("account_deletion_requests_open_uidx")
      .on(t.userId)
      .where(sql`${t.status} in ('pending_review', 'approved', 'needs_review')`),
  })
);
