-- WB2-060 to 064: what a browser may see about how an AI or action cell came about.
ALTER TABLE "workbook_cells" ADD COLUMN IF NOT EXISTS "details" jsonb;--> statement-breakpoint
-- WB2-060: AI allowance counted for a row that has not yet earned it or given it back.
ALTER TABLE "workbook_run_rows" ADD COLUMN IF NOT EXISTS "metered" jsonb;--> statement-breakpoint
-- WB2-064: the CRM record behind each pushed email or domain, so that no key gets two records.
CREATE TABLE IF NOT EXISTS "workbook_crm_pushes" (
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "provider" text NOT NULL,
  "account_id" text NOT NULL,
  "object" text NOT NULL,
  "match_key" text NOT NULL,
  "record_id" text,
  "claimed_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "workbook_crm_pushes_pkey" PRIMARY KEY ("workspace_id", "provider", "account_id", "object", "match_key")
);--> statement-breakpoint
-- WB2-062, 063: finding the prospect already behind an email address.
CREATE INDEX IF NOT EXISTS "prospect_activations_email_idx" ON "prospect_activations" ("workspace_id", lower("snapshot" ->> 'email'));
