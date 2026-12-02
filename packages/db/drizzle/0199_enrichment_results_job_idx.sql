-- Enrichment results are always read by job (job detail, the jobs list) and cascade with it, but the
-- job column had no index, so each lookup scanned the whole table.
CREATE INDEX IF NOT EXISTS "enrichment_results_job_idx" ON "enrichment_results" ("enrichment_job_id");
