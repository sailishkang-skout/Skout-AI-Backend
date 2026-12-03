# Request to the shared billing team: credit holds for Workbooks V2

Written for: the owners of the shared reservation system (SahilPreet; interface review by Sahil Sawal). **Not yet agreed.** A proposed implementation now exists for review, switched off: see below.

## Proposed implementation (3 December 2026)

Everything in the table below is implemented, and the in-memory stand-in is removed: outside production runs use the shared holds; production stays off until `WORKBOOK_CREDIT_HOLDS=shared` is approved. How it works: [`workbooks-v2-billing.md`](workbooks-v2-billing.md).

| Question below | Proposed answer, for the owner to accept or change |
|---|---|
| 1. Extend `credit_holds`, or a separate table? | Extended: one table keeps one wallet total |
| 2. Heartbeat, or sweeper skipping runs? | Both: the heartbeat extends the hold, and the sweeper also skips a run whose worker lease is live |
| 3. Who delivers the reconciliation checks? | Delivered with it |

| Acceptance below | Evidence | Limit |
|---|---|---|
| Engine scenarios pass against the real system, including a killed worker, retries and duplicate delivery | `workbook-v2-runs.engine.test.ts`, which uses only the shared holds | Tests on a local Postgres, stand-in providers |
| Holds visible from another process and after a restart | `scripts/workbook-billing-integration.ts`: the API and workers killed outright, restarted, the same hold read and settled | Local processes; no deployed environment, no two API servers |
| Planted open, expired, released, duplicated, missing and stalled holds are reported; reconciliation changes nothing | `workbook-shared-holds.db.test.ts`, `workbook-reconciliation.test.ts` | |

Found while building it: with stored holds, a killed worker's hold stayed open after the run finished or was cancelled. The next worker now frees it, and a cancel frees it at once.

The rest of this page is the request as it was written before the proposal.

## Why it blocks release
- Workbooks V2 runs cannot start in production until the proposal above is approved and switched on.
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
