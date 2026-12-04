# Workbooks V2 performance report

WB2-110; PRD §10. Measured 1–2 December 2026.

> Newer measurements, 3 December 2026 (load in four database setups, single user, and grid frame rate including during a run): [`workbooks-v2-116-release-readiness.md`](workbooks-v2-116-release-readiness.md). The gate is still not met.

## Closure work, 2 December 2026

**Still not complete.** Under combined load at 2 database CPUs, search and the largest request still miss their target, and export start has no agreed meaning. The sections after this one are the original report, unchanged.

### What was wrong
Statement statistics (the script now creates the extension; before, the report's list came out empty) and query plans showed:
- filtered, sorted and searched pages ran with parallel workers, which on two CPUs spent up to three times the processor time of one process;
- a request with many filters looked up one cell per row per filter (about 1.7 million buffer reads for the largest request);
- search spent about half its time folding case under the database's locale.

### Changes (`workbook-rows.query.ts`)
1. Filtered and sorted queries run in one process.
2. Filters on two or more columns that need a cell to match are answered by one grouped pass over those columns.
3. `ILIKE` with a plain ASCII pattern compares under the "C" collation. Other patterns keep the database's, so accented and non-Latin text still ignores case. Known difference: an ASCII `k` no longer matches the Kelvin sign, nor `i` the dotted capital İ.

No index or database setting was added or changed. Tests compare every pair of 18 filters against each filter alone.

### Combined load, 2 database CPUs, p95 ms
Same machine, same session, 100,000 rows × 23 columns, three enrichment columns, five users, 180 s. One fresh run of unchanged `develop`, two of this change.

| Target (PRD §10) | Limit | `develop` | This change | Verdict |
|---|--:|--:|--:|---|
| 200-row window | 300 | 635 | 151, 190 | met |
| Sort | 1,500 | 1,442 | 1,253, 837 | met |
| Filter | 1,500 | 4,184 | 1,435, 1,471 | met, with under 70 ms to spare |
| Search | 1,500 | 3,353 | 1,934, 1,579 | **missed** |
| Largest request | 1,500 | 5,181 | 2,124, 1,970 | **missed** |
| Live updates | 2,000 | 1,086 | 560, 547 | met |
| Run throughput (rows/s) | | 23 | 36, 52 | |
| API peak memory (MB, whole test process) | | 634 | 671, 724 | |

Every run: no request errors, no wrong values, one charge per cell, no reconciliation findings. The load test still fails, as it should, while a target is missed.

With 8 database CPUs (`develop` / this change): window 269 / 175; filter 2,694 / 1,244; sort 1,607 / 824; search 1,459 / 1,413; largest 2,717 / 2,030 (**still missed**).

An earlier 180 s run of `develop` measured window 559, filter 4,047, search 2,581, largest 4,119. Timings vary a good deal between runs; the laptop was on battery for most of them, and other applications were running.

### Import under combined load (new, `LOAD_IMPORT=1`)
A 100,000-row, 6-column CSV imported into a second workbook during the load, one run each:

| | `develop` | This change |
|---|--:|--:|
| Import, upload to complete (limit 120 s) | 81.6 s | 35.0 s |
| Window / search / largest p95 meanwhile | 894 / 4,699 / 6,566 | 206 / 1,592 / 2,321 |
| Filter p95 meanwhile | 7,104 | 1,680 |

With an import running, filter and search also miss.

### Single user, 100,000 rows
All 34 scenarios pass before and after. **One process per query costs some of them time on an idle database** (p95 ms, before → after): sort by 3 columns 315 → 594; 5 filters + 3 sorts 305 → 604; one-character search 322 → 497; filter + sort 719 → 755; largest request 1,289 → 1,222. Writes, which this change does not touch, also moved (delete one row 18 → 44), so part of the difference is the machine.

### Grid scrolling in a browser (new)
The production web build (`develop` f65daa7) in headless Chromium at 1440 × 900 against the local API with this change, one user, a 100,000-row × 20-column workbook. Frames are counted with `requestAnimationFrame`.

| Gesture | GPU (Apple M3): FPS, p95 frame | Software rendering (SwiftShader) |
|---|--:|--:|
| Steady scroll, 15 s | 59, 18.6 ms | 59.9, 18.4 ms |
| Fast scroll | 60, 18.5 ms | 60, 18.5 ms |
| Fling through about 96,000 rows | 60, 18.4 ms | 58.1, 18.6 ms (3.3% of frames over 25 ms) |
| Sideways | 58.3, 18.5 ms | 60.1, 18.2 ms |

Grid open to first rows 0.4–0.7 s; jump to a far part of the workbook to its rows loaded 65–200 ms; window requests p95 114–230 ms. Two frames of 181 and 250 ms occurred in one GPU run. **Limits:** one fast laptop, headless, no concurrent load; the frame rate says nothing about how long cells show as loading during a fling.

### Slow run starts (found and fixed)
Starting a run on 100,000 rows usually took 12–30 s, and sometimes 60–110 s: the planner's window query took 120–180 ms instead of about 2 ms (4 of 11 runs while measuring the changes above; the original report recorded 12–99 s). The plan was reproduced by steering the planner: its anti-join read the column's cells from the whole workbook once for every 500-row window.

`workbook-run-planner.ts` now reads a page of rows in order and looks each row's cell up by its key (a materialized page and a lateral join with a limit), a plan that stayed the same under changed planner settings. Six runs after the change: starts 12.4–22.4 s, window query 1.4–1.6 ms, no slow start. Six runs are evidence, not proof. The load figures in the tables above were measured before this change.

### Other open items
- Search reads every cell of the workbook; the text index that would change that was not approved (WB2-003).
- Run workers still spend most of their statement time waiting for the run's row lock.
- Two database CPUs are shared by users and runs: a capacity decision.
- Not measured: production hardware and network, more than one API instance, a cold cache, AI and action columns under load, email delivery time.

### Export start
What a person experiences over 10,000 rows, 100,000 × 8 columns (7.9 MB), under load:

| Moment | `develop` (2 runs) | This change (3 runs, 2 CPUs) |
|---|--:|--:|
| Request accepted ("we'll email you") | 0.8, 0.3 s | 0.2, 0.1, 0.8 s |
| First byte of a download once the file is ready | 16, 46 ms | 10, 24, 17 ms |
| File ready in the background | 11.1, 15.4 s | 4.0, 6.2, 9.7 s |
| Email delivered | not measured | not measured |

**The five-second target is not claimed.** "Starts streaming within 5 s" (§10) does not describe an export that EXP-1 sends by email. Product has to say which moment is meant. The load test's `exportStart` figure is still only the server producing its first rows.

## Status

**Not complete: three of the eight targets are missed under the combined load, one more (export start) is not shown to be met, one was not measured, and the task's definition of done is not met.** Single-user results on 100,000 rows meet every target. With three enrichment columns running and five users active together, on a database the size of production's, grid reads, sort/filter/search and the largest request exceed their targets.

## Update (4 December 2026): export acceptance

Product decided that the 5-second target is for an export being accepted and queued, not for the file or the email. The load test's target is now `exportAccepted`, measured through the real queue. One run with 100,000 rows, three enrichment columns running, five users and 2 database CPUs: **accepted in 38 ms**; file ready in 6.3 s; email delivery not measured. The other targets in that run: grid window p95 331 ms (300), sort, filter and search 2,430 ms (1,500) and largest request 3,372 ms (1,500) missed; live updates 717 ms (2,000) met. Not a deployed environment. The older sections below describe the question as it stood before the decision.

## Correction (2 December 2026): export start

This report first marked export start as a pass. That was wrong. The figure used, "first rows 786–854 ms", is when the server produced its first rows, measured inside the process (`csvChunks`). Over 10,000 rows nothing streams to the person: the whole file is made in the background and then downloaded from an emailed link. What the person waits for is the file being ready, plus the email, plus opening the link:

- combined load, 2 database CPUs: 7.5–17 s until the file was ready; 8 CPUs: 5.5 s;
- a later local check with nothing else running (laptop on battery, real queue, worker and S3-compatible storage, 100,000 rows × 10 columns, 18 MB): ready 4.9, 4.9 and 5.6 s after the click;
- email delivery time was never measured.

PRD §10 says a 100k export "starts streaming within 5 s", while EXP-1 sends exports over 10,000 rows by email. Which one is meant is a product decision. The load test's `exportStart` target still checks the in-server figure and should not be read as this target being met.

## Environment

- Apple Silicon laptop (8 cores, other applications running, on mains power), Node 24. API, run workers and test clients share one process.
- PostgreSQL 16.15 in a container with **2 CPUs and 2 GiB** (`shared_buffers` 512 MB), matching production's `t4g.small` class. One load run used 8 CPUs.
- Redis 7. The data provider is a stand-in at the real provider's address answering after 100 ms. Credits are held by the non-production stand-in.
- Not production hardware, network or deployment. Timings on this machine varied by up to 2× between runs of the same test (see the ranges), so a single number is not a pass or fail on its own.

## Results against the targets

| Target (PRD §10) | Single user, 100k rows | Combined load, 2 DB CPUs | Combined load, 8 DB CPUs | Verdict |
|---|---|---|---|---|
| 200-row window < 300 ms p95 | 36–119 ms | **457–926 ms** (final-code run: 710) | 166 | **Fails at 2 CPUs** |
| Sort, filter, search < 1.5 s p95 | 49–1,358 ms (worst: filter + sort) | **2,243–9,910 ms** (final-code run: 5,103 for filters) | 1,433 | **Fails at 2 CPUs** |
| Largest request (10 filters + 3 sorts) < 1.5 s p95 | 1,479 ms (before: 1,847) | **3,518–6,661 ms** (final-code run: 4,116) | 1,856 | **Fails** (borderline alone; fails at 8 CPUs) |
| 100k CSV import < 2 min | 29.6–54 s; 20–39 s on reruns | not measured under load | not measured | Pass |
| Live updates within 2 s | n/a | p95 1,081–1,804 ms (final-code run: 1,288; max 4.5 s) | 533 | Pass at p95 |
| 100k CSV export starts within 5 s | later check: file ready 4.9, 4.9, 5.6 s after the click, before email | whole 7.9 MB file ready in 7.5–17 s; first rows inside the server 786–854 ms | whole file ready 5.5 s | **Not shown to be met** (corrected, see below) |
| Skout processing per row < 50 ms | 13–17 ms per row (one row at a time, provider answering at once) | n/a | 14 ms | Pass |
| 60 FPS grid scrolling | **Not measured** | | | Deferred to the end-to-end pass |

"Final-code run" is the run made with exactly the code in this change. Two other 2-CPU runs after it used a run-planner variant that was dropped because it gave no measurable gain; their ranges are shown to show the variation.

Grid windows and sort/filter figures under load include time waiting for the database's two CPUs, which are shared with the run workers and the other four users. Rates: 5 users acting every 0.25–0.75 s (a heavier pace than people keep; the PRD sets none), three columns processing 30–60 rows a second together.

### Single user (`workbook-v2-rows.bench`, 100 samples a scenario)

34 of 34 scenarios pass. Slowest p95s: 10 filters + 3 sorts 1,479 ms; filter + sort 1,358 ms; search, one character 1,368 ms; sort 3 columns last page 607 ms. Windows: 36–58 ms p95 alone, 119 ms with 5 concurrent requests. Before this change the 10 + 3 request failed at 1,847 ms.

### Imports (`workbook-v2-imports.bench`)

| Scenario | Total | Rows per second |
|---|--:|--:|
| 100k rows, deduplicated by email | 31.6 s (reruns 36.6 and 39.1 s) | 2,400–3,200 |
| 100k rows, 47.7 MB, no deduplication | 54 s (reruns 28.5 and 43.3 s; first baseline 21 s) | 2,000–5,000 |
| 100k rows against 100k existing, by LinkedIn | 29.6 s (reruns 12.9 and 13.8 s) | 3,400–8,600 |

Peak API memory growth 78–248 MB. Reading the workbook during an import stayed under 120 ms.

## Combined-load behaviour that did hold

Over a 187 s run with three columns on 100,000 rows, a worker replaced half way, five users, one live follower and one export:

| Check | Result |
|---|---|
| Values in cells | 5,587 found cells checked: **0 wrong**, none in another column's cell |
| Charges | 6,587 ledger entries for 6,587 distinct cells: **no double charge**, through the worker restart |
| Reconciliation (WB2-111) of that run | **0 findings** |
| Provider limit (3,000 a minute) | Peak 714–1,085 calls in a calendar minute |
| Errors in user requests | 0; live updates never needed a full reload |
| API memory | Peak 622–815 MB resident (whole test process) |

## Bottlenecks found

| Finding | Evidence | Action | Result |
|---|---|---|---|
| Counting rows being worked on walked every pending row, on every change poll | 105 ms mean × 412 calls in 120 s; 43 s of database time | Partial index (migration 0198) | 105 ms → 0.05 ms |
| Every row window counted all 100,000 rows | 24 ms × 351 calls | Use the workbook's maintained row count | Query removed |
| Plan compilation on short sorted and filtered queries | 63 ms on the largest request | `jit` off for them | Removed |
| Run workers wait on the run's row lock | 881–1,606 s of statement time in 120–180 s runs, almost all waiting | **Not fixed.** The wait follows a busy database; taking the lock later risks deadlock with cancel | **Open** |
| 2 database CPUs shared by user queries and runs | Same test at 8 CPUs passes three of four latency targets | **Not fixed**: capacity decision | **Open** |
| Starting a run on 100,000 rows takes 12–99 s while the database is busy (5 s for a preview on settled data) | 1,202 window queries; plan sometimes sorts the whole workbook (70–575 ms a window) | Tried a cell-lookup rewrite and an extra index: no gain end to end, so **not shipped** | **Open** |
| Search scans every cell of the workbook | 300–2,600 ms | **Not fixed**; needs the trigram index WB2-003 did not approve | **Open** |
| An index on cells by column | Little gain, +26% cell storage | Not added | |
| Provider throttle counts calendar minutes | A burst across a minute boundary could reach twice the limit | Not changed | Low, open |
| Two worker job slots per API instance for any number of running columns | All three columns progressed | Not changed | Open |

Verified, no change needed: the grid reads server-side windows of 200 rows (the rows API is the only source; frontend tests cover windowed loading); no N+1 pattern was found in reads (a window is five queries); a worker restart and retries created no duplicate processing or charge.

## Not measured

- **60 FPS scrolling and frontend responsiveness** (real browser). Agreed to leave for the full end-to-end pass.
- CSV import and export together with the combined load, AI and action columns under load, more than one API instance, a cold cache, production hardware, a deployed queue.

## Reproduce

```bash
PGADMIN_URL=postgresql://postgres:pw@localhost:55432/postgres REDIS_URL=redis://localhost:56379 \
  scripts/perf/workbooks-v2-load.sh [load|rows|imports|all] [seconds]
```

It creates and drops a `wb_perf` database; use a throwaway server. Settings for the load test: `LOAD_SECONDS`, `LOAD_ROWS`, `LOAD_USERS`, `LOAD_PROVIDER_LATENCY_MS`, `LOAD_PROVIDER_PER_MINUTE`. The load test fails while any target is missed. Raw results (measurements only) are in `docs/reports/data/`: `rows` and `imports` before and after, `load` before and after at 2 CPUs, and at 8 CPUs.
