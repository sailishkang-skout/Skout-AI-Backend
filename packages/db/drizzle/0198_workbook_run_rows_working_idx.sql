-- WB2-110: how many rows of a run are being worked on is read every time a browser asks for changes. Without this, each
-- read walked every row still to be done (up to 100,000 a run).
CREATE INDEX IF NOT EXISTS "workbook_run_rows_working_idx" ON "workbook_run_rows" ("run_id") WHERE "status" IN ('calling', 'answered');
