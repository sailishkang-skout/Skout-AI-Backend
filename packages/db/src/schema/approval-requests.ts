import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./users.js";
import { workspaces } from "./workspaces.js";

/**
 * Phase C / R11 (AI-native review §9.2) — one record per action waiting for a person.
 *
 * The approval is bound to `payload_hash`: approving re-hashes the stored payload, re-checks the
 * policy and the approver's permission, and only then runs the action through the executor.
 * Copilot previews and held activation-rule firings live here; older queues (AI drafts, paused
 * automation runs, proposed Dexter plans) are shown alongside as typed views.
 */
export const approvalRequests = pgTable(
  "approval_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** send | enroll | crm_change | enrichment_spend | plan | workflow_step | content */
    kind: text("kind").notNull(),
    /** Executor action key, e.g. "copilot.enroll_list", "activation_rule.run". */
    actionKey: text("action_key").notNull(),
    /** Policy Gateway key that governs it, e.g. "dexter.enroll_list". */
    policyKey: text("policy_key").notNull(),
    /** user | agent | system */
    requestedByType: text("requested_by_type").notNull(),
    requestedById: text("requested_by_id"),
    /** When set, only this user may decide (Copilot: the person who asked). */
    decidableByUserId: uuid("decidable_by_user_id").references(() => users.id, { onDelete: "cascade" }),
    correlationId: text("correlation_id"),
    payload: jsonb("payload").notNull(),
    payloadHash: text("payload_hash").notNull(),
    /** What the person sees: scope, records affected, side effects, cost. */
    preview: jsonb("preview").notNull().default({}),
    rationale: text("rationale"),
    policyDecisionId: uuid("policy_decision_id"),
    /** Fine-grained permission the approver needs (route-permissions vocabulary). */
    requiredPermission: text("required_permission"),
    /** pending | approved | rejected | expired | executed | failed */
    status: text("status").notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionReason: text("decision_reason"),
    result: jsonb("result"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("approval_requests_workspace_status_idx").on(table.workspaceId, table.status, table.createdAt),
    index("approval_requests_expires_idx").on(table.status, table.expiresAt),
  ]
);
