-- The default pipeline no longer has "Commercial" and "Contracting". Their deals move to the nearest
-- remaining stage (Commercial to Demo, Contracting to Payment/Procurement); status, amount and dates
-- are untouched. Only pipelines that have both destination stages are changed.
-- migration-safety: deletes two pipeline stages after moving every deal off them. Each move is written
-- to audit_logs (action "stage.removed", before_state holds the old stage), so it can be undone.
LOCK TABLE "deals", "pipeline_stages" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TEMP TABLE "_removed_stages" ON COMMIT DROP AS
SELECT o."id" AS old_id, o."name" AS old_name, o."probability" AS old_probability,
       n."id" AS new_id, n."name" AS new_name, n."probability" AS new_probability, o."pipeline_id"
FROM "pipeline_stages" o
JOIN LATERAL (
  SELECT x."id", x."name", x."probability" FROM "pipeline_stages" x
  WHERE x."pipeline_id" = o."pipeline_id"
    AND x."name" = CASE o."name" WHEN 'Commercial' THEN 'Demo' ELSE 'Payment/Procurement' END
    AND NOT x."is_closed_won" AND NOT x."is_closed_lost"
  ORDER BY x."order_index" LIMIT 1
) n ON true
WHERE o."name" IN ('Commercial', 'Contracting') AND NOT o."is_closed_won" AND NOT o."is_closed_lost"
  AND (SELECT count(DISTINCT y."name") FROM "pipeline_stages" y
       WHERE y."pipeline_id" = o."pipeline_id" AND y."name" IN ('Demo', 'Payment/Procurement')
         AND NOT y."is_closed_won" AND NOT y."is_closed_lost") = 2;
--> statement-breakpoint
INSERT INTO "audit_logs" ("workspace_id", "actor_type", "action", "entity_type", "entity_id", "before_state", "after_state", "reason", "source_channel")
SELECT d."workspace_id", 'system', 'stage.removed', 'deal', d."id",
       jsonb_build_object('stage_id', r.old_id, 'stage_name', r.old_name, 'probability', d."probability"),
       jsonb_build_object('stage_id', r.new_id, 'stage_name', r.new_name),
       'Commercial and Contracting were removed from the default pipeline', 'system'
FROM "deals" d JOIN "_removed_stages" r ON r.old_id = d."stage_id";
--> statement-breakpoint
-- A probability the rep set by hand is kept; one that came from the old stage follows the new stage.
UPDATE "deals" d SET "stage_id" = r.new_id,
  "probability" = CASE WHEN d."probability" = r.old_probability THEN r.new_probability ELSE d."probability" END
FROM "_removed_stages" r WHERE d."stage_id" = r.old_id;
--> statement-breakpoint
DELETE FROM "pipeline_stages" s USING "_removed_stages" r WHERE s."id" = r.old_id;
