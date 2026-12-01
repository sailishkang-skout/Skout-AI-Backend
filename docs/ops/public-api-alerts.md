# Public API metrics and alerts (PAPI-114)

Every 5 minutes `public-api-metrics.worker.ts` writes one log line per endpoint (`papi_metric`) from `api_request_log`:
requests, 4xx, 5xx, error rate, latency p50/p95/p99 and credits charged. The endpoint is the route pattern, and `ALL` is
the whole API. Lines carry no key, email, IP or customer data.

Dashboard and alerts are in `deploy/gcp/terraform/monitoring-public-api.tf`. **They are not applied yet**, and nothing was
created in a live account. Apply them as in `docs/ops/gcp-monitoring.md`.

| Alert | When | What to do |
|---|---|---|
| `error_rate` | Over 2% of requests to an endpoint, or to the whole API, were 5xx in a 5-minute window, with at least 20 requests | Find the endpoint in the log line. Check recent deploys, the database, Redis and data providers |
| `reconciliation_mismatch` | The nightly run (03:15 UTC) found a wallet, hold, charge or key that disagrees | Read `problem` and `workspace_id` in the line. Correct with a credit adjustment, never by editing rows (`docs/runbooks/public-api.md`, runbook 4) |
| `spike` | A key is over 5 times its 7-day average (checked hourly) | Review it in CustomerOps, Access, API abuse. Suspend the key if it looks like abuse |

Choices to confirm:

- Only 5xx counts as an error. A customer sending bad requests must not page anyone.
- The 20-request minimum is ours, not the PRD's: without it, one failure at night would be over 2%.
- The spike alert repeats each hour while the key stays over the limit. The in-app notice is once per key per day.
- Who receives these alerts: the channels in `monitoring.tf`. Confirm them before beta.

The 5-minute numbers come from the database, so they need the worker and Redis. If they stop, the dashboard goes empty.
