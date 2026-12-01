-- WB2-044: a run keeps the provider order it was given when it started, so later changes don't move it. Server only.
ALTER TABLE "workbook_runs" ADD COLUMN IF NOT EXISTS "provider_plan" jsonb;
