# Workbooks V2 exports: staging verification (WB2-090, WB2-091)

**Not run: there is no approved staging deployment.** SkoutDev is production (`docs/ops/skoutdev-is-production.md`); do not use it, or any customer workspace.

## Needed
A deployed test environment with its own database, Redis, a **versioned** exports bucket and a working mail provider; two test workspaces; two people in workspace A and one in B; read access to the bucket.

## Steps
1. Run the script. It uses invented data only.
   ```
   I_AM_NOT_USING_PRODUCTION=yes API_URL=https://<staging api> TOKEN_A=... TOKEN_B=... TOKEN_COLLEAGUE=... \
     LARGE_ROWS=100000 KEEP_WORKBOOKS=1 node scripts/verify/workbooks-v2-exports-staging.mjs
   ```
2. **Email:** TOKEN_A's inbox has one "Your export is ready" message per large export that was not cancelled; its link opens the app, asks for sign-in, and downloads. The link alone downloads nothing signed out.
3. **Bucket:** for the two export ids the script prints, `aws s3api list-object-versions --bucket <exports bucket> --prefix workbook-exports/<workspace>/<id>.csv` shows no version and no delete marker. A kept export has exactly one version.
4. **Permissions on the bucket:** the API's role can `ListBucketVersions` and `DeleteObjectVersion` (step 3 fails otherwise, and erasures report an error).
5. **Worker restart:** start a large export, restart the API task while it is preparing, and confirm one file, one email and one notification within a few minutes.
6. **Expiry:** set the kept export's `created_at` eight days back in the test database; within 10 minutes the download answers 410 and step 3 shows nothing for it.
7. **Spreadsheets:** open `workbooks-v2-injection-probe.csv` (written to `OUT_DIR`) in Microsoft Excel on Windows and on macOS, by double-click and through Data > From Text/CSV, and in Google Sheets through File > Import. No cell may compute; check a semicolon-locale Excel too.
8. Delete the test workbooks.
