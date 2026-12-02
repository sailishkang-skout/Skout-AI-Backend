-- A deal in a closed stage is won or lost. Stage moves on the CRM board used to leave its status as it
-- was ("open", or the old value "closed"), so closed deals were counted as open pipeline. Only deals in
-- closed stages are changed, and each change is written to audit_logs.
WITH misaligned AS (
  SELECT d."id", d."workspace_id", d."status" AS old_status,
         CASE WHEN s."is_closed_won" THEN 'won' ELSE 'lost' END AS new_status
  FROM "deals" d JOIN "pipeline_stages" s ON s."id" = d."stage_id"
  WHERE (s."is_closed_won" OR s."is_closed_lost")
    AND d."status" IS DISTINCT FROM CASE WHEN s."is_closed_won" THEN 'won' ELSE 'lost' END
), changed AS (
  UPDATE "deals" d SET "status" = m.new_status FROM misaligned m WHERE d."id" = m."id"
  RETURNING d."id", d."workspace_id", m.old_status, m.new_status
)
INSERT INTO "audit_logs" ("workspace_id", "actor_type", "action", "entity_type", "entity_id", "before_state", "after_state", "reason", "source_channel")
SELECT "workspace_id", 'system', 'deal.status_aligned', 'deal', "id",
       jsonb_build_object('status', old_status), jsonb_build_object('status', new_status),
       'Deal was in a closed stage with a different status', 'system'
FROM changed;
