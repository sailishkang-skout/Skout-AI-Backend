-- R8 (AI-native review F-14): metering for every LLM call made through the gateway.
CREATE TABLE IF NOT EXISTS "llm_calls" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "purpose" text NOT NULL,
  "model" text NOT NULL,
  "prompt_tokens" integer DEFAULT 0 NOT NULL,
  "completion_tokens" integer DEFAULT 0 NOT NULL,
  "cost_usd" numeric(12, 6) DEFAULT '0' NOT NULL,
  "latency_ms" integer DEFAULT 0 NOT NULL,
  "status" text NOT NULL,
  "error_type" text,
  "correlation_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "llm_calls_workspace_created_idx" ON "llm_calls" ("workspace_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "llm_calls_purpose_created_idx" ON "llm_calls" ("purpose", "created_at");
