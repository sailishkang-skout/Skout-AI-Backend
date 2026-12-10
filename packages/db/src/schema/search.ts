import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workspaces } from "./workspaces.js";
import { users } from "./users.js";

/** A user's recent prospect searches in a workspace. Re-running one within 10 days of a charge is free. */
export const recentSearches = pgTable(
  "recent_searches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    filtersHash: text("filters_hash").notNull(),
    filters: jsonb("filters").$type<unknown>().notNull(),
    queryText: text("query_text"),
    resultTotal: integer("result_total").notNull().default(0),
    runCount: integer("run_count").notNull().default(1),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }).notNull().defaultNow(),
    lastChargedAt: timestamp("last_charged_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    userHashUidx: uniqueIndex("recent_searches_user_hash_uidx").on(t.workspaceId, t.userId, t.filtersHash),
    userRecentIdx: index("recent_searches_user_recent_idx").on(t.workspaceId, t.userId, sql`${t.lastRunAt} desc`),
  })
);
