# Workbooks V2 credit reconciliation report

WB2-111; PRD BILL-1 to BILL-5 and §10. First tested 1 December 2026; **updated 3 December 2026 for holds stored in the shared reservation table**. Sections dated before then describe the in-memory stand-in, which has been removed.

## Status

**Built and tested locally; the beta gate is not met.** Charges, runs, rows, cells and stored workbook holds are reconciled. In production the job records `holds: not_available` until shared holds are approved and switched on, so no night there counts yet. Seven clean days have not started.

## What runs

Part of the existing nightly job (`credit-reconciliation.worker.ts`, 03:15 UTC, `reconcileCreditLedger`). It only reads.

**A missed night is made up the same day.** If the worker starts after 03:15 UTC and no nightly run is recorded since, it runs one, recorded as `catch_up` (the scheduler itself drops an occurrence that fell due while nothing was running). The seven-clean-day gate counts it as that day's nightly run: the gate's owner should confirm this. A day on which the server never ran is still a missing day.

Each run:

- records findings in `credit_reconciliation_runs.mismatches` (`source: "workbook"`) and a daily `summary` (new column, migration 0194): totals; open, corrected, new, still-open and resolved counts; credits per problem;
- logs each open finding at error level (first 100) with workspace, workbook, run, row, column, operation, transaction and amounts, which the existing log-error alarm picks up;
- sends an in-app notification to the admin, owner, engineering and finance members of the ops workspace (`OPS_ALERT_WORKSPACE_ID`, else the internal workspace).

Corrections follow the shared ledger convention: a new entry with `compensates_id`. A corrected finding stays listed as `corrected` and is no longer alerted.

## Checks

| Problem code | Detects |
|---|---|
| `charge_for_unbillable_outcome` | Charge for a miss, error, skip or unfinished row |
| `charge_for_cached_value` | Charge for a reused value |
| `charge_for_free_column` | Charge on an AI or action column |
| `charge_without_operation` | No such run, row or column in this workspace |
| `malformed_reference` | Reference doesn't name workbook, run, row and column |
| `duplicate_charge` | One cell charged more than once in a run |
| `missing_ledger_entry` | Row or cell says charged; no ledger entry |
| `row_charge_mismatch` | Row record differs from ledger |
| `run_total_mismatch` | Run total differs from rows or ledger |
| `charge_over_run_maximum` | Spend above the confirmed maximum |
| `wrong_price` | Not the run's price, including platform price for an own-key value and the reverse |
| `action_mismatch` | Labelled with another operation |
| `hold_open_after_run` | Hold open for a run no longer working |
| `stalled_run` | Running, untouched for an hour, no worker |
| `hold_charge_mismatch` | A run's stored holds disagree with the ledger on what was charged, or a run newer than the workspace's first hold was charged with no hold (a missing reservation) |
| `duplicate_hold` | Two unsettled holds for one block of a run |
| `hold_expired` | A stored hold still unsettled an hour after expiring |
| `hold_state_invalid` | A hold released although something was charged on it, or committed with nothing charged |
| `refund_over_charge` | Compensating entries returned more than the charge took |

## Test evidence

### Real runs: nothing to report

After all 75 engine scenarios (found, misses, errors, timeouts, skips, suppression, reuse, own keys, partial runs, pause, resume, cancellation, a worker process killed mid-run, retries, duplicate job delivery, re-runs):

| Measure | Value |
|---|--:|
| Workspaces | 85 |
| Runs | 73 |
| Charges | 213 |
| Credits charged | 2,124 |
| Open holds | 0 |
| Findings | 0 (one workspace excluded: a test writes "paid" cells by hand with no charge; it is checked to be flagged `missing_ledger_entry`) |
| Ledger entries added by reconciliation | 0 |

### Planted discrepancies: each found

`services/workbook-reconciliation.test.ts`, 24 tests. For every planted case the expected problem codes are reported exactly, and the ledger, balance and runs are byte-for-byte unchanged after two reconciliations.

| Scenario | Expected | Found |
|---|---|---|
| Correct run: platform 10, own key 8, miss/error/skip/reuse free, cancelled run | none; 3 charges, 28 credits | as expected |
| Miss, error or skipped row charged 10 | unbillable outcome | as expected |
| Reused value charged | cached value | as expected |
| Own-key value at 10, platform value at 8, amount 7 | wrong price | as expected |
| Row says 10, ledger empty | missing entry ×2, run total | as expected |
| Ledger 10, row says 0 | row mismatch, run total | as expected |
| Cell charged twice | duplicate, row mismatch, run total | as expected |
| Run total 30 vs 10; maximum 5 vs 10 | run total; over maximum | as expected |
| Unknown run; row not in run | without operation | as expected |
| Wrong action label; unusable reference; AI column charged | action; reference; free column | as expected |
| Running run idle > 1 h | stalled run | as expected |
| Holds of completed, failed, cancelled, missing runs (40, 40, 40, 5) | 4 open holds; working runs' holds ignored | as expected |
| Compensating refund | status `corrected` | as expected |
| Column deleted (audited) | explained, counted, not flagged | as expected |
| Two nightly job runs | same finding, `new` then `still_open`; no new ledger entries; alert per run | as expected |

## Closure work, 2 December 2026

- **Records no longer call the stand-in a hold check.** Outside production the nightly record said `holds: checked` while seeing only holds in the job's own process. It now says `stand_in`.
- **Seven-clean-day gate:** `pnpm --filter @skout/api workbooks:reconciliation-gate` counts nights from the record. A night counts only if its scheduled run found nothing open and checked real holds. It cannot be met today, and the beta gate has **not** started.
- **Dependency:** `docs/api/workbooks-v2-billing-holds-request.md`.
- **The nightly job could not finish on a large ledger.** On 1,000,000 workbook charges (100 workspaces, 1,000 runs, 1.4 GB, PostgreSQL 16 with 2 CPUs) it was still running after 9 minutes: one check compared every charged cell with every ledger entry by pattern, each check worked the ledger out again, and one read every charged row into the API process. Now the ledger is worked out once into temporary tables, cells are matched by equality and only rows that can be findings are read. All checks run on one snapshot; nothing persistent is written.

| Night | Time | Process peak memory | Open | Corrected | New | Still open | Resolved | Ledger, balances, runs changed |
|---|--:|--:|--:|--:|--:|--:|--:|---|
| 1 | 111.7 s | 201 MB | 85 | 0 | 85 | 0 | 0 | no |
| 2, after one planted duplicate was compensated | 111.4 s | 73 MB | 81 | 4 | 0 | 81 | 4 | no |

  Planted: 25 charges for rows that found nothing, 15 cells charged twice. Found: 25 unbillable charges; 15 each of duplicate charge, row mismatch, run total and over-maximum. Raw figures: `data/wb2-111-closure-reconciliation-1m.json`. Holds: `not_available` (this run was not connected to any hold system).

## Stored holds, 3 December 2026

Holds are read from `credit_holds` by whichever process runs the job. Outside production the record says `holds: checked`.

| Evidence | Result |
|---|---|
| Everything the run-engine tests do (killed workers, competition, cancel, retries, duplicates included), then reconciled | no findings |
| Planted: a hold left open after its run; charged total higher and lower than the ledger; a run charged with no hold; two open holds for a block; a hold past expiry; released-with-charges; committed-with-nothing; refunds above the charge | each reported with expected and actual; ledger and holds unchanged |
| A worker killed before storing anything, left for two hours | `stalled_run` and `hold_expired` |
| Real processes (`data/wb2-billing-integration.json`): API and workers killed with `kill -9`, restarted; runs cancelled; competing runs | holds `checked`, 0 open findings after each, and over the whole database |

The database itself refuses a hold that is settled without a settlement time, or the reverse, and a charged total above the amount.

## Limits

1. **Holds.** Production records `not_available` until shared holds are switched on. A missing reservation is detected only for runs newer than the workspace's first stored hold: a workspace's very first run charged with no hold at all would pass that check (its charges are still checked against the run and its rows). Nothing says *who* released a hold; releases are logged.
2. Own-key pricing is verified for a cell's latest charge, while the cell still records how it was found. Older charges are checked to equal one of the run's two prices.
3. The job reads all workbook charges every night; see the million-charge run above, made before the hold and refund checks were added and not repeated since. Production's ledger size is not known.
4. The PRD's "clean for 7 consecutive days in beta" gate has not started.
