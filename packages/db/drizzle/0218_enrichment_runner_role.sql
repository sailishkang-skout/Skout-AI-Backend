-- WB2-014 (PRD WB-2): "Members with the enrichment.run permission can run columns; others can edit cells and
-- formulas but not spend credits." Until now only Owner and Admin carried it (migration 0178), so a workspace had no
-- way to let one member run columns without making them an admin. This adds a system role holding that permission
-- alone, which an Owner or Admin grants per member, the same shape as the ops_access role.
--
-- System roles (workspace_id IS NULL) have no unique key — roles_workspace_name_uidx covers only a workspace's own —
-- so this is written as an existence check, not ON CONFLICT, and inserts nothing on a second run.
INSERT INTO "roles" ("workspace_id", "key", "name", "description", "is_system")
SELECT NULL, 'enrichment_runner', 'Can run enrichment', 'Run workbook columns and push workbook data to a CRM. Spends Data Credits.', true
WHERE NOT EXISTS (SELECT 1 FROM "roles" WHERE "workspace_id" IS NULL AND "key" = 'enrichment_runner');
--> statement-breakpoint
INSERT INTO "role_permissions" ("role_id", "permission_key")
SELECT "id", 'enrichment.run' FROM "roles" WHERE "workspace_id" IS NULL AND "key" = 'enrichment_runner'
ON CONFLICT DO NOTHING;
