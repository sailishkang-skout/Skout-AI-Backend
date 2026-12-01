-- API add-on approval (changes ADD-2): a workspace can't switch the public API on by itself any more.
-- Any member asks; a workspace Admin approves and accepts the API terms; then Skout ops approve, which
-- enables the add-on. One open request per workspace.
CREATE TABLE IF NOT EXISTS "api_addon_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "status" text NOT NULL,
  "requested_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "requested_at" timestamp with time zone DEFAULT now() NOT NULL,
  "request_note" text,
  "admin_decided_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "admin_decided_at" timestamp with time zone,
  "terms_version" text,
  "ops_decided_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "ops_decided_at" timestamp with time zone,
  "decision_note" text,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "api_addon_requests_status_check" CHECK ("status" IN ('pending_workspace_admin', 'pending_ops', 'approved', 'rejected', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "api_addon_requests_one_open_idx" ON "api_addon_requests" ("workspace_id") WHERE "status" IN ('pending_workspace_admin', 'pending_ops');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "api_addon_requests_status_idx" ON "api_addon_requests" ("status", "requested_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "api_addon_requests_workspace_idx" ON "api_addon_requests" ("workspace_id", "requested_at");
