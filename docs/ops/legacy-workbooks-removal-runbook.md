# Removing the old workbooks: runbook (WB2-102, MIG-4)

Written for: the release owner and the engineer who would carry out the removal.

**Nothing here has been run, and no removal code exists.** Do not start until every item under "Before" is filled in.

## Conditions (all of them)
1. `WORKBOOKS_V2_GA_DATE` is set in the deployed API and has been reached.
2. Every old workbook is converted (see `docs/api/workbooks-v2-legacy.md` for what counts), **or** six calendar months have passed since GA.
3. An approval is on record for that GA date.

MIG-4 as written needs only 1 and 2. The recorded approval is an added safeguard.

**The six-month route removes unconverted workbooks too.** Check the `unconverted` count and tell the affected customers first.

## Setting the GA date
At GA only: synthesise the infrastructure with `-c workbooksV2GaDate=YYYY-MM-DD`. A value that is not a date stops the synth. For the current staging/Google Cloud deployment, the service environment is rebuilt from that synth (`deploy/hetzner/scripts/config-from-synth.mjs`) and published with `publish-env-secrets.sh`; setting `WORKBOOKS_V2_GA_DATE` in the API's environment file directly has the same effect. This path has not been exercised against a deployment.

## Before
| Item | Who | Evidence |
|---|---|---|
| Retention periods below approved by the data owner and legal | | |
| Customers with old workbooks told, with the date access ends | | |
| `legacy-workbooks:retirement` output attached (eligible, counts) | | |
| Approval recorded: `pnpm --filter @skout/api legacy-workbooks:retirement -- --approve "<name>"` | | |
| Exports or conversions of everything that must stay readable | | |
| Backup taken **and restored once into a scratch database** | | |

## Retention: proposed, not approved
No retention period for archived workbooks or their backups exists today. Proposal for decision:
- Keep the old tables, readable in the archive, until the conditions above are met. No time-based deletion before then.
- Take one dump of the four tables at removal; keep it 90 days, access limited to named operators, then delete it.
- If it is ever restored, apply every erasure completed since it was taken before anyone can read it.

Current backups: the staging database on Google Cloud has automated backups off (`deploy/gcp/terraform/variables.tf`, `db_backups`). `scripts/rds-snapshot.sh` is for AWS, which is shut off. Where production is backed up is not defined in this repository.

## Backup
```
pg_dump "$DATABASE_URL" --data-only --format=custom \
  --table=enrichment_workbooks --table=enrichment_workbook_runs \
  --table=workbook_column_definitions --table=workbook_column_values --file=legacy-workbooks.dump
```
Also take a full snapshot with the database provider. Record row counts of the four tables, and of `enrichment_jobs`, `enrichment_results` and `workbook_legacy_conversions`.

## What a removal change would touch
Two releases: first code, then tables.

**Release 1: code**
- Call `assertRetirementApproved` in the change's own pre-deploy step; stop if it throws.
- Remove: `routes/workbook.routes.ts`, `routes/workbook-column.routes.ts`, `routes/legacy-workbook-read-only.ts`, their registration in `routes/index.ts`; `services/workbook.service.ts`, `workbook-run.service.ts`, `workbook-run.runner.ts`, `workbook-column.service.ts`, `workbook-column-compute.service.ts`, `workbook-column-template.ts`; the `start_enrichment_run` tool in `ai-workspace-tools.service.ts`.
- **Edit, do not delete:** `workers/workbook-run.queue.ts` and `workers/workbook-run.worker.ts` also serve V2 runs.
- **Edit in the same change, or erasure breaks:** `services/workbook-erasure.service.ts` queries the old tables (`erasureSubject`, `eraseFromLegacyWorkbooks`).
- Archive and conversion end with the tables: `routes/workbook-v2-archive.routes.ts`, `services/legacy-workbook-{access,archive,conversion,data,mapping,audit}.ts`, `workers/legacy-workbook-conversion.*`, `services/workbooks-v2-switch.ts`.
- Drain, then delete from Redis: the old-workbook jobs of the `skout-workbook-run` queue, and the `skout-legacy-workbook-conversion` queue.
- Frontend: `app/(dashboard)/enrichment/workbooks/`, `components/workbooks-v2/list/archived-tab.tsx` and its tab, `lib/workbooks.ts`, `lib/workbook-columns.ts`, `lib/workbooks-v2-archive.ts`, the "Workbooks" navigation entry.

**Release 2: tables**, after release 1 has run for at least a week with no errors. Drop in order: `workbook_column_values`, `workbook_column_definitions`, `enrichment_workbook_runs`, `enrichment_workbooks`. Keep `workbook_legacy_conversions`, `workbooks.archived_source_id`, and every shared table.

## Verify
- Old routes answer 404; V2 runs, imports, exports and a data subject erasure work.
- Row counts of the shared tables and of `workbook_legacy_conversions` are unchanged.
- Converted workbooks open with the same row counts.

## Roll back
- Release 1: redeploy the previous image. The tables are untouched.
- Release 2: restore the four tables from the dump (`pg_restore --data-only` after re-creating them from migrations), apply later erasures, then redeploy the previous image.
