ALTER TABLE "prospect_scores" ADD COLUMN IF NOT EXISTS "icp_version" integer;--> statement-breakpoint
ALTER TABLE "prospect_scores" ADD COLUMN IF NOT EXISTS "source" text;--> statement-breakpoint
ALTER TABLE "prospect_scores" ADD COLUMN IF NOT EXISTS "dimensions" jsonb;--> statement-breakpoint
ALTER TABLE "prospect_scores" ADD COLUMN IF NOT EXISTS "coverage" real;
