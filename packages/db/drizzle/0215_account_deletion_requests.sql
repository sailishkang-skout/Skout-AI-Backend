-- Account deletion: one row per request. Owners go to COPS review; non-owners are erased immediately (no row needed).
CREATE TABLE IF NOT EXISTS "account_deletion_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "requester_email" text NOT NULL,
  "kind" text NOT NULL,
  "status" text DEFAULT 'pending_review' NOT NULL,
  "reason" text,
  "owned_workspaces" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "plan" jsonb,
  "timing" text,
  "decided_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "decided_at" timestamp with time zone,
  "decision_note" text,
  "execute_after" timestamp with time zone,
  "completed_at" timestamp with time zone,
  "cancelled_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "account_deletion_requests_status_execute_idx" ON "account_deletion_requests" ("status", "execute_after");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "account_deletion_requests_open_uidx" ON "account_deletion_requests" ("user_id") WHERE "status" IN ('pending_review', 'approved', 'needs_review');
--> statement-breakpoint
-- accounts:delete lets COPS staff review and execute account deletions. Owner and admin carry every catalog
-- permission (backfill-rbac.ts); the CS role does not get it. It only matters in the internal Skout
-- workspace: every COPS route also requires ops:access there.
INSERT INTO "permissions" ("key", "description", "category")
VALUES ('accounts:delete', 'Review and execute account deletion requests and transfer workspace ownership (Skout staff).', 'ops')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "role_permissions" ("role_id", "permission_key")
SELECT "id", 'accounts:delete' FROM "roles" WHERE "workspace_id" IS NULL AND "key" IN ('owner', 'admin')
ON CONFLICT DO NOTHING;
