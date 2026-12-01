-- PAPI-092 (OPS-3): Skout ops can suspend a customer's API key (reversible) as well as revoke it.
-- A suspended key is refused with key_suspended until ops lift the suspension. Additive, nullable.
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "suspended_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "suspended_reason" text;
--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "suspended_by" uuid REFERENCES "users"("id") ON DELETE SET NULL;
