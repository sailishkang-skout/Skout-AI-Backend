# Workbooks V2: credits, prices and the column waterfall

WB2-030 to WB2-033 and WB2-040. [Runs](workbooks-v2-runs.md) use all of it, but **do not start in production** unless shared holds (below) are switched on, which needs the billing owner's approval.

## Shared holds: built, switched off, not approved

`apps/api/src/services/workbook-shared-holds.ts` keeps workbook holds in the shared `credit_holds` table. **It is used only where `WORKBOOK_CREDIT_HOLDS=shared` is set. No deploy configuration sets it.** Without it nothing changes: the stand-in outside production, and no enrichment runs in production.

| Point | How it works |
|---|---|
| Storage (migration 0213) | `credit_holds` gains `source` (`api`, `workbook`), `run_id`, `chunk`, `user_id`, `charged`; `api_key_id` may be empty, and a check still requires it for `api` holds |
| Wallet | Every spender counts what is held as `amount - charged`, so a workbook's reservation cannot be spent by the public API or anything else |
| One hold per block of rows | Request id `workbook:<run>:chunk:<n>`; asking again returns the same hold |
| Charging | Each found value in the transaction that stores it; the same cell is never charged twice; never more than the block reserved |
| Lifetime | 15 minutes, extended by the working worker's heartbeat and by each charge. The sweeper releases expired holds only where no worker holds the run |
| A worker that dies | The next worker of the run frees what earlier blocks still hold. If the run is cancelled and no worker returns, the hold lasts until it expires |
| Public API | Its commit, release, sweeper, caps and reconciliation leave workbook holds alone |
| Reconciliation | Open holds are read from the table by any process. New findings: `hold_charge_mismatch`, `duplicate_hold`, `hold_expired` |

Before switching it on: the owner reviews the changes to `api-credits.service.ts`, `api-limits.service.ts` and `packages/db/src/credit-ledger.ts`; migration 0213 is applied; **every API and worker instance runs this code** (older code counts a workbook hold's whole amount and its sweeper releases workbook holds); then verify on a non-production environment. Switching it off again leaves no stuck credits: the sweeper releases whatever is left once it expires.

## Review of the shared billing interfaces (WB2-030)

The state before shared holds were built. Reviewed on `develop` on 2026-11-30: `apps/api/src/services/api-credits.service.ts` (PAPI-031, PAPI-032), `api-pricing.service.ts` (PAPI-030), `api-limits.service.ts`, `packages/db/src/credit-ledger.ts` and the `credit_holds` table.

### Reservation system: does not yet cover workbooks

| Workbooks needs | Today | What would cover it |
|---|---|---|
| A hold for a run, with no public API key | `credit_holds.api_key_id` is `NOT NULL`; `reserve()` requires `apiKeyId` | Nullable key, with a `source` (`api`, `workbook`) |
| Several commits against one hold | `commit()` marks the hold `committed`; a second commit charges nothing | A charged total on the hold; commit adds to it, release settles the rest |
| `source = "workbook"` and a workbook, run, row and column reference | Ledger action is fixed to `api.<operation>`, reference is the request id, idempotency key `api:<workspace>:<request>` | Commit takes the action, reference and idempotency key, or a workbook variant |
| Holds of runs in progress are not swept | `releaseExpiredHolds()` releases every hold past `expires_at`; `ttlMs` is set once and cannot be extended | A way to extend a hold, or the sweeper skipping holds whose run is `queued` or `running`. A crashed run stays `running`, so a heartbeat is safer than the status alone |
| Reconciliation covers workbook holds (PRD §10) | `reconcileApiCredits()` checks `api:` charges only, though `stale_hold` would flag every long-running hold | Workbook holds checked against `workbook:` charges; stale rule aware of long runs |
| Workbook limits counted when reserving | `reserve()` knows only API key and API workspace caps | Call `assertWithinWorkbookLimits` under the wallet lock, as the stub does |

Already suitable: the wallet-row lock order, `postCreditTransaction` (category, action, reference, idempotency, refusing to spend held credits) and hold idempotency per request.

### Price service: covers workbooks with this change

It had no workbook-only operations and no own-key price. Both are added (below). Open for the owner: the CustomerOps price screens in backend PR #329 list `API_PRICE_OPERATIONS`, so they will not show the two workbook-only operations or own-key prices until they use `PRICE_OPERATIONS`.

### The interface and its stand-in

`apps/api/src/services/workbook-credit-holds.ts` defines `WorkbookCreditHolds`: `reserve`, `commit` (once per found cell), `release`, `releaseExpired`. The run engine builds against it.

Without `WORKBOOK_CREDIT_HOLDS=shared`, `createStubWorkbookCreditHolds` stands in. **It refuses to run in production.** Its holds are in memory: lost on restart, and invisible to other processes and to the public API's balance check. Its charges are real ledger entries, and monthly limits are enforced on them in the database. Remove it once shared holds are approved and in use.

### Sign-off

| Interface | Reviewer | Status |
|---|---|---|
| Reservation system (`WorkbookCreditHolds`) | Sahil Sawal | **Pending** |
| Price config (`ApiPricingService`) | Sahil Sawal | **Pending** |
| Changes to the shared reservation system (shared holds, migration 0213) | SahilPreet | **Pending**: proposed in a pull request |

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
