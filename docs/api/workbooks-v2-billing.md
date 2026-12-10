# Workbooks V2: credits, prices and the column waterfall

WB2-030 to WB2-033 and WB2-040. Written for: billing reviewers and engineers.

Workbooks has no billing system of its own. Prices come from the shared price service, charges are entries in the shared credit ledger, and reservations are rows of the shared `credit_holds` table. **In production, runs that spend Data Credits stay off** until `WORKBOOK_CREDIT_HOLDS=shared` is set, which needs the billing owner's approval ([before production](#before-production)).

## The lifecycle of a run's credits

| Step | What happens | Shared service | Stored in |
|---|---|---|---|
| 1. Preview | Prices each cell and adds up the most the run could cost | `ApiPricingService` (`workbook-run-planner.ts`) | nothing |
| 2. Confirm | The preview's token must still match; the run records that maximum | run engine | `workbook_runs.max_credits`, audit log |
| 3. Reserve | The worker holding the run reserves one block of rows (100) at a time: RUN-7 "reserve the max for a chunk of rows" | `workbook-shared-holds.ts`, wallet lock of `api-credits.service.ts` | `credit_holds` (`source = 'workbook'`) |
| 4. Execute | Eligible rows are looked up; the worker's heartbeat keeps the hold alive | run engine | `workbook_run_rows` |
| 5. Record use | Each found value is charged in the transaction that stores it | `postCreditTransaction` | `credit_transactions`, the hold's `charged` |
| 6. Release | The rest of the block's hold is released when the block ends | shared holds | the hold: `committed` or `released`, `settled_at` |
| 7. Failure, cancel, retry | See the table below | run engine, sweeper | as above |
| 8. Reconcile | Nightly, read-only | `reconcileCreditLedger` | `credit_reconciliation_runs` |

**Nothing is reserved between confirm and the first block.** A run the balance cannot cover is accepted and pauses at that block, charging nothing. Reserving a run's whole maximum at confirm would change RUN-7 and lock large sums for long runs; it is a product and billing decision, not made here.

## What is charged

| Outcome | Data Credits |
|---|---|
| A value found that passes the column's rule | the price of the source that found it, once per cell per run |
| Not found; a result failing verification; provider error or timeout | nothing |
| Skipped: condition, missing input, suppressed, already filled, over the row maximum | nothing; not reserved either |
| A value reused from stored Skout data | nothing |
| Verify email, formulas, actions | free |
| AI columns | not Data Credits: the plan's AI action allowance, given back for rows that never get an answer |
| Partial run | only what was found; rows run while the balance covers the next |
| Retrying failed rows | a new run: charged only if a value is then found |

## Guarantees, and what enforces them

| Guarantee | Enforced by |
|---|---|
| Reservations survive restarts and are seen by every process | rows in `credit_holds`; nothing is kept in memory |
| One reservation for each block of each run; asking again returns it | request id `workbook:<run>:chunk:<n>`, unique in the workspace |
| Never past the confirmed maximum | the reservation refuses (`RESERVATION_OVER_MAXIMUM`) when charged plus held would pass `max_credits`, whatever the caller computed |
| No reservation for a run that is not being worked | refused unless the run is `running`, read under a lock on its row (`RUN_NOT_ACTIVE`) |
| Concurrent runs, and the public API, cannot overspend | the wallet-row lock; every spender counts held credits as `amount - charged` |
| A cell is charged once | the ledger's idempotency key names workbook, run, row and column |
| Never more than a block holds | `CHARGE_OVER_HOLD`; a database check keeps `charged <= amount` |
| Cancelling frees the rest at once, even if the worker is dead | `releaseRun`; a cancelled run delivers nothing more |
| Pausing frees it at once only when no worker holds the run | a working one may still charge the row it is finishing |
| A dead worker's hold is freed | the next worker of the run releases earlier blocks; otherwise the sweeper, 15 minutes after the last heartbeat, where no worker holds the run |

Lock order everywhere: run row, wallet row, hold row.

## Isolation and audit

- Holds have no API of their own. A reservation requires the run to belong to the workspace; another workspace's run id answers exactly as a run that does not exist. A charge checks that run, row and column are the hold's workspace's.
- Run routes are scoped by workbook and workspace (404). Public API functions refuse workbook holds.
- Every charge is a ledger entry naming workspace, workbook, run, row, column and member. Every hold row is kept, with amount, charged, status, member and times. Run start, pause, resume and cancel are in the audit log. A hold freed by anyone but the worker of its block (cancel, pause, takeover, expiry) is also written to the audit log in the same transaction as `workbook.credit_hold.released`, with the run, block, cause, amounts and the member who stopped the run, or `system`. It is not shown in the workbook activity feed. A block settled by its own worker is recorded by the hold row and the ledger.
- Provider errors reach customers as neutral reasons; no hold or balance detail is added to them.

## Reconciliation (WB2-111)

Read-only. Charges against runs, rows and cells: unknown or malformed references, duplicates, charges for misses, errors, skips, reuse or free columns, row and run totals, spend above a run's maximum, wrong price or action, missing ledger entries, and refunds larger than their charge. Stored holds: open after the run ended, stalled run, disagreement with the ledger, a charged run with no hold, two open holds for one block, a hold long expired, and a release or commit that contradicts what was charged. Details: [`../reports/workbooks-v2-credit-reconciliation.md`](../reports/workbooks-v2-credit-reconciliation.md).

## Before production

| Step | Who |
|---|---|
| Review the changes to shared billing: `api-credits.service.ts`, `api-limits.service.ts`, `packages/db/src/credit-ledger.ts`, migration 0214 | SahilPreet |
| Sign off the interfaces below | Sahil Sawal |
| Deploy **every** API and worker instance with this code and migration 0214 (older code counts a workbook hold's whole amount, and its sweeper releases workbook holds) | release owner |
| Verify B3, B5 and B8 on an approved non-production environment that runs like production | release owner, billing |
| Only then set `WORKBOOK_CREDIT_HOLDS=shared` in production | billing owner's approval |

On the deployed server that setting comes from the GitHub environment variable `WORKBOOK_CREDIT_HOLDS` (environment `hetzner-staging`), read at each deploy. Anything but exactly `shared` leaves runs refused. **Until it is set, every Workbooks run that spends Data Credits answers `RUNS_UNAVAILABLE`: "Running columns is not available yet."** Both sides of that are pinned by tests (`workbook-v2-runs.engine.test.ts`, "the production switch for runs that spend Data Credits").

Outside production (`NODE_ENV` other than `production`) runs always use these holds. Removing the setting stops new runs and pauses working ones; holds left are released by the sweeper.

## Sign-off

| Interface | Reviewer | Status |
|---|---|---|
| Reservation system (`WorkbookCreditHolds`) | Sahil Sawal | **Pending** |
| Price config (`ApiPricingService`) | Sahil Sawal | **Pending** |
| Changes to the shared reservation system (migration 0214) | SahilPreet | **Pending** |

The review of the shared interfaces made before holds were built (30 November) is answered by [`workbooks-v2-billing-holds-request.md`](workbooks-v2-billing-holds-request.md). Open for the pricing owner: the CustomerOps price screens of backend #329 list `API_PRICE_OPERATIONS`, so they omit the two workbook-only operations and own-key prices.

## Prices (WB2-031)

| Column operation | Price operation | Default | Default with own key |
|---|---|---|---|
| `find_email` | `contacts.email_find` | 1 | 1 |
| `verify_email` | `emails.verify` | 0 | 0 |
| `find_phone` | `contacts.phone_find` | 10 | 8 |
| `company_data` | `companies.lookup` | 1 | 1 |
| `linkedin_profile` | `people.linkedin_profile` | 1 | 1 |
| `company_domain` | `companies.domain_from_name` | 1 | 1 |

Each is read from the workspace override (`api.price.<operation>`), then the global `api_price` config (`prices`), then the default. The own-key price is read from `api.own_key_price.<operation>`, then `own_key_prices` of the same config, then 75% of the workspace's price, rounded up. A set own-key price does not move when the normal price does. Changes apply within 60 seconds.

The public API's price list and `GET /usage` are unchanged.

## Charges (WB2-032)

`chargeWorkbookCell` writes one ledger entry: `category = "data"`, `action = "workbook.<column operation>"`, `referenceId = workbook:<id>:run:<id>:row:<id>:column:<id>`, which is also its idempotency key, and the member who started the run as actor. The workbook, column and member come from the stored run.

Only a `found` value with a price above 0 is charged. A cell is charged once per run, whatever retries or resumes; a new run of the same cell charges again if it finds a value. A row or workbook deleted mid-run is not charged.

## Monthly limits (WB2-033)

Stored in `workbook_credit_limits`; routes in [`workbooks-v2.md`](workbooks-v2.md#credits-and-spending-limits). Checked under the wallet lock when a chunk is reserved and again at every charge, so concurrent chunks and workers cannot pass them. Refusal is `CREDIT_LIMIT_REACHED` (409) with `scope`, `limit`, `spent`, `held`, `requested` and `resetsAt`; the run engine pauses the run with that message.

A value found after a limit was lowered below the chunk's reservation is refused at the charge: it must not be delivered, and the provider call has already been made.

## Column waterfall (WB2-040)

`runColumnWaterfall` (`@skout/pal`) runs one operation with providers in the order given, stops at the first value passing the column's rule, never calls a provider whose price is above the column's maximum, and returns status, value, source, credits and every attempt.

| Operation | Passes when |
|---|---|
| `find_email` | The address verifies as `valid` (or `catch_all` if accepted); any address if verification is not required |
| `verify_email` | A verifier answers anything but `unknown` |
| `find_phone` | A number of a chosen type; never sample data |
| `company_data`, `linkedin_profile` | At least one chosen field |
| `company_domain` | A well-formed domain |

Verification inside `find_email` is not charged separately: the cell costs the find price of the finder's source.

Not covered here: no provider adapter returns a LinkedIn profile or a domain from a company name, and no company adapter returns revenue band, LinkedIn URL or description. A run's provider order is built as described in [`workbooks-v2-waterfall.md`](workbooks-v2-waterfall.md), which never includes a stub adapter. `EnrichmentEngine.enrich`, the old fixed sequence with its phone score gate, is unchanged.
