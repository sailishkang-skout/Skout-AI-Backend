-- WB2-033: monthly limits on workbook credit spend, for a workspace (no user) and for single members.
CREATE TABLE IF NOT EXISTS "workbook_credit_limits" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "user_id" uuid REFERENCES "users"("id") ON DELETE CASCADE,
  "monthly_limit" integer NOT NULL,
  "updated_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "workbook_credit_limits_amount_check" CHECK ("monthly_limit" >= 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "workbook_credit_limits_workspace_key" ON "workbook_credit_limits" ("workspace_id") WHERE "user_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "workbook_credit_limits_member_key" ON "workbook_credit_limits" ("workspace_id", "user_id") WHERE "user_id" IS NOT NULL;--> statement-breakpoint
-- The month's workbook spend is added up before every chunk and every charge.
CREATE INDEX IF NOT EXISTS "credit_transactions_workbook_spend_idx" ON "credit_transactions" ("workspace_id", "created_at") WHERE "action" LIKE 'workbook.%';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "credit_transactions_compensates_idx" ON "credit_transactions" ("compensates_id") WHERE "compensates_id" IS NOT NULL;
