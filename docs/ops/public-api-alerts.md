# Public API metrics and alerts (PAPI-114)

Every 5 minutes `public-api-metrics.worker.ts` writes one log line per endpoint (`papi_metric`) from `api_request_log`:
requests, 4xx, 5xx, error rate, latency p50/p95/p99 and credits charged. The endpoint is the route pattern, and `ALL` is
the whole API. Lines carry no key, email, IP or customer data.

Dashboard and alerts are in `deploy/gcp/terraform/monitoring-public-api.tf`. **They are not applied yet**, and nothing was
created in a live account. Apply them as in `docs/ops/gcp-monitoring.md`.

| Alert | When | What to do |
|---|---|---|
| `error_rate` | Over 2% of requests to an endpoint, or to the whole API, were 5xx in a 5-minute window, with at least 20 requests | Find the endpoint in the log line. Check recent deploys, the database, Redis and data providers |
| `reconciliation_mismatch` | The nightly run (03:15 UTC, or made up later that day if the server was off) found a wallet, hold, charge or key that disagrees | Read `problem` and `workspace_id` in the line. Correct with a credit adjustment, never by editing rows (`docs/runbooks/public-api.md`, runbook 4) |
| `spike` | A key is over 5 times its 7-day average (checked hourly) | Review it in CustomerOps, Access, API abuse. Suspend the key if it looks like abuse |

Choices to confirm:

- Only 5xx counts as an error. A customer sending bad requests must not page anyone.
- The 20-request minimum is ours, not the PRD's: without it, one failure at night would be over 2%.
- The spike alert repeats each hour while the key stays over the limit. The in-app notice is once per key per day.
- Who receives these alerts: decided in review (2026-12-02). Email, plus the existing CustomerOps webhook. Slack or
  paging before GA. For now the email goes to one address Aditya chose (2026-12-03); it moves to a shared address
  later. Aditya applies the Terraform.

To apply (Aditya applies; never commit the values):

```sh
export TF_VAR_alert_email="<shared address>"
export TF_VAR_ops_alert_webhook_secret="<same as OPS_ALERT_WEBHOOK_SECRET in the API env>"
terraform plan    # check it adds the papi_* log metrics, the papi alert policies and the Public API dashboard
terraform apply
```

Both channels go to every alert policy (`local.channels` in `monitoring.tf`). With neither set, the metrics and dashboard
are created but no alert policy.

The 5-minute numbers come from the database, so they need the worker and Redis. If they stop, the dashboard goes empty.
