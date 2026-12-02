-- WB2-111: each nightly reconciliation run keeps its summary: totals, and findings that are new, still open or resolved.
ALTER TABLE "credit_reconciliation_runs" ADD COLUMN IF NOT EXISTS "summary" jsonb;
