-- WB2-030 (Workbooks PRD RUN-7): workbook runs hold credits in the shared reservation table.
-- A workbook hold has no public API key, is charged in parts (one found cell at a time) and lives as long as its run.
-- Existing public API holds keep their meaning: source 'api', a key, nothing charged until their one commit.
-- migration-safety: only relaxes NOT NULL on credit_holds.api_key_id; a new check still requires it for API holds.
-- Existing rows satisfy every new constraint through the column defaults.
ALTER TABLE "credit_holds" ADD COLUMN IF NOT EXISTS "source" text DEFAULT 'api' NOT NULL;
--> statement-breakpoint
ALTER TABLE "credit_holds" ADD COLUMN IF NOT EXISTS "run_id" uuid;
--> statement-breakpoint
ALTER TABLE "credit_holds" ADD COLUMN IF NOT EXISTS "chunk" integer;
--> statement-breakpoint
ALTER TABLE "credit_holds" ADD COLUMN IF NOT EXISTS "user_id" uuid;
--> statement-breakpoint
ALTER TABLE "credit_holds" ADD COLUMN IF NOT EXISTS "charged" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "credit_holds" ALTER COLUMN "api_key_id" DROP NOT NULL;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "credit_holds" ADD CONSTRAINT "credit_holds_source_check" CHECK (
    ("source" = 'api' AND "api_key_id" IS NOT NULL) OR ("source" = 'workbook' AND "api_key_id" IS NULL AND "run_id" IS NOT NULL AND "chunk" IS NOT NULL)
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "credit_holds" ADD CONSTRAINT "credit_holds_charged_check" CHECK ("charged" >= 0 AND "charged" <= "amount");
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "credit_holds_run_idx" ON "credit_holds" ("run_id") WHERE "run_id" IS NOT NULL;
