# Workbooks V2 performance report

WB2-110; PRD §10. Measured 1–2 December 2026.

## Status

**Not complete: three of the eight targets are missed under the combined load, one more (export start) is not shown to be met, one was not measured, and the task's definition of done is not met.** Single-user results on 100,000 rows meet every target. With three enrichment columns running and five users active together, on a database the size of production's, grid reads, sort/filter/search and the largest request exceed their targets.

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
