# WB2-100: legacy archive safety, verification (2 December 2026)

Written for: reviewers and the release owner. Local only: real API, Postgres, Redis and Chromium on one machine. **Nothing was run on staging or production.**

**Verdict: not complete.** Retention is not approved, nothing is verified on a deployment, and the architecture review (ADR 0023) is unsigned.

## Acceptance (MIG-1, MIG-4)
Old workbooks are an archive: the old grid opens, results export, nothing runs; run and activate routes answer 409 pointing to Convert.

## Already there (#342, #189, #343)
Per-workspace archive on the V2 switch, 409 on old writes and the assistant tool, queued runs ended, archive list and CSV export, erasure of old results and column values.

## Changed
| Found (reproduced by a failing test or live) | Fix |
|---|---|
| A person known only by an address an old run found was not erased | the request finds them through old results |
| AI-column evidence about an erased person stayed | deleted |
| Erasure shortened a part-finished run's targets, so resuming skipped someone | places are blanked instead; the runner skips them |
| The old grid of a run with more than 65,535 people answered 500 | people are read in batches |
| V2 could be switched on in production, leaving old workbooks read-only with no new runs | refused unless explicitly accepted |

Erasure also now removes the person from lists old runs used (otherwise a later conversion could bring them back). This is a behaviour change to approve.

## Files
`services/workbook-erasure.service.ts`, `legacy-workbook-erased.ts` (new), `legacy-workbook-data.ts`, `legacy-workbook-archive.service.ts`, `legacy-workbook-access.ts`, `workbook-run.service.ts`, `workbook-run.runner.ts`, `workbooks-v2-switch.ts` and test (new), `routes/cops-access.routes.ts` and test, `routes/workbook-v2-archive.routes.test.ts`. No frontend change.

## Checks
| Check | Result |
|---|---|
| Browser: owner opens the old grid, exports, old screen has no write buttons; direct activate | passed; 409 `WORKBOOK_ARCHIVED` |
| Browser: person erased, grid and export | gone from both |
| Browser: viewer (custom role with `enrichment:read`) | Open only; export and convert 403 |
| Browser: 390 px | Open only (view-only below 1280 px), no horizontal overflow |
| Other workspace | 404 on get, export and convert (tests) |
| 100,000-row run: old grid | 2.0 s, 35 MB from the API; opens in Chromium in 2.5 s |
| 120,000 run rows: export | 12.3 s, 35 MB; API memory 450 to 897 MB |
| Staging | not run |

## Erasure and retention
See "Erasure in old workbooks" in `docs/api/workbooks-v2-legacy.md`, including what is not reached (activation records, names in text about others, downloads, backups). **No retention period is approved**; a proposal is in the removal runbook. No historical data was removed.

## Needed from others
Retention decision (data owner, legal); decision on whether activation records should be erased; architecture review; staging verification.

(100k conversion: see WB2-101. Retirement gate: see WB2-102.)
