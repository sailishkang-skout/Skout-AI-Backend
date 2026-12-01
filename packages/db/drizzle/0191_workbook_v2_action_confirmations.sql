-- WB2-066: what a person was shown before an action on more than 100 rows, and the run they confirmed it into.
CREATE TABLE IF NOT EXISTS "workbook_action_confirmations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "workbook_id" uuid NOT NULL REFERENCES "workbooks"("id") ON DELETE CASCADE,
  "column_id" uuid NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "token_hash" text NOT NULL,
  "plan_token" text NOT NULL,
  "summary" text NOT NULL,
  "row_count" integer NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "used_at" timestamp with time zone,
  "run_id" uuid,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "workbook_action_confirmations_token_key" ON "workbook_action_confirmations" ("token_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workbook_action_confirmations_column_idx" ON "workbook_action_confirmations" ("workbook_id", "column_id", "user_id");
