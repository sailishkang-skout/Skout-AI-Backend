-- WB2-101: converting an old workbook to a Workbooks V2 workbook. One record per old workbook, so asking twice can
-- never make two; it keeps how far the background job has got. Additive: the old tables are not touched.
CREATE TABLE IF NOT EXISTS "workbook_legacy_conversions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  -- Not a foreign key: the old tables are dropped later (WB2-102).
  "legacy_workbook_id" uuid NOT NULL,
  "workbook_id" uuid REFERENCES "workbooks"("id") ON DELETE SET NULL,
  "status" text NOT NULL,
  "total_rows" integer NOT NULL DEFAULT 0,
  "done_rows" integer NOT NULL DEFAULT 0,
  "plan" jsonb,
  "report" jsonb,
  "error" text,
  "requested_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "finished_at" timestamp with time zone
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "workbook_legacy_conversions_source_key" ON "workbook_legacy_conversions" ("legacy_workbook_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workbook_legacy_conversions_workspace_idx" ON "workbook_legacy_conversions" ("workspace_id");
