# WB2-090 and WB2-091: verification, 2 December 2026

Local integration only: real Redis, a MinIO server with a versioned bucket, a Mailpit SMTP server and a throwaway Postgres, with the API and its worker running. **This is not staging or production verification:** no Google Cloud Storage, no mail provider, no deployed queue. A staging environment exists (see `docs/ops/workbooks-v2-exports-staging-verification.md`); nothing was run against it.

## Found and fixed
| Found | Shown by | Fix |
|---|---|---|
| A stored export with no identifying column (for example names only) survived the person's erasure | failing test before the fix | every stored export of a workbook that holds the person is removed |
| If deleting the file failed, it stayed downloadable | failing test | downloads are refused first; deletion is retried by the sweep |
| A file stored by a job that then died could never be found again | failing test | its key is recorded before it is written |
| In a versioned bucket a delete left every version, and the bucket has no rule that expires old versions | `purge-object.s3.test.ts`; `infra/lib/constructs/skout-storage.ts` | every version and delete marker is deleted |
| After one Redis outage, large exports answered 503 until the API restarted | live run; failing test | the export queue asks its own connection each time |
| Invisible characters outside the earlier classes (for example U+034F, U+3164, U+2800) could precede a formula unprefixed | unit tests | added to the guard |

## Erasure on the deployed storage
- Access to an export is refused as soon as the erasure marks it, whatever storage does.
- Physical deletion is shown only against MinIO (versioned) and in unit tests. Not shown on Cloud Storage.
- If soft delete is on for the staging bucket (the Cloud Storage default; Terraform sets no policy), a deleted export stays restorable by a storage administrator for 7 days. **Erasure is not physically complete until that ends**, unless soft delete is turned off.

## Local integration results
| Check | Result |
|---|---|
| `scripts/verify/workbooks-v2-exports-staging.mjs`, 10,001 rows | 19 of 19 passed; bucket afterwards held only the kept export, one version |
| Mail server received the ready emails | yes (Mailpit) |
| Storage down for one attempt | ready on retry; 1 email, 1 notification, 1 version |
| Storage down for all attempts | failed; no email, 1 notification |
| Queue down, then back | refused while down (see below), accepted afterwards without a restart |
| API and worker killed at 100,000 rows | recovered 66 s after restart; 100,001 lines; 1 email, 1 notification, 1 version |
| 100,000 rows of one short column | ready in 3.4 s; API memory 265 MB before, 359 MB peak. Wider files were not measured here |
| Download abandoned part-way, then repeated | complete |
| Eight days later | 410; no version or delete marker left; key cleared |

## Spreadsheets
- **Google Sheets**, by converting the CSV on upload through Drive: no cell of the export computed. A control file without the prefix did compute (`=1+1` became `2`). Sheets hides the leading `'`. It also turned the text `007` into the number 7, which the CSV cannot prevent. File > Import in the web app was not tried.
- **Microsoft Excel: not tested.** It was not available. Excel with `;` as list separator splits a comma file differently and could treat text after a `;` inside a value as a new cell; this was not tested and is not guarded against.
- The export has no byte order mark, so Excel opening it by double-click may show non-English letters wrongly. Not changed.
- Negative numbers and `+` phone numbers are prefixed, as EXP-2 requires for those leading characters.

## Consistency
EXP-1 to EXP-4 state no point-in-time requirement. Row ids and order are fixed at the start; a cell edited during an export may show its newer value. Unchanged.

## Not covered by this work
- With Redis down, every signed-in request answers 500, exports included. Platform behaviour, not changed here.
- `lib/redis.ts` remembers a failed connection for the life of the process; other features that use it were not examined.
- Import files in a versioned bucket keep old versions after erasure (a rewritten skipped-rows report, a cancelled upload). Same cause as above; imports were not changed.
