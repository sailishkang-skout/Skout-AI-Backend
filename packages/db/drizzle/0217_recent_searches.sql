-- Recent prospect searches per user and workspace; re-running one within 10 days is free.
CREATE TABLE IF NOT EXISTS "recent_searches" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "filters_hash" text NOT NULL,
  "filters" jsonb NOT NULL,
  "query_text" text,
  "result_total" integer DEFAULT 0 NOT NULL,
  "run_count" integer DEFAULT 1 NOT NULL,
  "last_run_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_charged_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "recent_searches_user_hash_uidx" ON "recent_searches" ("workspace_id", "user_id", "filters_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recent_searches_user_recent_idx" ON "recent_searches" ("workspace_id", "user_id", "last_run_at" DESC);
