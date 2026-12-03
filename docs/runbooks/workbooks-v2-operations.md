# Workbooks V2 operations (WB2-116)

Written for: whoever is on call while Workbooks V2 is rolled out. The release procedure and gates are in `docs/ops/workbooks-v2-release-runbook.md`; this page is what to do when a metric moves.

Who owns these alerts is **not decided** (the field is blank in the release runbook). The metrics below are part of the existing CustomerOps operations report (`apps/api/src/services/cops-ops-metrics.service.ts`). They are logged each reporting cycle as `cops_metric` lines and alert through the same log-based monitors as the other CustomerOps metrics (`docs/ops/gcp-monitoring.md`); nothing new needs applying. The admin page shows them for one workspace; the scheduled report covers all.

| Metric | Warn | Critical | Meaning |
|---|---|---|---|
| `workbook_runs_failed_24h` | 1 | 10 | Runs that ended `failed` |
| `workbook_run_failure_pct_24h` | 10% | 25% | Failed share of runs that finished |
| `workbook_queue_oldest_seconds` | 5 min | 30 min | Oldest run still `queued`: the workers are not picking runs up |
| `workbook_rows_stuck` | 1 | 100 | Rows of a running run waiting on a provider for over 15 minutes |
| `workbook_runs_stalled` | none yet | none yet | Running runs nothing has worked on for over 15 minutes: no worker is picking them up. Runs waiting out a provider's limit are left out |
| `workbook_imports_failed_24h` | 1 | 10 | Imports that ended `failed` |
| `workbook_exports_failed_24h` | 1 | 10 | Exports that ended `failed` in the last 24 hours, however long ago they were asked for |
| `workbook_find_rate_email_pct_24h`, `…_phone_…`, `…_company_…` | none | none | Found ÷ looked up, for information. Compare with the WB2-113 result once it exists; a sudden fall is a provider problem |
| `workbook_reconciliation_open` | none | 1 | Open mismatches in the last nightly credit reconciliation (WB2-111) |
| `workbook_reconciliation_age_seconds` | none yet | none yet | Time since the last recorded reconciliation (platform report only). A reconciliation that stops running leaves the open count looking clean |

Not available as a metric: Redis queue depth and failed BullMQ jobs, grid and API latency, hold counts. Use the queue-age metric above as the proxy for queue lag, the API's request logs and `docs/reports/workbooks-v2-performance.md` for latency, and the reconciliation summary for holds. Adding them needs queue and request instrumentation that does not exist yet.

### Thresholds: not approved

The thresholds in the table came in with #347; **no approval of them is on record.** The two newer metrics report without alerting until someone approves a value. Proposed, with the reason:

| Metric | Proposed warn | Proposed critical | Rationale | Approved by, date |
|---|---|---|---|---|
| `workbook_runs_stalled` | 1 | 10 | The same 15-minute window as stuck rows; a working queue re-claims a run well inside it | |
| `workbook_reconciliation_age_seconds` | 26 h (93600) | 50 h (180000) | The job is daily at 03:15 UTC: two hours' grace, then two missed nights | |

On staging the reconciliation age would cross these every weekend while the server is scheduled off (see below).

### Delivery of alerts

The CustomerOps evaluator worker writes every metric to the log every 10 minutes; `deploy/gcp/terraform/monitoring.tf` turns `critical` (any in 15 minutes), `warn` (three reports in 30 minutes) and a failing report into alerts, to `alert_email` and the in-app webhook. **Not verified on any deployment** (whether Terraform is applied, the Ops Agent installed and a channel set needs Google Cloud access). The "report stopped" alert is off by default, and nothing alerts while the server is stopped.

## Run failures and queue lag

1. Open the workspace's Runs panel or `workbook_runs` (`status = 'failed'`, `error` text): the reason is in words.
2. `INSUFFICIENT_CREDITS` or a limit is the customer's, not a fault. Provider errors across many runs: check the provider's status and the key; the runs can be resumed.
3. Queue age growing with nothing failing: the run workers are down or saturated. Check the worker service and Redis. Do not delete queued runs.
4. Stalled runs: check the run worker and Redis; the run resumes when a worker returns. If workers are healthy, ask engineering.
5. Stuck rows: the worker holding them has probably died. Runs resume on the next pass, and charges are idempotent per cell, so a retry cannot charge twice. If rows stay stuck over an hour, treat as a rollback trigger candidate and ask engineering.

## Import and export failures

The `error` on the import or export row says why (bad file, over a limit, storage, email delivery). A file the customer can fix is theirs to fix. More than a handful in a day with no common cause: check storage and the export email path.

## Find rates

These are expectations for context, not alerts. Wait for real data before setting a threshold.

## Billing mismatch

The seven-clean-day beta gate is counted by `pnpm --filter @skout/api workbooks:reconciliation-gate`; it stays blocked until real holds are checked (`docs/api/workbooks-v2-billing-holds-request.md`).

If `workbook_reconciliation_age_seconds` is past a day, the open count says nothing: find out why the nightly job did not run before trusting it.

`workbook_reconciliation_open` at 1 or more means a charge does not match its run. **Pause new V2 enablement and follow the rollback trigger** in the release runbook. Investigate with the reconciliation run's findings (`docs/reports/workbooks-v2-credit-reconciliation.md`). Nothing is changed automatically: correct with compensating ledger entries, never by editing the ledger.
