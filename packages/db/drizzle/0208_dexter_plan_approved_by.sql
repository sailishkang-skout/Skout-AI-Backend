-- R5 (AI-native review F-06): record who approved a Dexter plan.
ALTER TABLE "dexter_plans" ADD COLUMN IF NOT EXISTS "approved_by" uuid REFERENCES "users"("id") ON DELETE SET NULL;
