# Workbooks V2 release readiness (WB2-116)

Written for: the release owner, the shared billing team and reviewers. Measured 3 December 2026.

## Decision: BLOCKED

No stage (internal, Beta, GA) can be approved. **WB2-116 is not complete.** Nothing was enabled for any workspace, and nothing was run against a deployed environment except two read-only requests for a public image.

The gate matrix, owners, approvals and rollback procedure are in [`../ops/workbooks-v2-release-runbook.md`](../ops/workbooks-v2-release-runbook.md). This report holds the evidence.

## What was fixed while checking

| Found | Effect | Fix | Evidence |
|---|---|---|---|
| **Switching V2 off did not stop a working run**: the engine looked at the switch only when starting a block of up to 100 rows | The rollback kept looking up and **charging**: 50 values after the switch went off in the live experiment | The switch is checked before each row and before each charge | two engine tests that fail without it; live: 21 charges at switch-off and 21 afterwards |
| A running run that no worker picks up raised no metric | A dead worker with rows still pending was invisible unless new runs queued | new metric `workbook_runs_stalled` | planted: 0 before, 1 after |
| An export asked for over 24 hours ago that failed now was not counted | Missed export failures | counted by when it finished | planted |
| `workbook_reconciliation_open` kept reading clean when reconciliation stopped running | A stopped billing check looks like a clean one | new metric `workbook_reconciliation_age_seconds` | planted five days: open 0, age 432,000 s |

The two new metrics have **no alert thresholds** until someone approves them. These changes are in this branch only, not deployed.

## Environment: what is deployed

| Fact | How known |
|---|---|
| The one deployed environment is the Google Cloud server behind `stg.skoutai.io`. The AWS workflows are disabled ("AWS has been shut off") and no other production environment is defined | `.github/workflows/deploy-*.yml` |
| `www.skoutai.io/app` is served by the same server, through Vercel | the same public image, same ETag and timestamp, from both addresses, 3 December |
| It runs with `NODE_ENV=production`, so **runs that use Data Credits cannot start there** | `apps/api/Dockerfile`; `workbookCreditHolds` |
| It is scheduled on 10:00–22:00 IST, Monday to Friday | `deploy/gcp/terraform/schedule.tf`, `schedule_enabled` defaults to true. **Whether applied was not checked** |
| Its database is a shared-core `db-g1-small` (1.7 GB) by default, smaller than the 2-CPU database the performance tests model | `deploy/gcp/terraform/variables.tf` |
| `docs/ops/skoutdev-is-production.md` still describes the AWS account as production | stale |

### The nightly reconciliation cannot work on that schedule

**Partly fixed after this was written:** the worker now makes up a missed run on the day it was due, recorded as `catch_up`. Weekdays are covered; weekends, when the server does not start at all, are not.

- It is scheduled for **03:15 UTC (08:45 IST)**, when the server is off.
- A run that falls due while nothing is running is **dropped, not caught up**: reproduced with BullMQ 5.78.0 and the same register-at-startup order the worker uses; the next run was set for the following day.
- The seven-clean-day gate needs a scheduled run on every calendar day, weekends included.

So, if the schedule is applied as written, no nightly reconciliation runs there (this covers all credit reconciliation, not only workbooks), and gate G1 cannot be met. Options for the owner: keep the server on, move the job into working hours (weekends remain), or run beta somewhere always on. **Not changed**: it is shared billing and infrastructure. Check `credit_reconciliation_runs` on the server to confirm.

## Release gate tests

On unchanged `develop` 88e412ed, fresh Postgres and Redis: 25 API files, **1,440 passed**, 2 benchmarks skipped (tenant isolation 904, run engine 76, imports 77, suppression 43, CSV 38, archive 37, exports 32, billing 24, reconciliation 24, permissions 18, waterfall 16, switch 13, security scan and findings 13, and others); database workbook tests 83; formula 120; frontend provider-name test 1. The full suite was run again on the final code (pull request).

## Further attacks on the gates marked met (B1, B2, B4, B7)

Live, against the final code, the same local stack (`data/wb2-116-gate-probes.json`).

| Gate | Tried | Result |
|---|---|---|
| B1 | workspace B using A's identifiers on every route that names a workbook, row, column, run, import, export, view, webhook or old workbook; A's identifiers inside B's own requests (15 ways); A's webhook token on B's webhook | **held**: nothing returned or changed. The AI test route answered 404 for B's own workbook too, so that one probe proves little |
| B2 | 117 Workbooks V2 API responses and downloads after real runs with misses and provider errors; other customer API pages; a real browser through list, workbook, cells, preview, settings, runs, add column, export, archive, guide (215 responses) | **broken**: no name on screen or from the API, but the workbook list and archive tab download `enrichment/page-….js` (the old Enrichment overview, fetched ahead because the page links to it), whose provider label table (`src/lib/enrichment-display.ts` in the frontend) names MillionVerifier, ZeroBounce, NeverBounce, Hunter, Datagma, Kaspr and others. SEC-3 includes network payloads. `provider-names.test.ts` reads only Workbooks V2 sources, so it cannot see this. **Not fixed** |
| B4 | misses, errors, missing inputs, "Only run if", per-row maximum, re-running unchanged values, small balance, partial run, workbook deleted mid-run | **held**: none charged; a partial run on 3 credits used exactly 3. Two points below |
| B7 | formula chains that multiply text 500 times or join it 20 times, six deep; five hostile regular expressions; unknown function; 16 hostile values and a hostile heading imported and exported; skipped-rows report; formula results; old-workbook export; file names | **held**: oversized results are stored as "value too large"; every risky cell is prefixed |

Points found under B4, for the product owner:

- **The same people added again by file or typing are charged again** (7 credits for the same 10 people in a second workbook). Reuse applies only to rows linked to a Skout person (`workbooks-v2-runs.md`). WF-9 reads more widely ("a fresh value for this person and field within the workspace").
- The API accepts a run the balance cannot cover; it pauses at once, charging nothing, and must be cancelled before "as many rows as the balance covers" can start. The screen does not offer such a start.

## Billing

| | |
|---|---|
| Dependency | The shared credit reservation system (`api-credits.service.ts`, `credit_holds`) must support workbook holds |
| Owner | SahilPreet (shared reservation system); interface review: Sahil Sawal, **pending** (`docs/api/workbooks-v2-billing.md`) |
| Request | `docs/api/workbooks-v2-billing-holds-request.md`: written, **not sent or agreed** |
| True when measured | `credit_holds.api_key_id` is `NOT NULL` on a freshly migrated database; `workbookCreditHolds` returns nothing in production; starting and resuming answer `RUNS_UNAVAILABLE` |

How a run is billed: the preview's maximum is the sum of each row's ceiling; each block of rows reserves its share; each found value is charged once, keyed by run, row and column, in the transaction that stores it; the rest of the reservation is released. There are no refunds: misses, errors, skips and reuse are never charged, and corrections are compensating ledger entries.

**Added after these measurements:** the stand-in has been removed and Workbooks reserves in the shared reservation table; production stays off until the billing owner approves. Evidence of 3 December on those holds, local only, is in [below](#billing-on-shared-holds-3-december-local). The measurements in this report were made before, and B3, B5 and B8 stay unmet for release.

### Live experiment: real ledger, **stand-in reservations**

| Case | Result |
|---|---|
| 300-row run, switched off part way, switched on, resumed | preview maximum 300; 210 found, 210 charges, 210 distinct keys, balance down 210 |
| Misses and errors (60 and 30) | 0 charged |
| 20 rows with nothing to find | 0 charged |
| A used preview sent again | `PREVIEW_STALE` |
| Two identical starts at once | one run; the other `RUN_ALREADY_ACTIVE` |
| Two resumes at once | both answered 200; one run, no duplicate charge |
| Retry of failed rows that fail again | 0 charged |
| Cancel part way (150 rows) | 16 found, 16 charged, none after |
| Neighbouring workspace | 84 found, 84 charged, preview maximum 120 |
| Nightly reconciliation over all of it | 310 charges, **0 findings**; holds recorded as `stand_in` |

**Not verified at all against real billing** at the time of this experiment, because it did not exist for workbooks: preview maximum equals reservation, holds across restarts and processes, duplicate delivery and retries against stored holds, expiry, hold reconciliation. Gates B3 and B5 stay unmet for release. No second stand-in was written.

## Billing on shared holds (3 December, local)

The stand-in is gone: Workbooks reserves in the shared `credit_holds` table and charges the shared credit ledger. How it works and what enforces each guarantee: [`../api/workbooks-v2-billing.md`](../api/workbooks-v2-billing.md).

**Where this was measured:** one laptop; the built API with its queue workers as a separate process, a real Redis queue, a local throwaway Postgres, stand-in data providers, invented people. **It is not an approved production-like environment**, none exists, and no deployed environment was touched.

### Real processes (8 of 8 scenarios, `data/wb2-billing-integration.json`)

| Scenario | Actual result |
|---|---|
| Preview, run, charge | preview maximum 30, reserved 30; 21 values found, 21 ledger entries, 21 credits charged, 0 still held; balance 500 → 479 |
| The same start sent twice | `202` and `409 RUN_ALREADY_ACTIVE`; one run, one hold of 10 |
| Two runs of 30 each on a balance of 40 | one completed, one paused; 21 spent, balance 19, 0 held; reconciliation clean |
| Cancel during a run | 0 held when the cancel answered; 5 charged of 90 reserved |
| Provider failure, then retry | the failed row charged nothing, and nothing when it failed again |
| Another workspace tries to read and stop a run | `404` three times; its own balance unchanged |
| API and workers killed with `SIGKILL` during a run | the hold survived (100 reserved, 8 charged); the run finished 345 s later, after the 5-minute lease; preview maximum 150, 105 charged, each cell once; 0 held; reconciliation clean |
| Killed, then cancelled with no worker | 1 hold open before the cancel, 0 after; 5 charged |

After the takeover the three holds' amounts add up to 239 against a maximum of 150, because the dead worker's block was released and its unfinished rows reserved again. Charged plus held may never pass the maximum, and a reservation that would is refused.

Reconciliation over the whole database: 10 runs, 213 charges, holds **checked**, 0 open workbook findings, 0 public API hold mismatches. One wallet mismatch, expected: the script sets that account's balance directly.

Hold releases made by someone other than the block's own worker are in the audit log: two by the member who cancelled, one by `system` when a worker took a dead one's run over.

If a killed run is left for two hours, reconciliation reports it (`stalled_run`, `hold_expired`) and changes nothing.

### Tests

Billing, reconciliation, public API credit, switch, tenant isolation, AI action and run engine files in `apps/api`: 10 files, 1,118 passed. `packages/db`: 23 files, 194 passed. Type check passed. Run engine tests now use the shared holds only, including two runs competing for a balance, a duplicate start, a worker killed before storing a result, cancel with a live and with a dead worker, and a failure retried.

### What this changes for the gates

| Gate | Position |
|---|---|
| B3 no double charges | passes locally on shared holds; **not met for release** |
| B5 preview maximum equals reservation | blocks add up to the maximum in an uninterrupted run, and nothing may reserve past it; reserved block by block (RUN-7), so **nothing is held between confirm and the first block**; **not met for release** |
| B8 runs possible in production | **not met**: `WORKBOOK_CREDIT_HOLDS` stays unset |
| G1 seven clean days | **not started** |

Still needed: review by the billing owner (SahilPreet) and interface sign-off (Sahil Sawal), both **pending**; an approved non-production environment that runs like production, with every instance on this code and migration 0214; then approval before the setting is used in production. A product and billing decision is also open on reserving a run's whole maximum at confirm.

## Rollback and isolation

Local non-production stack, the real CustomerOps endpoint, two workspaces, 300 invented people, stand-in providers. **36 of 36 checks passed on the fixed code** (`data/wb2-116-rollback-after.json`). On the unchanged code the only product failure was charging after the switch: 20 charges at switch-off, 70 thirty seconds later (that run stopped at its last step on an error in the test script, so its output was not saved to a file).

| Check | Actual result |
|---|---|
| Customer owner changes their own switch | 403 |
| Switch off: `/workbooks-v2` status, list, workbook, rows, preview, start, resume, export, archive | all `403 feature_disabled` |
| Inbound webhook (added a row while on) | 403 while off, no row |
| Working run | paused at once: "Workbooks V2 is switched off for this workspace"; 30 rows done, 3 answers kept uncharged, 267 pending |
| Data | same counts of workbooks, rows, columns and runs; cells identical after switching on |
| Old Workbooks | writable while off, read-only (409) while on |
| Switch on | nothing starts or is charged by itself; a person resumes |
| Other workspace | its run completed while this one was off; it could not read, query, preview or export this one's workbook (404) |
| Roles | a member reads but cannot run (403); a person without enrichment access cannot read (403) |
| Audit | four `access.features_changed` entries |

Not exercised: a deployed environment, more than one API instance (other processes see an HTTP switch change within 30 seconds; the run engine reads it directly), imports, Sheets pulls or exports in flight at switch-off.

## Performance (100,000 rows)

Load test: 23 columns, three enrichment columns running, five users, 180 s; API, workers and clients in one Node process; Apple M3 laptop (8 cores) **on battery or charging at 28–39%**, other containers running; Postgres 16.15 in a container (`shared_buffers` 512 MB); stand-in provider at 100 ms; stand-in holds. One run per setup. p95 in milliseconds; **bold** misses the target.

| Target | Limit | 2 CPU, 2 GB (modelled production class) | 8 CPU, 4 GB | 1 CPU, 1.7 GB (rough stand-in for the deployed `db-g1-small`) | 2 CPU with a 100k import running |
|---|--:|--:|--:|--:|--:|
| 200-row window | 300 | 95 | 116 | **780** | **342** |
| Sort | 1,500 | 481 | 577 | **3,419** | 1,345 |
| Filter | 1,500 | 780 | 814 | **4,243** | **1,504** |
| Search | 1,500 | 849 | 814 | **3,590** | **1,863** |
| Largest request | 1,500 | 1,174 | **1,907** | **5,379** | **2,131** |
| Live updates | 2,000 | 509 | 511 | 1,022 | 661 |
| Processing per row | 50 | 12.9 | 13.6 | 14.6 | 13.7 |
| Rows processed a second | | 48 | 48 | 20 | 32 |
| Run start, 100k rows | | 12.4–13.6 s | 12.3–13.8 s | 13.1–23.7 s | 12.7–15.2 s |
| Export of 100k × 8: file ready | not decided | 3.0 s | 3.1 s | 7.4 s | 7.8 s |
| Import of 100k, upload to complete | 120 s | | | | 33 s |
| Database CPU, mean / peak (of limit) | | 99% / 199% | 119% / 330% | 82% / 110% | 122% / 217% |
| Database memory peak | | 980 MB | 992 MB | 916 MB | 984 MB |
| Database connections / lock waiters, peak | | 13 / 9 | 13 / 9 | 12 / 8 | 12 / 8 |
| API memory peak (whole test process) | | 781 MB | 805 MB | 720 MB | 827 MB |

Every run: no request errors, no wrong values, one charge per cell, no reconciliation findings.

Single user (`rows` benchmark, 2 CPU): **34 of 34 tests pass**; windows p95 35–180 ms; slowest scenario 1,006 ms (10 filters + 3 sorts).

**Reading these.** The 2-CPU run met all five latency targets today; the same test on 2 December missed search (1,579–1,934) and the largest request (1,970–2,124). The 8-CPU run missed the largest request with the database mostly idle, from 44 samples. Timings on this machine vary by up to 2×. One good run does not pass the gate, and with an import running, or on a database near the deployed size, it fails clearly. **B6: not met.**

Bottleneck, unchanged: by far the most database time is `select … from workbook_runs … for update` (567–745 s of statement time per run), run workers waiting for the run's row. Then filtered, sorted and searched pages. The check added for rollback runs once per row and once per charge; per-row processing stayed 13–15 ms.

### Grid scrolling in a browser

Production build of frontend `develop` 5351cd6, headless Chromium at 1440 × 900, a 100,000-row × 20-column workbook (2,000,000 cells), one user, database at 2 CPUs. Frames counted with `requestAnimationFrame` (display rate 60 Hz).

| Gesture | Rows or distance | GPU (Apple M3): FPS, p95 frame, longest | Software rendering | GPU while an enrichment run updates cells |
|---|---|--:|--:|--:|
| Idle, 3 s | | 60, 17.6, 18.4 ms | 60, 17.5, 17.7 ms | 60, 17.6, 17.6 ms |
| Steady scroll, 15 s | about 350 rows | 60, 17.5, 17.7 ms | 60, 17.4, 17.7 ms | 60, 17.5, 17.8 ms |
| Fast scroll, 30 s | about 5,100 rows | 60, 17.5, 17.9 ms | 60, 17.4, 17.7 ms | 60, 17.6, 17.7 ms |
| Fling, 30 s | about 36,000 rows | 60, 17.6, 17.7 ms | 60, 17.5, 17.7 ms | 60, 17.6, 17.8 ms |
| Sideways, 12 s | about 2,300 px | 60, 17.5, 17.7 ms | 60, 17.4, 17.6 ms | 60, 17.5, 17.6 ms |
| Window requests while flinging, p95 | | 45 ms (359) | 35 ms (359) | 44 ms (360) |
| Open to first rows | | 0.8 s | 0.9 s | 0.3 s |

No frame took longer than 25 ms in these three sets. **Limits:** a fast laptop, headless, one user; the run was one email column (608 rows done by the end); frame rate says nothing about how long a far jump shows loading cells; not measured on a low-powered or customer machine.

Export start: "starts streaming within 5 s" still has no agreed meaning for an export that is emailed (see `workbooks-v2-performance.md`). The load test's `exportStart` figure is the server's first rows, not the person's wait.

Raw results: `data/wb2-116-load-*.json`, `wb2-116-rows-2cpu.json`, `wb2-116-fps-*.json`. Reproduce: `scripts/perf/workbooks-v2-load.sh`, with the database container limited as above.

## Monitoring

The ten metrics from #347 were checked on the experiment's real runs and planted faults: workspace reports are scoped (one workspace's faults never showed in another's); reconciliation appears only in the platform report.

| Needed for rollout? | Missing signal | Position |
|---|---|---|
| Yes, added | stalled runs; reconciliation age | in this branch; thresholds proposed, **not approved** |
| Covered by outcomes | Redis queue depth, failed BullMQ jobs | queue age, stalled runs and failed runs show their effect |
| Recommended before GA, not added | grid and API latency | needs request instrumentation or a log-based latency metric; the ops report reads the database only |
| Blocked | hold counts | no hold metric yet; production holds nothing until billing approval |

Alert delivery (`monitoring.tf`: critical, three warns, report failing) was read, **not verified on the server**: Terraform state, Ops Agent and notification channel need Google Cloud access. Nothing alerts while the server is off. **Alert owner: not named.** No threshold has a recorded approval.

## Security (gate G4)

- Internal review: no open High or Critical finding (#343 merged). Medium M4 open, M5 fixed awaiting approval, M6 partly open. No external penetration test.
- `pnpm audit --prod`, today: backend **6 high**, 0 critical (`xlsx` ×2 with no fixed release, `nodemailer` ×2, `deepmerge-ts`, `zod`); frontend **3 critical, 9 high** (Next.js 14, fixed only in 15). An earlier reading of the repository found the three critical ones appear not to apply (`workbooks-v2-dependency-audit.md`); the high ones were not assessed.

G4 cannot be called met without a security owner's decision.

## Archive and conversion

2,000 **synthetic** people in the old shape, through the running API and its real queue worker (`data/wb2-116-conversion.json`): **15 of 15 checks**. 1,975 rows (everyone targeted or on the list, less 25 already erased, reported as excluded) in 4.1 s; every verified email carried over; no provider name; two conversion notes (quality threshold and run budget have no equivalent); old tables unchanged; no charge; asking again made no copy. A later erasure request removed the person from the converted workbook, the old export and the old results.

Earlier: 100,000 synthetic rows in 70 s (`workbooks-v2-101-verification.md`).

**Not done: real archived data**, which needs authorisation and a safe copy; retention periods are proposed, not approved. G5 stays unmet for GA.

## Seven clean days

**Not started.** There is no beta, production holds nothing to check, and see the schedule problem above. A manual reconciliation of the experiment data was clean; the gate command correctly reports `met: false`.

## WB2-113, WB2-114 and WB2-115

| Task | State | Needs |
|---|---|---|
| WB2-113 find rates (G2) | tool made safe for a paid run (#375, merged); **no real comparison** | provider test keys, an authorised sample of 1,000 real records, spend approval |
| WB2-114 usability (G3) | setup and protocol ready; **0 of 5 sessions** | five people new to Skout, a moderator |
| WB2-115 help (not a gate) | frontend #204 open | human sign-off |

## Unresolved blockers

| # | Blocker | Blocks | Owner |
|---|---|---|---|
| 0 | Managed provider names reach the browser in another page's script | B2 | frontend (not named) |
| 1 | Shared billing holds for Workbooks: built, [verified locally only](#billing-on-shared-holds-3-december-local); review, sign-off and verification on an approved environment outstanding | B3, B5, B8, every stage | SahilPreet; interface review: Sahil Sawal |
| 2 | No environment where runs can start; the public app address is the staging server | every stage | infrastructure (not named) |
| 3 | Server schedule drops the nightly reconciliation and stops weekends | G1 | infrastructure and billing (not named) |
| 4 | Performance under import load and on a small database; database capacity; export-start definition | B6, internal exit | engineering, product, infrastructure (not named) |
| 5 | Real find-rate comparison | G2 | not named |
| 6 | Usability sessions | G3 | not named |
| 7 | Dependency advisories, M4, M5 approval, penetration test | G4 | security (not named) |
| 8 | Real archived data run; retention approval | G5 | data owner and legal (not named) |
| 9 | Alert owner, threshold approval, alert delivery check | safe rollout | not named |
