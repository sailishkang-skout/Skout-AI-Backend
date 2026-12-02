# Verifying saved views, the deleted list and paste undo on a test deployment (WB2-070 to WB2-072)

For: whoever has access to an approved staging or test deployment.

**State on 2 December 2026: not run on any deployment.** No approved staging or test deployment, or accounts on one, were available. `docs/ops/skoutdev-is-production.md` says SkoutDev is production: do not use it for this.

## Before

1. Deploy backend #338 (and what it is stacked on) and the frontend to the test environment.
2. Two test workspaces, A and B, with Workbooks V2 switched on for both (`docs/ops/workbooks-v2-flag.md`). No customer data.
3. An editor in A, an editor in B, and in A someone whose role has `enrichment:read` only. Get an access token for each.

## Run

1. `I_AM_NOT_USING_PRODUCTION=yes API_URL=… TOKEN_A=… TOKEN_B=… TOKEN_VIEWER=… node scripts/verify/workbooks-v2-views-staging.mjs`. Every line must say PASS. It creates one workbook in A and deletes it.
2. In the web app as the editor in A: create a view with a filter, a sort and a hidden column; reload; rename it; delete it. Paste a block of rows and press Ctrl+Z (⌘Z): the pasted rows go and no other.
3. As the viewer: views can be chosen; saving, renaming, deleting and pasting are not offered. The Recently deleted tab is not shown.
4. The 30-day boundary, with database access to the test environment only, on a workbook made for this: delete it, then
   `update workbooks set deleted_at = now() - interval '30 days' + interval '5 minutes' where id = '<id>';` it is listed;
   `update workbooks set deleted_at = now() - interval '30 days' - interval '5 minutes' where id = '<id>';` it is not listed and Restore answers 410.
5. Record below: date, environment, commit, who, result.

| Date | Environment | Backend / frontend commit | By | Script | Manual steps | 30-day boundary |
|---|---|---|---|---|---|---|
| | | | | | | |
