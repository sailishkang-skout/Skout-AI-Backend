-- R1 (AI-native review F-01/F-02): signals carried no workspace, so GET /signals returned other
-- workspaces' reply snippets and POST /signals wrote into every workspace that shared a prospect.
ALTER TABLE "signals" ADD COLUMN IF NOT EXISTS "workspace_id" uuid REFERENCES "workspaces"("id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "signals_workspace_entity_idx" ON "signals" ("workspace_id", "entity_id", "detected_at");
--> statement-breakpoint
-- Backfill only where exactly one workspace could own the row: it has the prospect/company
-- activated or an inbox thread with that prospect. Ambiguous rows stay NULL and are never read.
WITH candidates AS (
  SELECT s.id AS signal_id, pa.workspace_id
  FROM "signals" s
  JOIN "prospect_activations" pa
    ON (s.entity_type = 'prospect' AND pa.prospect_id = s.entity_id)
    OR (s.entity_type = 'company' AND pa.company_id = s.entity_id)
  WHERE s.workspace_id IS NULL
  UNION
  SELECT s.id, it.workspace_id
  FROM "signals" s
  JOIN "inbox_threads" it ON s.entity_type = 'prospect' AND it.prospect_id = s.entity_id
  WHERE s.workspace_id IS NULL
),
owners AS (
  SELECT signal_id, min(workspace_id::text)::uuid AS workspace_id
  FROM candidates
  GROUP BY signal_id
  HAVING count(DISTINCT workspace_id) = 1
)
UPDATE "signals" s SET workspace_id = o.workspace_id
FROM owners o
WHERE s.id = o.signal_id;
