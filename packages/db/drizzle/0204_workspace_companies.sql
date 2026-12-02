CREATE TABLE IF NOT EXISTS "workspace_companies" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "company_id" text NOT NULL,
  "domain" text NOT NULL,
  "name" text NOT NULL,
  "details" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "workspace_companies_workspace_company_unique" UNIQUE ("workspace_id", "company_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workspace_companies_workspace_name_idx" ON "workspace_companies" ("workspace_id", lower("name"));
