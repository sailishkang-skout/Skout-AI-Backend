-- WB2-056: whether the person who started a run has been told it ended.
ALTER TABLE "workbook_runs" ADD COLUMN IF NOT EXISTS "notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workbook_runs" ADD COLUMN IF NOT EXISTS "email_state" text;--> statement-breakpoint
ALTER TABLE "workbook_runs" ADD COLUMN IF NOT EXISTS "email_attempts" integer NOT NULL DEFAULT 0;--> statement-breakpoint
-- Runs that ended before this are not announced now.
UPDATE "workbook_runs" SET "notified_at" = "finished_at", "email_state" = 'not_needed' WHERE "finished_at" IS NOT NULL AND "notified_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workbook_runs_unannounced_idx" ON "workbook_runs" ("finished_at") WHERE "finished_at" IS NOT NULL AND ("notified_at" IS NULL OR "email_state" IN ('pending','retry'));--> statement-breakpoint
-- WB2-055: which cells runs have changed, and in which transaction, so that open browsers can be told.
CREATE TABLE IF NOT EXISTS "workbook_cell_changes" (
  "workbook_id" uuid NOT NULL REFERENCES "workbooks"("id") ON DELETE CASCADE,
  "row_id" bigint NOT NULL,
  "column_id" uuid NOT NULL,
  "xid" xid8 NOT NULL DEFAULT pg_current_xact_id(),
  "changed_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "workbook_cell_changes_pkey" PRIMARY KEY ("workbook_id", "row_id", "column_id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workbook_cell_changes_since_idx" ON "workbook_cell_changes" ("workbook_id", "xid");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workbook_cell_changes_age_idx" ON "workbook_cell_changes" ("changed_at");
