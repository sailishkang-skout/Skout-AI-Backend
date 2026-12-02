# Workbooks V2 credit reconciliation report

WB2-111; PRD BILL-1 to BILL-5 and §10. Tested 2026-12-01 against PostgreSQL 16 with the workbook run engine and the **stand-in** credit-hold system.

## Status

**Not complete.** Charges, runs, rows and cells are fully reconciled and tested. Hold reconciliation is only partly possible: the shared reservation system does not support workbooks yet (see `docs/api/workbooks-v2-billing.md`), and the stand-in keeps holds in one process's memory.

## What runs

Part of the existing nightly job (`credit-reconciliation.worker.ts`, 03:15 UTC, `reconcileCreditLedger`). It only reads. Each run:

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

## Limits

1. **Holds.** In production no workbook holds exist (runs can't start), and the summary says `holds: not_available`. Outside production only holds of the process running the job are visible; the job and the run worker use separate stand-in instances unless they share a database handle, so **nightly hold checking is not effective until the shared system provides `openHolds()` from stored holds**. The stalled-run check covers crashed workers meanwhile.
2. Own-key pricing is verified for a cell's latest charge, while the cell still records how it was found. Older charges are checked to equal one of the run's two prices.
3. The job reads all workbook charges every night. Not measured at production ledger size.
4. The PRD's "clean for 7 consecutive days in beta" gate has not started.
