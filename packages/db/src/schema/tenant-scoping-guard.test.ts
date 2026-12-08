import { describe, expect, it } from "vitest";
import postgres from "postgres";

/**
 * COPS-07 quality gate (Bible p.85, p.98): the suite fails when a table has no tenant scoping.
 * Every table in the migrated schema must carry `workspace_id` (or `tenant_id`), or be listed in
 * UNSCOPED with the reason it is safe. A new table without the column fails here until its author
 * either adds the column or records why it does not need one.
 *
 * Runs only when COPS_TEST_DATABASE_URL is set (real, migrated Postgres).
 */
const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

/** Tables without workspace_id / tenant_id as of 2026-10-09, each with why that is acceptable. */
const UNSCOPED: Record<string, string> = {
  workbook_exports: "Child of workbooks: every read joins the workbook in the caller's workspace, and is limited to the person who asked.",
  account_deletion_requests: "Account-level, not workspace-level: one row per person asking to delete their whole account. Read only by that person (by their own user id) and by COPS staff holding accounts:delete; it outlives the user row, so it cannot hang off a workspace.",
  // The tenant roots and platform-wide reference data.
  tenants: "tenant root",
  workspaces: "tenant root",
  users: "identity is global; access is through workspace_members",
  permissions: "global permission catalog",
  role_permissions: "child of roles (system roles are global, custom roles carry workspace_id)",
  model_versions: "global model registry",
  prompt_versions: "global prompt registry",
  regions: "global reference data",
  countries: "global reference data",
  country_aliases: "global reference data",
  country_industry_tam: "global reference data",
  regional_brief_versions: "global reference data",
  // Per-user authentication state, never tenant data.
  auth_events: "per-user auth log",
  auth_identities: "per-user auth",
  auth_login_cohorts: "per-user auth rollout",
  auth_refresh_tokens: "per-user auth",
  auth_sessions: "per-user auth",
  auth_verification_tokens: "per-user auth",
  user_credentials: "per-user auth",
  user_avatars: "per-user profile photo, keyed by users.id like users itself; identity is global",
  invite_otps: "per-invite auth",
  invite_sessions: "per-invite auth",
  // Children that are only reachable through a workspace-scoped parent.
  automation_run_steps: "child of automation_runs",
  automation_versions: "child of automations",
  buying_committee_members: "child of buying committee / company",
  company_snapshots: "child of companies",
  inbox_messages: "child of inbox_threads",
  list_members: "child of lists",
  meeting_attendees: "child of meetings",
  pipeline_stages: "child of pipelines",
  sequence_enrollment_steps: "child of sequence_enrollments",
  sequence_step_variants: "child of sequence_steps",
  sequence_steps: "child of sequences",
  sequence_versions: "child of sequences",
  smart_list_members: "child of smart_lists",
  // Platform operations.
  cops_processed_events: "idempotent-consumer ledger keyed by event id (COPS-01)",
  credit_reconciliation_runs: "platform-wide daily reconciliation run (COPS-04)",
  cops_analytics_feed_checkpoints: "platform-wide warehouse feed cursor per sink, no tenant data (COPS-13)",
  scrape_jobs: "platform scraping queue",
  // Workbooks V2 (WB2-010): reached only through their workbook, which carries workspace_id. Composite
  // foreign keys stop a cell or run from joining the rows or columns of two different workbooks.
  workbook_columns: "child of workbooks",
  workbook_rows: "child of workbooks",
  workbook_cells: "child of workbooks (through workbook_rows and workbook_columns)",
  workbook_runs: "child of workbooks",
  workbook_run_rows: "child of workbook_runs (WB2-050): the rows one run is working through",
  workbook_cell_changes: "child of workbooks (WB2-055): which cells runs changed, read only after the workbook is checked",
  workbook_imports: "child of workbooks",
  workbook_import_issues: "child of workbook_imports (WB2-020), read only by the server while it writes that import's report",
  workbook_import_items: "child of workbook_imports (WB2-021): the prospects one addition is working through",
  workbook_sheet_sources: "child of workbooks (WB2-025): a Google Sheets tab the workbook takes rows from",
  workbook_sheet_keys: "child of workbook_sheet_sources (WB2-025): identities of rows already added, read only by the server",
  workbook_views: "child of workbooks",
  workbook_webhooks: "child of workbooks; an inbound token resolves to a workbook, then its workspace",
};

maybe("tenant scoping guard (COPS-07)", () => {
  it("every table has workspace_id or tenant_id, or a recorded reason not to", async () => {
    const sql = postgres(url as string, { max: 1, onnotice: () => {} });
    try {
      const rows = await sql<{ table_name: string }[]>`
        select t.table_name
        from information_schema.tables t
        where t.table_schema = 'public' and t.table_type = 'BASE TABLE'
          and t.table_name not like '\_\_drizzle%' and t.table_name not like 'drizzle%'
          -- partitions have their parent's columns; the parent is what gets checked
          and not exists (
            select 1 from pg_class p join pg_namespace n on n.oid = p.relnamespace
            where n.nspname = t.table_schema and p.relname = t.table_name and p.relispartition
          )
          and not exists (
            select 1 from information_schema.columns c
            where c.table_schema = 'public' and c.table_name = t.table_name
              and c.column_name in ('workspace_id', 'tenant_id')
          )
        order by t.table_name`;
      const unexplained = rows.map((r) => r.table_name).filter((name) => !(name in UNSCOPED));
      expect(
        unexplained,
        `Tables without workspace_id/tenant_id. Add the column, or add the table to UNSCOPED with the reason: ${unexplained.join(", ")}`
      ).toEqual([]);
    } finally {
      await sql.end();
    }
  });

  it("the COPS tables are scoped by workspace_id and it is NOT NULL", async () => {
    const sql = postgres(url as string, { max: 1, onnotice: () => {} });
    try {
      const rows = await sql<{ table_name: string; is_nullable: string }[]>`
        select c.table_name, c.is_nullable
        from information_schema.columns c
        where c.table_schema = 'public' and c.column_name = 'workspace_id'
          and (c.table_name like 'cops\_%' or c.table_name in ('engineering_tickets', 'ticket_comments', 'ticket_status_history', 'ticket_account_summaries'))`;
      // cops_activation_templates is the one deliberate exception: a NULL workspace is the system default.
      const nullable = rows.filter((r) => r.is_nullable === "YES" && r.table_name !== "cops_activation_templates").map((r) => r.table_name);
      expect(nullable).toEqual([]);
      expect(rows.length).toBeGreaterThan(10);
    } finally {
      await sql.end();
    }
  });
});
