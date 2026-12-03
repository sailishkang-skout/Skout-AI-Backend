# WB2-101: conversion reliability, verification (2 December 2026)

Written for: reviewers and the release owner. Local only: the built API with its BullMQ worker, Redis and Postgres (2 CPUs) in containers, synthetic data. **No deployed queue or worker, and no real legacy customer data.**

**Verdict: not complete.** The ticket requires a deployed queue and worker; realistic data here means synthetic data in the legacy shape.

## Acceptance (MIG-2, MIG-3)
A background job makes a new workbook from the old one (rows, mapped columns, past results at no charge) and leaves the old one untouched.

## Already there (#342, #189)
Background conversion, one per old workbook, resumable, no provider calls or charges, evidence ids kept, notes, UI with progress, failure, retry and open.

## Changed
| Found | Fix |
|---|---|
| Someone erased or deleted while a conversion ran was still copied into the new workbook | erasure and conversion share a lock; the stored plan is blanked and re-read per chunk |
| After one Redis outage, conversion answered 503 until the API restarted | the queue asks its own connection each time |
| The whole list of people was read back twice for every 500 rows | read one chunk at a time |

The mapping was not changed.

## Files
`services/legacy-workbook-conversion.service.ts`, `workers/legacy-workbook-conversion.queue.ts` and test (new), plus the erasure files under WB2-100.

## 100,000 rows
Data: 100,000 people, 2 runs, 120,000 jobs, 420,000 results, 200,000 column values; company, email, validation and phone fields, one derived and one AI column.

| Measure | Result |
|---|---|
| Time | 70 s (planning 16 s) |
| Output | 100,000 rows, 11 columns, 1,100,000 cells; no duplicate rows or columns |
| Correctness | every email and AI value and evidence id matched the source; 0 credits, holds or runs |
| Old tables | checksums of eight tables identical before and after |
| API memory (worker in the same process) | 107 MB idle to 729 MB peak; with the heap capped at 384 MB it completed in 71 s at 460 MB peak. The staging API limit is 1,024 MB |
| Database | CPU 128% average, 177% peak of 200%; 354 million rows read, 1.3 million inserted; no deadlocks |
| Status requests during conversion | median 39 ms, p95 97 ms, max 182 ms |

`enrichment_jobs` has no index on batch and prospect. Not added; worth measuring on a production-sized shared table.

## Failure behaviour
| Case | Result |
|---|---|
| Two more requests at once | answered with the same conversion |
| API and worker `kill -9` at 40,500 rows | new workbook stayed hidden; carried on 64 s after restart; completed |
| Erasure at row 16,500 of the same run (1.1 s) | 99,999 rows; no row, cell, plan entry, result, value, target or list membership left for that person |
| Redis stopped before the request | 500 (every signed-in request fails without Redis); accepted once Redis returned, after the fix |
| Redis stopped for 20 s mid-run | conversion carried on and completed |
| All attempts fail, then retry; lost job; too many rows | tests |

## Browser (Chromium, local)
Failure message and "Try converting again", success and "Open the new workbook", offered again after the converted workbook is deleted, progress on a 100,000-row conversion kept after leaving the page; no page errors. No frontend change.

## Erasure and retention
Above, and WB2-100. Retirement: WB2-102.

## Needed from others
A run on a deployed queue and worker; a run on a copy of real legacy data (approved and handled as personal data); architecture review.
