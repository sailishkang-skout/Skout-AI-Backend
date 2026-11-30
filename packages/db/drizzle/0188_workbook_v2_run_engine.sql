-- WB2-050: run progress that survives worker restarts.
ALTER TABLE "workbook_runs" ADD COLUMN IF NOT EXISTS "settings" jsonb;--> statement-breakpoint
ALTER TABLE "workbook_runs" ADD COLUMN IF NOT EXISTS "pause_reason" text;--> statement-breakpoint
ALTER TABLE "workbook_runs" ADD COLUMN IF NOT EXISTS "lease_owner" text;--> statement-breakpoint
ALTER TABLE "workbook_runs" ADD COLUMN IF NOT EXISTS "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workbook_runs" ADD COLUMN IF NOT EXISTS "chunk" integer NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE "workbook_runs" ADD COLUMN IF NOT EXISTS "rows_total" integer NOT NULL DEFAULT 0;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workbook_runs_active_idx" ON "workbook_runs" ("updated_at") WHERE "status" IN ('queued','running');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workbook_run_rows" (
  "run_id" uuid NOT NULL REFERENCES "workbook_runs"("id") ON DELETE CASCADE,
  "row_id" bigint NOT NULL,
  "seq" integer NOT NULL,
  "planned_as" text NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "outcome" text,
  "max_credits" integer NOT NULL DEFAULT 0,
  "charged_credits" integer NOT NULL DEFAULT 0,
  "result" jsonb,
  "attempts" integer NOT NULL DEFAULT 0,
  "not_before" timestamp with time zone,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "workbook_run_rows_pkey" PRIMARY KEY ("run_id", "row_id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workbook_run_rows_next_idx" ON "workbook_run_rows" ("run_id", "seq") WHERE "status" <> 'done';--> statement-breakpoint
-- WB2-046: finding what any workbook already holds about a prospect.
CREATE INDEX IF NOT EXISTS "workbook_rows_prospect_idx" ON "workbook_rows" ("prospect_id") WHERE "prospect_id" IS NOT NULL;
