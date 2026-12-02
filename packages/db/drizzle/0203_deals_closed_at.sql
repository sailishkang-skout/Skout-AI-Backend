-- When a deal was won or lost. close_date is the expected date, and updated_at moves on any edit, so
-- neither says when a deal closed. A trigger keeps it, because several services write deals.status.
ALTER TABLE "deals" ADD COLUMN IF NOT EXISTS "closed_at" timestamp with time zone;
--> statement-breakpoint
-- Existing closed deals: the last recorded stage change, or the last edit when none was recorded.
UPDATE "deals" d SET "closed_at" = COALESCE(
  (SELECT max(a."occurred_at") FROM "activities" a
   WHERE a."workspace_id" = d."workspace_id" AND a."entity_type" = 'deal' AND a."entity_id" = d."id" AND a."activity_type" = 'stage_change'),
  d."updated_at")
WHERE d."status" IN ('won', 'lost') AND d."closed_at" IS NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION deals_set_closed_at() RETURNS trigger AS $$
BEGIN
  IF NEW.status NOT IN ('won', 'lost') THEN
    NEW.closed_at := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    NEW.closed_at := COALESCE(NEW.closed_at, now());
  ELSIF OLD.status IS DISTINCT FROM NEW.status THEN
    NEW.closed_at := now();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS deals_set_closed_at ON "deals";
--> statement-breakpoint
CREATE TRIGGER deals_set_closed_at BEFORE INSERT OR UPDATE OF "status" ON "deals"
FOR EACH ROW EXECUTE FUNCTION deals_set_closed_at();
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deals_workspace_closed_at_idx" ON "deals" ("workspace_id", "closed_at") WHERE "closed_at" IS NOT NULL AND "deleted_at" IS NULL;
