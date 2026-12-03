-- R6 (AI-native review F-07/F-08): skout_events becomes the outbox for SkoutEvents. Events were
-- logged best-effort and enqueued with a 2s timeout that dropped them when Redis was slow.
ALTER TABLE "skout_events" ADD COLUMN IF NOT EXISTS "causation_id" text;
--> statement-breakpoint
ALTER TABLE "skout_events" ADD COLUMN IF NOT EXISTS "actor_type" text;
--> statement-breakpoint
ALTER TABLE "skout_events" ADD COLUMN IF NOT EXISTS "actor_id" text;
--> statement-breakpoint
ALTER TABLE "skout_events" ADD COLUMN IF NOT EXISTS "published_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "skout_events" ADD COLUMN IF NOT EXISTS "publish_attempts" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "skout_events" ADD COLUMN IF NOT EXISTS "next_publish_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
ALTER TABLE "skout_events" ADD COLUMN IF NOT EXISTS "last_publish_error" text;
--> statement-breakpoint
ALTER TABLE "skout_events" ADD COLUMN IF NOT EXISTS "dead_lettered_at" timestamp with time zone;
--> statement-breakpoint
-- History is not replayed: every row written before the outbox existed counts as published.
UPDATE "skout_events" SET "published_at" = "created_at" WHERE "published_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skout_events_unpublished_idx" ON "skout_events" ("next_publish_at")
  WHERE "published_at" IS NULL AND "dead_lettered_at" IS NULL;
