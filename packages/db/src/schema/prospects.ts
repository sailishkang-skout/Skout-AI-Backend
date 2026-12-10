import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./users.js";
import { workspaces } from "./workspaces.js";

export const prospectActivations = pgTable(
  "prospect_activations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    prospectId: text("prospect_id").notNull(),
    companyId: text("company_id"),
    snapshot: jsonb("snapshot").notNull().default({}),
    recordVersion: integer("record_version").notNull().default(1),
    /** R17.3 — the SDR this account/prospect is routed to for signal alerts. Null = no owner yet, alerts broadcast workspace-wide. */
    ownerId: uuid("owner_id").references(() => users.id, { onDelete: "set null" }),
    activatedAt: timestamp("activated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique().on(table.workspaceId, table.prospectId),
    index("prospect_activations_email_idx").on(table.workspaceId, sql`lower(${table.snapshot} ->> 'email')`),
  ]
);

export const lists = pgTable("lists", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  name: text("name").notNull(),
  /** SearchFilters JSON this static list was built from (R10.3) — null when not reconstructable
   * (manual/CSV-imported lists), set when a smart list was activated into a brand-new list. */
  sourceFilters: jsonb("source_filters"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const listMembers = pgTable(
  "list_members",
  {
    listId: uuid("list_id")
      .notNull()
      .references(() => lists.id, { onDelete: "cascade" }),
    prospectId: text("prospect_id").notNull(),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.listId, table.prospectId] })]
);

/**
 * Latest email deliverability verdict per prospect (from a PAL verifier — MillionVerifier,
 * ZeroBounce, NeverBounce, Hunter). Used to warn/exclude undeliverable addresses before a
 * bulk send. Keyed by prospect so it is reusable across lists and the send pipeline.
 */
export const emailVerifications = pgTable(
  "email_verifications",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    prospectId: text("prospect_id").notNull(),
    email: text("email").notNull(),
    // valid | invalid | catch_all | risky | unknown | no_email
    status: text("status").notNull(),
    deliverabilityScore: integer("deliverability_score").notNull().default(0),
    catchAll: boolean("catch_all").notNull().default(false),
    risky: boolean("risky").notNull().default(false),
    provider: text("provider"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.prospectId] })]
);

export const prospectScores = pgTable(
  "prospect_scores",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    prospectId: text("prospect_id").notNull(),
    score: integer("score").notNull(),
    reasoning: text("reasoning"),
    priority: text("priority"),
    painPoints: text("pain_points").array().notNull().default(sql`'{}'::text[]`),
    painPointsRationale: text("pain_points_rationale"),
    /** Workspace ICP version the score was computed against; null on rows scored before 0216. */
    icpVersion: integer("icp_version"),
    /** "rules" | "rules+llm". */
    source: text("source"),
    /** Per-factor breakdown (score, matched, explanation, counted). */
    dimensions: jsonb("dimensions"),
    /** Counted factor weight / constrained factor weight (0–1). */
    coverage: real("coverage"),
    scoredAt: timestamp("scored_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.prospectId] })]
);
/**
 * Companies a workspace added by hand (Add prospect → Add company). People added later can pick
 * one as their current company, so its details are entered once and shared.
 */
export const workspaceCompanies = pgTable(
  "workspace_companies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** generateCompanyId(domain): the same id prospects at this company carry. */
    companyId: text("company_id").notNull(),
    domain: text("domain").notNull(),
    name: text("name").notNull(),
    /** Industry, location, size, stage, revenue, funding, tech stack and CRM used. */
    details: jsonb("details").notNull().default({}),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("workspace_companies_workspace_company_unique").on(table.workspaceId, table.companyId)]
);
