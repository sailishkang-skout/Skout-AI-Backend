-- R3 (AI-native review F-04): ai.draft_auto_approve is now enforced when a draft is created. Keep
-- the behaviour of workspaces that already turned auto-approve on by recording the key as "auto".
-- A workspace that set the key explicitly keeps its own choice.
INSERT INTO "automation_policies" ("workspace_id", "action_key", "mode", "updated_by", "updated_at")
SELECT s."workspace_id", 'ai.draft_auto_approve', 'auto', s."updated_by", now()
FROM "draft_auto_approve_settings" s
WHERE s."enabled" = true
ON CONFLICT ("workspace_id", "action_key") DO NOTHING;
