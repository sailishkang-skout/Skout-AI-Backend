# Request to the shared billing team: credit holds for Workbooks V2

Written for: the owners of the shared reservation system (SahilPreet; interface review by Sahil Sawal). **Not yet agreed.** A proposed implementation now exists for review, switched off: see below.

## Proposed implementation (3 December 2026)

Everything in the table below is implemented behind `WORKBOOK_CREDIT_HOLDS=shared`, which nothing sets. How it works: [`workbooks-v2-billing.md`](workbooks-v2-billing.md#shared-holds-built-switched-off-not-approved).

| Question below | Proposed answer, for the owner to accept or change |
|---|---|
| 1. Extend `credit_holds`, or a separate table? | Extended: one table keeps one wallet total |
| 2. Heartbeat, or sweeper skipping runs? | Both: the heartbeat extends the hold, and the sweeper also skips a run whose worker lease is live |
| 3. Who delivers the reconciliation checks? | Delivered with it |

| Acceptance below | Evidence | Limit |
|---|---|---|
| Engine scenarios pass against the real system, including a killed worker, retries and duplicate delivery | All of `workbook-v2-runs.engine.test.ts` also runs on shared holds (`workbook-v2-runs.engine.shared.test.ts`), the killed worker process included | Tests on a local Postgres, stand-in providers |
| Holds visible from another process and after a restart | A separate instance reads and settles a hold; the killed worker's hold is read and released by the test's process | No deployed environment, no two API servers |
| Planted open, expired, released, duplicated, missing and stalled holds are reported; reconciliation changes nothing | `workbook-shared-holds.db.test.ts` (open, expired, duplicated, wrong or missing charge, charge with no hold), `workbook-reconciliation.test.ts` (stalled runs) | A hold wrongly marked released shows only through its charged total |

Found while building it: with stored holds, a worker killed mid-run left its block's hold open after the run finished, until it expired. The stand-in hid this because its holds died with the process. The next worker now releases it.

## Why it blocks release
Until the proposal is approved and switched on:
- Workbooks V2 runs cannot start in production: the only reservation system for them is an in-memory stand-in that refuses to run there.
- Nightly reconciliation cannot check holds (PRD §10: "nightly reconciliation covers workbook holds"), so the beta gate "clean for 7 consecutive days" cannot start counting.

## What is needed in `credit_holds` / `api-credits.service.ts`
| Need | Today |
|---|---|
| A hold with no public API key | `api_key_id` is `NOT NULL` |
| A `source` (`api`, `workbook`) and the run it belongs to | neither is stored |
| Many commits against one hold, each with its own action, reference and idempotency key | one commit settles the hold; action is `api.<operation>` |
| A hold that lives as long as its run: extend it, or have the sweeper skip holds of working runs | fixed `ttlMs`, no extension |
| Workbook and member monthly limits checked under the wallet lock at reservation | only API key and workspace caps |
| Reconciliation: workbook holds checked against `workbook:` charges, stale rule aware of long runs | `api:` only |

## What Workbooks implements against it
`WorkbookCreditHolds` in `apps/api/src/services/workbook-credit-holds.ts`: `reserve({workspaceId, runId, chunk, amount})` (same chunk returns the same hold), `commit(holdId, {rowId, result}, tx)` (inside the caller's transaction; a repeat charges nothing), `release(holdId)`, `releaseExpired()`.

For reconciliation, a read of stored holds that the nightly job can call from any process:

```
openHolds(): Array<{ holdId, workspaceId, runId, remaining }>   // every unsettled workbook hold with remaining > 0
```

Per hold it should also be possible to read: amount reserved, amount charged, amount released, status, created, expires and settled times. With those, reconciliation can add checks that charged + released never exceeds reserved, that one chunk has one hold, and that charged equals the ledger entries naming the run and chunk.

## Questions for the owner
1. Extend `credit_holds`, or a separate table owned by billing?
2. Heartbeat extension, or sweeper skipping holds of `queued`/`running` runs? A crashed run stays `running`, so a heartbeat is safer.
3. Who delivers the reconciliation checks, and by when?

## Acceptance before the stand-in is removed
- The scenarios in `workbook-v2-runs.engine.test.ts` pass against the real system, including a worker killed mid-run, retries and duplicate delivery, with no double charge.
- Holds visible from a process other than the one that made them, and after a restart.
- Planted open, expired, released, duplicated, missing and stalled holds are each reported; reconciliation changes nothing.
