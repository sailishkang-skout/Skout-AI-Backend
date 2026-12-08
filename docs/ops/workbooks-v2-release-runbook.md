# Workbooks V2 release runbook (WB2-116)

Written for: the release owner, the engineers who enable workspaces, and whoever signs off each stage.

**Nothing in this document records that a stage has happened.** Every approval, date and result below is blank until a named person fills it in with evidence. The code and documents that ship with it do not enable V2 for anyone.

## Where things stand (3 December 2026)

**Rollout decision: BLOCKED.** Evidence: [`../reports/workbooks-v2-116-release-readiness.md`](../reports/workbooks-v2-116-release-readiness.md). Nothing is enabled by this document or the code that ships with it.

| Stage | Decision | Why |
|---|---|---|
| Internal | **Blocked** | Runs that use Data Credits cannot start on the only deployed environment (B8); the 100k exit gate is not met (B6) |
| Beta | **Blocked** | B2, B3, B5, B6, B8 not met; PRD exit gates (G1 to G3) not met |
| GA | **Blocked** | G1 to G5 not met |

**Do not enable a customer workspace while production runs are unavailable (B8).** `www.skoutai.io/app` is served by the staging server, so a workspace there is a customer-reachable one.

| Decision | Approved by | Date |
|---|---|---|
| Internal: approved / blocked / not yet evaluated: **blocked** (engineering assessment, not an approval) | | |
| Beta: **blocked** | | |
| GA: **blocked** | | |

## How access works

**Superseded in part by the open beta** (`docs/ops/workbooks-v2-flag.md`): the code now gives V2 to every workspace unless blocked. The gates below are unchanged, and none of them is recorded here as met by that.

- Switch: entitlement `feature.workbooks_v2`, one workspace at a time. **Off unless a row says `true`.** Details: `docs/ops/workbooks-v2-flag.md`.
- Turn on or off (COPS write permission and an `Idempotency-Key`; audited as `access.features_changed`):

  ```
  PUT /api/v1/cops/workspaces/:workspaceId/features
  { "features": { "workbooks_v2": true } }      # false to switch off
  ```

- In production, switching on is refused (409) for a workspace that has old workbooks, while new runs cannot start there (B8). `accept_old_workbooks_read_only: true` overrides it: for test workspaces only.
- Effect: that process at once, others within 30 seconds. Customers cannot grant it to themselves; approving an early-access request never turns it on.
- Off means: `/api/v1/workbooks-v2/*` answers `403 feature_disabled` (archive and conversion included), the inbound webhook is refused, the sidebar entry is hidden, and the existing Workbooks are writable again. Off deletes nothing: switching back on shows the same workbooks.
- A working run **pauses at once**: no further row is started or charged (needs the WB2-116 change; before it, up to 100 more rows of each working run were charged). Answers already received are kept and charged only if a person resumes the run after switching on. Switching on starts nothing.
- Tried locally on 3 December 2026 with two workspaces (36 of 36 checks); **not tried on a deployment**.
- Allowlist (who has it now):

  ```sql
  select w.id, w.name, e.updated_at from entitlements e join workspaces w on w.id = e.workspace_id
  where e.key = 'feature.workbooks_v2' and e.value = 'true'::jsonb order by e.updated_at;
  ```

## Release gates and evidence

Do not change a status without the evidence, and never because a related pull request merged. "Owner" names a person only where a document or the code already does; the rest is blank for the release owner to fill.

### Before Beta: every gate must pass

| # | Gate | Status | Evidence (date) | Owner | Signed off |
|---|---|---|---|---|---|
| B1 | Tenant isolation suite green (WB2-015) | **Met** in tests and locally | 904 isolation tests; live: another workspace gets 404 (3 Dec) | | |
| B2 | No Skout-managed provider names reach the browser (WB2-045) | **Not met** | no name on screen or in any API response or download; but a browser on the workbook list and archive tab downloads the old Enrichment page's script, which names six managed providers (3 Dec) | | |
| B3 | No double charges, including after worker crashes | **Not met for release.** Passes on the shared holds locally, worker processes killed mid-run included; not verified on an approved production-like environment, billing review pending | engine tests; `data/wb2-billing-integration.json` (3 Dec) | SahilPreet (shared billing) | |
| B4 | Misses, errors, skips and reuse cost zero | **Met** in tests and locally | engine tests; live: 0 charged for 60 misses, 30 errors, a run finding nothing (3 Dec) | | |
| B5 | Preview maximum equals the amount reserved | **Not met for release.** The blocks a run reserves add up to the preview maximum, and a reservation past it is refused, locally. Reserved block by block (RUN-7), not all at confirm | same (3 Dec) | SahilPreet; interface review Sahil Sawal (pending) | |
| B6 | 100k grid, import and export meet PRD targets | **Not met** | one 2-CPU run met the five latency targets, others did not: with an import running, window 342, search 1,863, largest 2,131 ms; 8 CPUs largest 1,907; export-start meaning undecided; 60 FPS scrolling met on a fast laptop, one user (3 Dec) | | |
| B7 | Formula sandbox and CSV injection protections tested | **Met** | findings, export and formula tests (3 Dec) | | |
| B8 | Enrichment runs possible in production | **Not met** | `RUNS_UNAVAILABLE`: shared holds are built; `WORKBOOK_CREDIT_HOLDS` is not set, awaiting billing approval (3 Dec) | SahilPreet | |

### Before GA: every gate must pass (G1 to G3 are the PRD's Beta exit gates)

| # | Gate | Status | Evidence (date) | Owner | Signed off |
|---|---|---|---|---|---|
| G1 | Nightly reconciliation clean for 7 consecutive beta days | **Not met, not started** | stand-in holds don't count; on the configured server schedule the 03:15 run falls while the server is off; the worker now makes it up when it starts on a working day, but weekends stay missing (3 Dec) | | |
| G2 | New waterfall find rate at least the old one, per field | **Not met** | no real comparison (WB2-113) | | |
| G3 | 4 of 5 new users finish unaided within 5 minutes | **Not met** | 0 of 5 sessions (WB2-114) | | |
| G4 | No open high or critical security finding | **Not met** without a decision | review findings: none open High or Critical; dependency audit: frontend 3 critical and 9 high, backend 6 high; no penetration test (3 Dec) | | |
| G5 | Old workbooks archived and conversion works | **Not met on real data** | tests; 2,000 synthetic records converted, 15 of 15 checks (3 Dec) | | |

### What has to happen, in order

1. The billing owner reviews the shared holds (`docs/api/workbooks-v2-billing.md`, "Before production"). Once approved: deploy every API and worker instance with that code and migration 0214 to an approved non-production environment that runs like production, with `WORKBOOK_CREDIT_HOLDS=shared`, and verify B3, B5 and B8 there (`scripts/workbook-billing-integration.ts` shows the scenarios; it runs only against a local throwaway database).
2. Decide where V2 runs: an environment that is always on, and not the public app address by accident.
3. Close B6 (capacity, text index, export-start definition), then run the internal stage.
4. WB2-113, WB2-114, security decisions, a real archived-data run.
5. Beta, then seven clean days.

## Internal stage (Skout team only)

Owner: ____________ Approval: ____________ Date: ______

1. Enable for the internal workspace only (COPS call above). Record the call.
2. Run the main flow end to end as a person: CSV → Find work email → cost preview → run → inspect → export. Record who, when, result.
3. Repeat on a 100,000-row workbook; record import time, grid feel, export time and any error.
4. Check billing (ledger entries match run totals), permissions (a member cannot run; a viewer cannot edit) and the metrics page.
5. Write down every unresolved issue. Do not proceed to Beta because the switch works: proceed only when the Before Beta gates are met.

## Beta stage (5 to 10 customers)

Selection: customers who use the old workbooks or enrichment. For each, record customer, workspace id, reason, who approved, date, and that they were told V2 is in beta. **Do not enable a workspace without that approval written here.**

| Workspace | Customer | Approved by | Enabled on | Enabled by | Feedback / issues |
|---|---|---|---|---|---|
| | | | | | |

Enable one at a time, a day or more apart, checking the metrics and reconciliation before the next. Keep the COPS call per workspace in the record; the audit log (`access.features_changed`) is the system record.

## Monitoring

Dashboards: the CustomerOps operations report and monitors (`docs/ops/gcp-monitoring.md`); metrics, proposed thresholds and responses in `docs/runbooks/workbooks-v2-operations.md`. Before any stage: confirm on the server that metrics arrive and an alert reaches someone (not yet verified). Alert owner: ____________. Threshold approval: ____________. Support issues and feedback: log each in the table above or the support tracker, tagged "workbooks-v2".

## Rollback

**Triggers: any one means switch V2 off for the affected workspaces (or all) at once, then investigate.**

- A critical security issue or any tenant-isolation failure.
- Incorrect billing: `workbook_reconciliation_open` ≥ 1, or any double or missing charge.
- A serious data-loss risk.
- Run failure rate critical (25%) or the queue stuck (30 minutes) with no cause found within an hour.

**Action:** `PUT …/features { "workbooks_v2": false }` per workspace (no deploy needed; working runs stop at once, other API processes refuse requests within 30 seconds). Afterwards check that the workspace's `workbook.*` ledger entries stop and its runs show `paused`. Data is untouched and the old workbooks work again. Tell the affected customers. Re-enable only with the fix verified and an approval recorded here. The switch stays available after GA.

## Customer communication and release notes

Draft only; not sent. Beta invite: what V2 is, that it is in beta, who to contact, that the old workbooks stay. Release notes: link the help guide (`/guides/workbooks-v2`), what changed (rows live in the workbook, per-column waterfalls, Data Credits charged only for found values), that old workbooks are archived and can be converted. Sender and date: ____________.

## GA

Approval (names, date): ____________ All Before GA gates met with evidence recorded above, and 7 consecutive clean reconciliation days:

| Day | Open mismatches | Checked by |
|---|---|---|
| | | |

At GA: set `WORKBOOKS_V2_GA_DATE` (starts the six months after which the old workbooks may be removed, WB2-102), switch V2 on by default through the same entitlement, and keep old workbooks in the Archived tab with "Convert to new workbook". Do not remove the switch.
