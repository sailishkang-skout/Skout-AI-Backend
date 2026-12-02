import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./users.js";
import { workspaces } from "./workspaces.js";

/**
 * Workbooks V2 (WB2-010, PRD section 9): a live spreadsheet whose rows belong to the workbook and whose
 * every cell is its own database row. The legacy `enrichment_workbooks*` tables (schema/enrichment.ts)
 * are a separate system and stay as they are.
 *
 * Storage design from the WB2-003 spike:
 *  - `workbook_cells` is PARTITIONED BY HASH (workbook_id) into 64 partitions with fillfactor 80.
 *    Drizzle cannot express partitioning, so it lives only in the hand-written migration
 *    (drizzle/0173_workbook_v2_cells.sql). Do not regenerate that table from this file.
 *  - Postgres requires the partition column in the primary key, so the key is
 *    (workbook_id, row_id, column_id). (row_id, column_id) is still unique: row ids are unique across all
 *    workbooks, and the composite foreign key forces a cell's workbook_id to be its row's workbook.
 *  - `workbook_rows.id` is a bigint identity (not a uuid). Sequential ids are guessable, so every query
 *    must also filter by workbook_id, after checking the workbook belongs to the caller's workspace.
 *  - No secondary index on `workbook_cells`, so updates to a cell stay HOT. Never index `value`: a btree
 *    refuses entries over 2,704 bytes.
 *
 * Tenancy: only `workbooks` carries workspace_id. Every other table is reached through it, and composite
 * foreign keys stop a cell or run from joining the rows or columns of two different workbooks.
 */

/**
 * jsonb read exactly as stored. postgres-js already decodes jsonb, and drizzle's own `jsonb` then parses any
 * *string* it receives a second time, so a text cell "123" came back as the number 123, "true" as a boolean and
 * "{...}" as an object. Needed wherever the stored value may be a bare string.
 */
const exactJsonb = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => "jsonb",
  toDriver: (value) => JSON.stringify(value),
  fromDriver: (value) => value,
});

/** A transaction id that never wraps around. */
const xid8 = customType<{ data: string; driverData: string }>({ dataType: () => "xid8" });

export const WORKBOOK_COLUMN_TYPES_V2 = ["input", "enrichment", "ai", "formula", "action"] as const;
export type WorkbookColumnTypeV2 = (typeof WORKBOOK_COLUMN_TYPES_V2)[number];

export const WORKBOOK_CELL_STATES = ["queued", "running", "found", "not_found", "skipped", "error", "needs_input"] as const;
export type WorkbookCellState = (typeof WORKBOOK_CELL_STATES)[number];

export const WORKBOOK_RUN_SCOPES = ["all", "empty", "failed", "selected", "first10"] as const;
export type WorkbookRunScope = (typeof WORKBOOK_RUN_SCOPES)[number];

/** `skout`, `cache`, or `own_key:<provider>` for a provider the workspace connected itself. */
export type WorkbookFoundVia = "skout" | "cache" | `own_key:${string}`;

export const WORKBOOK_DEFAULT_ROW_LIMIT = 100_000;

export const workbooks = pgTable(
  "workbooks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    rowCount: integer("row_count").notNull().default(0),
    /** Per workbook; CustomerOps may raise it for larger customers. */
    rowLimit: integer("row_limit").notNull().default(WORKBOOK_DEFAULT_ROW_LIMIT),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Soft delete; restorable for 30 days. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /**
     * The legacy `enrichment_workbooks.id` this workbook was converted from. Deliberately not a foreign
     * key: the legacy tables are left untouched and are dropped later.
     */
    archivedSourceId: uuid("archived_source_id"),
  },
  (t) => [index("workbooks_workspace_idx").on(t.workspaceId).where(sql`${t.deletedAt} IS NULL`)]
);

export const workbookColumns = pgTable(
  "workbook_columns",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workbookId: uuid("workbook_id")
      .notNull()
      .references(() => workbooks.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type").$type<WorkbookColumnTypeV2>().notNull(),
    /** e.g. find_email. Null for input and formula columns. */
    operation: text("operation"),
    /** Input mapping, waterfall settings, run condition, prompt, formula or action target. */
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    position: integer("position").notNull(),
    width: integer("width").notNull().default(160),
    hidden: boolean("hidden").notNull().default(false),
    frozen: boolean("frozen").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("workbook_columns_workbook_id_id_key").on(t.workbookId, t.id),
    index("workbook_columns_workbook_position_idx").on(t.workbookId, t.position),
    check("workbook_columns_type_check", sql`${t.type} IN ('input','enrichment','ai','formula','action')`),
  ]
);

export const workbookRows = pgTable(
  "workbook_rows",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    workbookId: uuid("workbook_id")
      .notNull()
      .references(() => workbooks.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    /** Where the row came from (CSV file name, list, CRM, webhook...). */
    source: jsonb("source").$type<Record<string, unknown>>().notNull().default({}),
    /** Skout prospect id (text, as elsewhere in this schema), when the row is linked to one. */
    prospectId: text("prospect_id"),
    crmRef: jsonb("crm_ref").$type<Record<string, unknown>>(),
    suppressed: boolean("suppressed").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("workbook_rows_workbook_id_id_key").on(t.workbookId, t.id),
    index("workbook_rows_workbook_position_idx").on(t.workbookId, t.position),
    index("workbook_rows_prospect_idx").on(t.prospectId).where(sql`${t.prospectId} IS NOT NULL`),
    // A prospect is in a workbook once (WB2-021).
    uniqueIndex("workbook_rows_workbook_prospect_key").on(t.workbookId, t.prospectId).where(sql`${t.prospectId} IS NOT NULL`),
    // A CRM record is in a workbook once (WB2-023).
    uniqueIndex("workbook_rows_workbook_crm_ref_key")
      .on(t.workbookId, sql`(${t.crmRef} ->> 'provider')`, sql`coalesce(${t.crmRef} ->> 'accountId', '')`, sql`(${t.crmRef} ->> 'object')`, sql`(${t.crmRef} ->> 'id')`)
      .where(sql`(${t.crmRef} ->> 'object') IS NOT NULL`),
  ]
);

/**
 * One row per cell. Partitioned by hash(workbook_id) in the database: always filter by workbookId so a
 * query touches one partition. `internalProvenance` is server-only; for anything a browser can receive,
 * select `publicWorkbookCellColumns`.
 */
export const workbookCells = pgTable(
  "workbook_cells",
  {
    workbookId: uuid("workbook_id").notNull(),
    rowId: bigint("row_id", { mode: "number" }).notNull(),
    columnId: uuid("column_id").notNull(),
    value: exactJsonb("value"),
    state: text("state").$type<WorkbookCellState>().notNull(),
    confidence: real("confidence"),
    creditsCharged: integer("credits_charged").notNull().default(0),
    foundVia: text("found_via").$type<WorkbookFoundVia>(),
    /** For an email or phone copied from stored data: how it was verified (valid, catch_all, risky, unknown, unverified). */
    verification: text("verification"),
    /** SERVER ONLY: managed provider name and retrieval time. Never send to a browser (PRD SEC-3). */
    internalProvenance: jsonb("internal_provenance").$type<Record<string, unknown>>(),
    errorCode: text("error_code"),
    /** What the browser may see about how the value came about: an AI answer's web sources, an action's record ids (WB2-060 to 064). */
    details: jsonb("details").$type<Record<string, unknown>>(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "workbook_cells_pkey", columns: [t.workbookId, t.rowId, t.columnId] }),
    foreignKey({
      name: "workbook_cells_row_fk",
      columns: [t.workbookId, t.rowId],
      foreignColumns: [workbookRows.workbookId, workbookRows.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "workbook_cells_column_fk",
      columns: [t.workbookId, t.columnId],
      foreignColumns: [workbookColumns.workbookId, workbookColumns.id],
    }).onDelete("cascade"),
    check("workbook_cells_state_check", sql`${t.state} IN ('queued','running','found','not_found','skipped','error','needs_input')`),
    // Also a guard for provider neutrality: a managed provider's name cannot be written here.
    check("workbook_cells_found_via_check", sql`${t.foundVia} IS NULL OR ${t.foundVia} IN ('skout','cache') OR ${t.foundVia} ~ '^own_key:[a-z0-9_.-]+$'`),
  ]
);

export const workbookRuns = pgTable(
  "workbook_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workbookId: uuid("workbook_id")
      .notNull()
      .references(() => workbooks.id, { onDelete: "cascade" }),
    columnId: uuid("column_id").notNull(),
    scope: text("scope").$type<WorkbookRunScope>().notNull(),
    rowFilter: jsonb("row_filter").$type<Record<string, unknown>>(),
    /** Set by the runner (WB2-050), e.g. queued, running, paused, completed, cancelled, failed. */
    status: text("status").notNull().default("queued"),
    maxCredits: integer("max_credits").notNull().default(0),
    creditsUsed: integer("credits_used").notNull().default(0),
    aiActionsUsed: integer("ai_actions_used").notNull().default(0),
    /** { queued, found, not_found, skipped, error } */
    counts: jsonb("counts").$type<Record<string, number>>().notNull().default({}),
    /** SERVER ONLY: the column settings and prices the run started with (WB2-050), used for every row of it. */
    settings: jsonb("settings").$type<Record<string, unknown>>(),
    /** Why a paused or failed run stopped, in words for the person. */
    pauseReason: text("pause_reason"),
    /** SERVER ONLY: which worker is on the run, and until when; another may take over after that. */
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    /** Chunks started so far: each reserves credits once. */
    chunk: integer("chunk").notNull().default(0),
    rowsTotal: integer("rows_total").notNull().default(0),
    /** SERVER ONLY: the provider order this run was given when it started (WB2-044). Names Skout's providers. */
    providerPlan: jsonb("provider_plan").$type<Record<string, unknown>>(),
    startedBy: uuid("started_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** When the person who started the run was told, in the app, that it ended (WB2-056). */
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    /** not_needed, pending, sending, sent, retry, failed or unavailable, once notified. */
    emailState: text("email_state"),
    emailAttempts: integer("email_attempts").notNull().default(0),
  },
  (t) => [
    foreignKey({
      name: "workbook_runs_column_fk",
      columns: [t.workbookId, t.columnId],
      foreignColumns: [workbookColumns.workbookId, workbookColumns.id],
    }).onDelete("cascade"),
    index("workbook_runs_workbook_created_idx").on(t.workbookId, t.createdAt),
    index("workbook_runs_workbook_column_idx").on(t.workbookId, t.columnId),
    index("workbook_runs_active_idx").on(t.updatedAt).where(sql`${t.status} IN ('queued','running')`),
    index("workbook_runs_unannounced_idx")
      .on(t.finishedAt)
      .where(sql`${t.finishedAt} IS NOT NULL AND (${t.notifiedAt} IS NULL OR ${t.emailState} IN ('pending','retry'))`),
    check("workbook_runs_scope_check", sql`${t.scope} IN ('all','empty','failed','selected','first10')`),
  ]
);

export const WORKBOOK_IMPORT_STATUSES = ["awaiting_confirmation", "queued", "processing", "completed", "failed", "cancelled"] as const;
export type WorkbookImportStatus = (typeof WORKBOOK_IMPORT_STATUSES)[number];

export const WORKBOOK_IMPORT_ISSUE_KINDS = ["duplicate", "invalid", "malformed", "skipped", "over_limit"] as const;
export type WorkbookImportIssueKind = (typeof WORKBOOK_IMPORT_ISSUE_KINDS)[number];

/**
 * One tab of one Google spreadsheet a workbook takes rows from (WB2-025): how its headers map, and how its rows are
 * recognised when new ones are pulled.
 */
export const workbookSheetSources = pgTable(
  "workbook_sheet_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workbookId: uuid("workbook_id")
      .notNull()
      .references(() => workbooks.id, { onDelete: "cascade" }),
    spreadsheetId: text("spreadsheet_id").notNull(),
    /** Google's id of the tab, which stays when the tab is renamed or moved. */
    sheetId: bigint("sheet_id", { mode: "number" }).notNull(),
    spreadsheetName: text("spreadsheet_name").notNull(),
    tabName: text("tab_name").notNull(),
    /** Headers to columns, the deduplication key and the row identity. */
    mapping: jsonb("mapping").$type<Record<string, unknown>>().notNull(),
    /** Rows the tab held when it was last read. */
    rowCount: integer("row_count").notNull().default(0),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    lastPulledAt: timestamp("last_pulled_at", { withTimezone: true }),
  },
  (t) => [unique("workbook_sheet_sources_tab_key").on(t.workbookId, t.spreadsheetId, t.sheetId)]
);

/** Identities of the sheet rows a source has added, so none is added twice. */
export const workbookSheetKeys = pgTable(
  "workbook_sheet_keys",
  {
    sourceId: uuid("source_id")
      .notNull()
      .references(() => workbookSheetSources.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
  },
  (t) => [primaryKey({ name: "workbook_sheet_keys_pkey", columns: [t.sourceId, t.key] })]
);

export const workbookImports = pgTable(
  "workbook_imports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workbookId: uuid("workbook_id")
      .notNull()
      .references(() => workbooks.id, { onDelete: "cascade" }),
    /** csv, list, smart_list, search, paste, a CRM, apollo, google_sheets or webhook. */
    sourceType: text("source_type").notNull(),
    /** For a file import, one of WORKBOOK_IMPORT_STATUSES. */
    status: text("status").notNull().default("pending"),
    /** { total, processed, imported, duplicates, skipped, failed } */
    counts: jsonb("counts").$type<Record<string, number>>().notNull().default({}),
    /** Storage reference of the downloadable skipped-rows report. */
    errorReportFile: text("error_report_file"),
    /** Who started it; after confirmation, who confirmed it. */
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    fileName: text("file_name"),
    fileBytes: integer("file_bytes"),
    /** SERVER ONLY: where the uploaded file is stored. Null once it has been deleted. */
    fileKey: text("file_key"),
    /** What is shown before confirming: headers, the first rows and suggestions. Cleared afterwards. */
    preview: jsonb("preview").$type<Record<string, unknown>>(),
    /** The confirmed column mapping and deduplication key. */
    plan: jsonb("plan").$type<Record<string, unknown>>(),
    /** { code, message } for an import that failed or was cancelled. Safe to show. */
    error: jsonb("error").$type<{ code: string; message: string }>(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** The Google Sheets tab an import reads, once it is confirmed or pulled. */
    sheetSourceId: uuid("sheet_source_id").references(() => workbookSheetSources.id, { onDelete: "set null" }),
  },
  (t) => [
    // A tab is read by one import at a time (WB2-025).
    uniqueIndex("workbook_imports_sheet_running_key")
      .on(t.sheetSourceId)
      .where(sql`${t.sheetSourceId} IS NOT NULL AND ${t.status} IN ('queued','processing')`),
    index("workbook_imports_workbook_created_idx").on(t.workbookId, t.createdAt),
    // For the sweep that finds unfinished, abandoned and not-yet-cleaned-up imports.
    index("workbook_imports_unfinished_idx").on(t.status, t.updatedAt).where(sql`${t.finishedAt} IS NULL OR ${t.fileKey} IS NOT NULL`),
  ]
);

/**
 * Rows an import did not add, with why. Held only until the import finishes and its report file is written from
 * them; reached through the import, so through its workbook's workspace.
 */
export const workbookImportIssues = pgTable(
  "workbook_import_issues",
  {
    importId: uuid("import_id")
      .notNull()
      .references(() => workbookImports.id, { onDelete: "cascade" }),
    /** Data row number in the file, from 1. */
    record: integer("record").notNull(),
    /** Line of the file the row starts on. */
    line: integer("line").notNull(),
    kind: text("kind").$type<WorkbookImportIssueKind>().notNull(),
    reason: text("reason").notNull(),
    /** The row's values as they were in the file. */
    values: jsonb("values").$type<string[]>().notNull(),
  },
  (t) => [primaryKey({ name: "workbook_import_issues_pkey", columns: [t.importId, t.record] })]
);

/**
 * The prospects a list, smart list or search addition is working through, in order, fixed when it starts so a retry
 * resumes exactly where it stopped. Removed when the addition finishes.
 */
export const workbookImportItems = pgTable(
  "workbook_import_items",
  {
    importId: uuid("import_id")
      .notNull()
      .references(() => workbookImports.id, { onDelete: "cascade" }),
    /** Position in the selection, from 1. */
    seq: integer("seq").notNull(),
    prospectId: text("prospect_id").notNull(),
  },
  (t) => [primaryKey({ name: "workbook_import_items_pkey", columns: [t.importId, t.seq] })]
);

/** A CSV export of a workbook (WB2-090). Scoped through its workbook. */
export const workbookExports = pgTable(
  "workbook_exports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workbookId: uuid("workbook_id")
      .notNull()
      .references(() => workbooks.id, { onDelete: "cascade" }),
    /** Who asked for it: the only person who may read it. */
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** queued, processing, ready or failed. */
    status: text("status").notNull(),
    /** download (written as it is downloaded) or email (written in the background). */
    delivery: text("delivery").notNull(),
    /** The scope, columns, filters, search, sort and row ids asked for. */
    request: jsonb("request").$type<Record<string, unknown>>().notNull(),
    rowsTotal: integer("rows_total").notNull(),
    rowsDone: integer("rows_done").notNull().default(0),
    /** SERVER ONLY: where a background export's file is stored. */
    fileKey: text("file_key"),
    /** Safe to show. */
    error: text("error"),
    emailed: boolean("emailed"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [index("workbook_exports_owner_idx").on(t.workbookId, t.createdBy, t.createdAt)]
);

export const workbookViews = pgTable(
  "workbook_views",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workbookId: uuid("workbook_id")
      .notNull()
      .references(() => workbooks.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    filters: jsonb("filters").$type<unknown[]>().notNull().default([]),
    sorts: jsonb("sorts").$type<unknown[]>().notNull().default([]),
    /** Column ids hidden in this view. */
    hiddenColumns: jsonb("hidden_columns").$type<string[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("workbook_views_workbook_idx").on(t.workbookId)]
);

export const workbookWebhooks = pgTable(
  "workbook_webhooks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workbookId: uuid("workbook_id")
      .notNull()
      .references(() => workbooks.id, { onDelete: "cascade" }),
    /** Hash of the inbound token. The token itself is never stored. */
    tokenHash: text("token_hash").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Which rows are duplicates: `{ key: "none" }`, or a key and the column that holds it (WB2-026). */
    dedupe: jsonb("dedupe").$type<{ key: string; columnId?: string }>().notNull().default({ key: "none" }),
    tokenCreatedAt: timestamp("token_created_at", { withTimezone: true }).notNull().defaultNow(),
    /** When the requests of the last minute arrived, in milliseconds by the database's clock: the rate limit. */
    recentRequests: jsonb("recent_requests").$type<number[]>().notNull().default([]),
    /** What the last request did: counts only. */
    lastResult: jsonb("last_result").$type<Record<string, unknown>>(),
    /** When running into the rate limit was last written to the audit log, so a flood is noted once a minute. */
    rateLimitNotedAt: timestamp("rate_limit_noted_at", { withTimezone: true }),
  },
  (t) => [
    // An inbound request is looked up by its token's hash, so it must name exactly one webhook.
    unique("workbook_webhooks_token_hash_key").on(t.tokenHash),
    // A workbook has one webhook.
    uniqueIndex("workbook_webhooks_workbook_key").on(t.workbookId),
  ]
);

/** Every cell column except `internalProvenance`: the selection for any browser-bound read. */
export const publicWorkbookCellColumns = {
  workbookId: workbookCells.workbookId,
  rowId: workbookCells.rowId,
  columnId: workbookCells.columnId,
  value: workbookCells.value,
  state: workbookCells.state,
  confidence: workbookCells.confidence,
  creditsCharged: workbookCells.creditsCharged,
  foundVia: workbookCells.foundVia,
  verification: workbookCells.verification,
  errorCode: workbookCells.errorCode,
  details: workbookCells.details,
  updatedAt: workbookCells.updatedAt,
} as const;

/** The full stored cell, including server-only provenance. Never use it as an API response type. */
export type WorkbookCellRecord = typeof workbookCells.$inferSelect;
/** A cell as it may leave the server. */
export type PublicWorkbookCell = Omit<WorkbookCellRecord, "internalProvenance">;

/**
 * Monthly limits on what workbooks may spend (WB2-033, PRD RUN-8), set by a workspace admin. A row without a user is
 * the whole workspace's limit; otherwise one member's. No row: no limit.
 */
export const workbookCreditLimits = pgTable(
  "workbook_credit_limits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    /** Data Credits per UTC calendar month. */
    monthlyLimit: integer("monthly_limit").notNull(),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("workbook_credit_limits_workspace_key").on(t.workspaceId).where(sql`${t.userId} IS NULL`),
    uniqueIndex("workbook_credit_limits_member_key").on(t.workspaceId, t.userId).where(sql`${t.userId} IS NOT NULL`),
    check("workbook_credit_limits_amount_check", sql`${t.monthlyLimit} >= 0`),
  ]
);

/**
 * The rows a run chose, and how far each has got (WB2-050). Written when the run starts, so the same rows are worked
 * however the workbook changes, and a restarted worker continues from the last committed row.
 */
export const workbookRunRows = pgTable(
  "workbook_run_rows",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => workbookRuns.id, { onDelete: "cascade" }),
    /** Not a foreign key: a row deleted during the run is noted as such when its turn comes. */
    rowId: bigint("row_id", { mode: "number" }).notNull(),
    seq: integer("seq").notNull(),
    /** What the row was when the run started: run, reuse, missing_input, condition, suppressed or max_credits. */
    plannedAs: text("planned_as").notNull(),
    /** pending → calling → answered → done */
    status: text("status").notNull().default("pending"),
    /** found, not_found, skipped or error, once done. */
    outcome: text("outcome"),
    /** The most this row may cost in this run. */
    maxCredits: integer("max_credits").notNull().default(0),
    chargedCredits: integer("charged_credits").notNull().default(0),
    /** The AI allowance counted for this row and not yet earned or given back: { period, premium } (WB2-060). */
    metered: jsonb("metered").$type<{ period: string; premium: boolean }>(),
    /** SERVER ONLY: a stored value to reuse, or the providers' answer not yet delivered. */
    result: jsonb("result").$type<Record<string, unknown>>(),
    attempts: integer("attempts").notNull().default(0),
    notBefore: timestamp("not_before", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "workbook_run_rows_pkey", columns: [t.runId, t.rowId] }),
    index("workbook_run_rows_next_idx").on(t.runId, t.seq).where(sql`${t.status} <> 'done'`),
    // The few rows being worked on, counted for every browser following a run (WB2-110).
    index("workbook_run_rows_working_idx").on(t.runId).where(sql`${t.status} IN ('calling', 'answered')`),
  ]
);

/**
 * What a person was shown before an action on more than 100 rows, and the run they confirmed it into (WB2-066). Only a
 * hash of the token is kept.
 */
export const workbookActionConfirmations = pgTable(
  "workbook_action_confirmations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    workbookId: uuid("workbook_id")
      .notNull()
      .references(() => workbooks.id, { onDelete: "cascade" }),
    /** Not a foreign key: who confirmed what stays on record after the column goes. */
    columnId: uuid("column_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    /** The preview token of the plan that was shown. */
    planToken: text("plan_token").notNull(),
    summary: text("summary").notNull(),
    rowCount: integer("row_count").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    runId: uuid("run_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("workbook_action_confirmations_token_key").on(t.tokenHash),
    index("workbook_action_confirmations_column_idx").on(t.workbookId, t.columnId, t.userId),
  ]
);

/**
 * The CRM record behind each email or domain a workspace's workbooks have pushed (WB2-064), claimed before a record is
 * created so that no key gets two. A row without a record id is a creation whose answer never came.
 */
export const workbookCrmPushes = pgTable(
  "workbook_crm_pushes",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    /** The CRM account the record id belongs to. */
    accountId: text("account_id").notNull(),
    object: text("object").notNull(),
    matchKey: text("match_key").notNull(),
    recordId: text("record_id"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "workbook_crm_pushes_pkey", columns: [t.workspaceId, t.provider, t.accountId, t.object, t.matchKey] })]
);

/** Which cells runs have changed, and in which transaction, so that open browsers can be told (WB2-055). */
export const workbookCellChanges = pgTable(
  "workbook_cell_changes",
  {
    workbookId: uuid("workbook_id")
      .notNull()
      .references(() => workbooks.id, { onDelete: "cascade" }),
    /** Not foreign keys: a change to a cell since removed is still a change. */
    rowId: bigint("row_id", { mode: "number" }).notNull(),
    columnId: uuid("column_id").notNull(),
    xid: xid8("xid").notNull().default(sql`pg_current_xact_id()`),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "workbook_cell_changes_pkey", columns: [t.workbookId, t.rowId, t.columnId] }),
    index("workbook_cell_changes_since_idx").on(t.workbookId, t.xid),
    index("workbook_cell_changes_age_idx").on(t.changedAt),
  ]
);

/**
 * An old (`enrichment_workbooks`) workbook being, or having been, converted to a workbook here (WB2-101). One per old
 * workbook. `plan` and `report` are the server's own working notes.
 */
export const workbookLegacyConversions = pgTable(
  "workbook_legacy_conversions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    legacyWorkbookId: uuid("legacy_workbook_id").notNull(),
    workbookId: uuid("workbook_id").references(() => workbooks.id, { onDelete: "set null" }),
    status: text("status").$type<"queued" | "processing" | "completed" | "failed">().notNull(),
    totalRows: integer("total_rows").notNull().default(0),
    doneRows: integer("done_rows").notNull().default(0),
    plan: jsonb("plan").$type<Record<string, unknown>>(),
    report: jsonb("report").$type<Record<string, unknown>>(),
    error: text("error"),
    requestedBy: uuid("requested_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("workbook_legacy_conversions_source_key").on(t.legacyWorkbookId), index("workbook_legacy_conversions_workspace_idx").on(t.workspaceId)]
);
