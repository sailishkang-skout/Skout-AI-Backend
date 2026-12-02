# Workbooks V2 exports: staging verification (WB2-090, WB2-091)

**Not run.** Staging is the `hetzner-staging` environment (`.github/workflows/deploy-hetzner.yml`): it deploys on every push to `develop`, runs Redis beside the application and keeps exports in a Google Cloud Storage bucket reached through its S3-compatible API (`deploy/gcp/terraform/main.tf`). The VM is stopped outside working hours. Do not use a customer workspace.

## Needed
Approval to create test data and run one erasure there; two test workspaces; two people in workspace A and one in B; their tokens; inboxes for A; read access to the exports bucket and its settings.

## Storage: check first
- **Soft delete.** The Terraform bucket sets no soft-delete policy, and Cloud Storage turns it on by default for new buckets, keeping deleted objects for 7 days. Check with `gcloud storage buckets describe gs://<project>-staging-exports`. While it is on, a deleted export cannot be read, but someone with storage permission can restore it, and [Google documents no way to remove it early](https://docs.cloud.google.com/storage/docs/soft-delete). To stop it for new deletions: `gcloud storage buckets update --clear-soft-delete gs://<bucket>` and the matching Terraform setting. Objects already soft-deleted stay until their time ends. This changes retention, so it needs a decision; it is not changed here.
- **Versioning.** The Terraform bucket does not enable it, and a plain delete then removes the object. Keep it off: the XML API documents deleting one version by `generation`, not by the S3 `versionId` the application sends. The application reports a failure if a version is still listed after deletion, but that has not been tried against Cloud Storage.
- **Listing.** The application lists versions after every delete (`?versions&prefix=`). Whether Cloud Storage answers the S3 SDK in a form it reads is not verified; if it answers with an error, erasures and the clean-up sweep will report failures after the object itself has been deleted.

## Steps
1. Run the script. It uses invented data only.
   ```
   I_AM_NOT_USING_PRODUCTION=yes API_URL=https://<staging api> TOKEN_A=... TOKEN_B=... TOKEN_COLLEAGUE=... \
     LARGE_ROWS=100000 KEEP_WORKBOOKS=1 node scripts/verify/workbooks-v2-exports-staging.mjs
   ```
2. **Email:** TOKEN_A's inbox has one "Your export is ready" message per large export that was not cancelled; its link opens the app, asks for sign-in, and downloads. The link alone downloads nothing signed out.
3. **Bucket:** for the two export ids the script prints, `gcloud storage ls --all-versions gs://<exports bucket>/workbook-exports/<workspace>/<id>.csv` shows nothing for the erased one and exactly one object for a kept one. Add `--soft-deleted` (without `--all-versions`) to see what soft delete still holds.
4. **Application errors:** the API and worker logs show no storage error from an export, an erasure or the sweep. The storage key needs permission to list, write and delete objects.
5. **Worker restart:** start a large export, restart the API container while it is preparing, and confirm one file, one email and one notification within a few minutes.
6. **Expiry:** set the kept export's `created_at` eight days back in the test database; within 10 minutes the download answers 410 and step 3 shows no object for it.
7. **Spreadsheets:** open `workbooks-v2-injection-probe.csv` (written to `OUT_DIR`) in Microsoft Excel on Windows and on macOS, by double-click and through Data > From Text/CSV, and in Google Sheets through File > Import. No cell may compute; check a semicolon-locale Excel too.
8. Delete the test workbooks.
