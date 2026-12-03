import { sql } from "drizzle-orm";
import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./users.js";
import { workspaces } from "./workspaces.js";
import { companies } from "./crm.js";

/**
 * Phase D / N2 (AI-native review §14) — the attention queue: things that deserve a person's
 * attention now, raised by event consumers and sweeps, ranked by score. One open item per
 * (workspace, dedupe_key), so a burst of events about the same thing raises it once.
 */
export const attentionItems = pgTable(
  "attention_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Who should look at it; null = anyone in the workspace. */
    assigneeUserId: uuid("assignee_user_id").references(() => users.id, { onDelete: "set null" }),
    /** contact | deal | company | prospect */
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    title: text("title").notNull(),
    /** reply_needs_response | meeting_requested | buying_signal | risk_signal | email_bounced | possible_duplicate | ... */
    reasonCode: text("reason_code").notNull(),
    /** Why, in facts: source rows, tag, confidence, signal type. Never raw email text. */
    detail: jsonb("detail").notNull().default({}),
    /** 0-100; higher first. */
    score: integer("score").notNull(),
    sourceEventId: text("source_event_id"),
    dedupeKey: text("dedupe_key").notNull(),
    /** open | done | dismissed | snoozed */
    status: text("status").notNull().default("open"),
    snoozedUntil: timestamp("snoozed_until", { withTimezone: true }),
    resolvedBy: uuid("resolved_by").references(() => users.id, { onDelete: "set null" }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("attention_items_open_dedupe_uidx")
      .on(table.workspaceId, table.dedupeKey)
      .where(sql`${table.status} in ('open', 'snoozed')`),
    index("attention_items_workspace_status_score_idx").on(table.workspaceId, table.status, table.score),
  ]
);

/**
 * Phase D / N4 — a generated account brief, cached until the facts it was built from change
 * (source_hash) or it is a week old. Every claim in it is AI-inferred and cites its sources.
 */
export const accountBriefs = pgTable(
  "account_briefs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    brief: jsonb("brief").notNull(),
    sourceHash: text("source_hash").notNull(),
    model: text("model"),
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("account_briefs_workspace_company_uidx").on(table.workspaceId, table.companyId)]
);
