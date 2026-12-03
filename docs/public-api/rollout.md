# Public API rollout (PAPI-117)

Three stages, from PRD §12. Each stage ends when its exit gate is signed by Product and engineering (the feature owner
and Aditya). Turning the API on or off: `PUBLIC_API_ENABLED` (everyone), then the add-on per workspace in CustomerOps.

Status on 2026-12-03: **internal alpha not started.** Nothing below is signed.

## 1. Internal alpha

**Who:** Skout's own workspace, test keys only. **Where:** staging, then production.

Before it starts:

- [ ] `PUBLIC_API_ENABLED=true` on staging, and the add-on on for Skout's workspace only
- [ ] `API_KEY_PEPPER` and `PUBLIC_API_ID_SECRET` set (runbook 3 explains why the second one matters)
- [ ] Alerts applied with `alert_email` and the CustomerOps webhook (`docs/ops/public-api-alerts.md`)

Exit gate:

- [ ] Every endpoint works end to end with test keys and fixtures (`GET /api/public/v1/...` for each path in `openapi/v1.json`)
- [ ] The docs quickstart works as written, run by the feature owner on staging (PAPI-104)
- [ ] Release gates "before private beta" in the task list are all green

| Product | Engineering | Date |
|---|---|---|
| | | |

## 2. Private beta

**Who:** 3 to 5 design-partner customers, live keys, low caps. Each gets the add-on from CustomerOps with:

- a workspace credit cap and a per-key daily cap set low, agreed with the customer
- live access turned on by hand (trials have none by default)
- a named contact at Skout and at the customer

Before it starts:

- [ ] PAPI-115 signed off: security checklist, ZAP scan with no open high or critical findings (`security-review.md`)
- [ ] The customers have accepted the API terms (shown when the add-on is enabled)
- [ ] Everyone on the alert email knows runbooks 1 to 5 (`docs/runbooks/public-api.md`)

Watch daily: the dashboard (error rate, latency, credits per endpoint), the reconciliation result (03:15 UTC), spike
alerts, and support tickets.

Exit gate:

- [ ] Reconciliation clean for 7 days in a row
- [ ] No open high or critical security finding
- [ ] Each beta customer has made a successful call; first-call time noted (PRD §13: median under 10 minutes)
- [ ] Docs match the deployed API (PAPI-101: the spec check in CI passes on main)

| Product | Engineering | Date |
|---|---|---|
| | | |

## 3. General availability

**Who:** every workspace with the add-on.

Before it starts:

- [ ] PAPI-116: the external pen test retest shows no open high or critical findings
- [ ] Every release gate in the task list is green
- [ ] Caps for new workspaces confirmed (defaults, not the beta's hand-set ones)
- [ ] Status page link set (`NEXT_PUBLIC_API_STATUS_URL`), or a decision to launch without one
- [ ] Paging or Slack for alerts, not only email (decided in review: before GA)

| Product | Engineering | Date |
|---|---|---|
| | | |

## Rolling back

- One customer: turn the add-on off for that workspace in CustomerOps, or revoke its keys (runbook 1).
- Everyone: `PUBLIC_API_ENABLED=false`. Keys stay; every call except `/health` gets `not_found` ("The public API is not
  available yet") until it is turned back on.
- Nothing in the database needs undoing. Credits already charged stay charged; correct them as in runbook 4.
