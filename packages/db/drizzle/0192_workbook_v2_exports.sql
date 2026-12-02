-- WB2-090: CSV exports of a workbook: what was asked for, how far a background one has got, and where its file is.
CREATE TABLE IF NOT EXISTS "workbook_exports" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workbook_id" uuid NOT NULL REFERENCES "workbooks"("id") ON DELETE CASCADE,
  "created_by" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "status" text NOT NULL,
  "delivery" text NOT NULL,
  "request" jsonb NOT NULL,
  "rows_total" integer NOT NULL,
  "rows_done" integer NOT NULL DEFAULT 0,
  "file_key" text,
  "error" text,
  "emailed" boolean,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "finished_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workbook_exports_owner_idx" ON "workbook_exports" ("workbook_id", "created_by", "created_at");
