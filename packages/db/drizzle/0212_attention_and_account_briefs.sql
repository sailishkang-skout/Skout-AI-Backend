-- Phase D (AI-native review §14): N2 attention queue and N4 account briefs.
CREATE TABLE IF NOT EXISTS "attention_items" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "assignee_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "entity_type" text NOT NULL,
  "entity_id" text NOT NULL,
  "title" text NOT NULL,
  "reason_code" text NOT NULL,
  "detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "score" integer NOT NULL,
  "source_event_id" text,
  "dedupe_key" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "snoozed_until" timestamp with time zone,
  "resolved_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "resolved_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "attention_items_open_dedupe_uidx" ON "attention_items" ("workspace_id", "dedupe_key") WHERE "status" in ('open', 'snoozed');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "attention_items_workspace_status_score_idx" ON "attention_items" ("workspace_id", "status", "score");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "account_briefs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "brief" jsonb NOT NULL,
  "source_hash" text NOT NULL,
  "model" text,
  "generated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "account_briefs_workspace_company_uidx" ON "account_briefs" ("workspace_id", "company_id");
