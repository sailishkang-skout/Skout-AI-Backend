-- Phase C / R11 (AI-native review §9.2): one table for actions waiting for a person.
CREATE TABLE IF NOT EXISTS "approval_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "kind" text NOT NULL,
  "action_key" text NOT NULL,
  "policy_key" text NOT NULL,
  "requested_by_type" text NOT NULL,
  "requested_by_id" text,
  "decidable_by_user_id" uuid REFERENCES "users"("id") ON DELETE CASCADE,
  "correlation_id" text,
  "payload" jsonb NOT NULL,
  "payload_hash" text NOT NULL,
  "preview" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "rationale" text,
  "policy_decision_id" uuid,
  "required_permission" text,
  "status" text DEFAULT 'pending' NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "decided_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "decided_at" timestamp with time zone,
  "decision_reason" text,
  "result" jsonb,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "approval_requests_workspace_status_idx" ON "approval_requests" ("workspace_id", "status", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "approval_requests_expires_idx" ON "approval_requests" ("status", "expires_at");
--> statement-breakpoint
-- Phase C autonomy levels (§8.2): optional limits per action (daily cap) on the policy row.
ALTER TABLE "automation_policies" ADD COLUMN IF NOT EXISTS "limits" jsonb DEFAULT '{}'::jsonb NOT NULL;
