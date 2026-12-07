# Workbooks V2 performance report

WB2-110; PRD §10. Measured 1–2 December 2026.

> Newer measurements, 3 December 2026 (load in four database setups, single user, and grid frame rate including during a run): [`workbooks-v2-116-release-readiness.md`](workbooks-v2-116-release-readiness.md). The gate is still not met.

## 7 December 2026: run starts fixed; grid targets still missed

Written for: engineering reviewers, the product owner and whoever decides database capacity. Local only; nothing deployed.

### A regression, found and fixed
**On `develop` 4cc7db3e, starting a run on 100,000 rows took 226–304 s per column** (earlier reports: 12–30 s). The cause was the change that stopped a re-imported person being charged twice (#386): for rows not linked to a Skout person it searched earlier cells by text inside `internal_provenance`, with no workbook filter, so it **scanned every partition of `workbook_cells` (every workspace's cells) once for each 500 rows of a preview**, and once per row for rows that had waited on another column.

Fix: the workspace's own paid cells are read once per preview and once per 100-row chunk, naming its workbooks, and the matches are then read by primary key (`workbook-reuse.service.ts`). No index, migration or setting. Matching rules are unchanged, except that at most the 20 newest cells per question are considered, and a value another run stores while a chunk is working is seen from the next chunk.

| Run start, three columns | s |
|---|--:|
| `develop` | 226, 281, 304 |
| Rejected: an index on a key stored in the cell | 207, 302, 305 |
| Fix, four runs | 16–23 |

The index attempt was removed: the database did not use it under load, and in-place (HOT) cell updates fell from 100% to 0%. With the fix they are 100%.

### Combined load after the fix: p50 / p95 / p99, ms
100,000 rows, three enrichment columns running, five users, one live follower, one export, a worker replaced half way. PostgreSQL 16.15 in a container (2 GB, `shared_buffers` 512 MB), Redis 7, API, workers and clients in one Node 24 process, stand-in provider at 100 ms. Apple M3 laptop (8 cores, 16 GB) with a browser, chat app and development containers running. **Bold** misses the p95 target.

| Request (p95 target) | 2 CPUs, battery, 180 s | 2 CPUs, battery, 600 s | 2 CPUs, mains, 180 s | 4 CPUs, mains, 180 s |
|---|--:|--:|--:|--:|
| 200-row window (300) | 50 / 168 / 280 | 52 / 215 / 446 | 65 / **311** / 487 | 56 / 201 / 327 |
| Sort (1,500) | 484 / 991 / 1,409 | 495 / **1,516** / 2,012 | 564 / **1,913** / 2,423 | 410 / 766 / 1,081 |
| Filter (1,500) | 740 / **1,634** / 2,020 | 916 / **2,225** / 3,904 | 995 / **3,321** / 4,234 | 609 / 1,025 / 1,428 |
| Search (1,500) | 807 / **2,023** / 3,423 | 975 / **2,056** / 2,537 | 1,111 / **2,493** / 3,737 | 683 / 1,113 / 1,329 |
| Largest, 10 filters + 3 sorts (1,500) | 1,151 / **2,406** / 3,303 | 1,273 / **2,440** / 3,522 | 1,612 / **4,971** / 5,239 | 1,004 / **2,189** / 2,430 |

Every run: no wrong values, one charge per cell, no reconciliation findings, live updates p95 under 0.6 s, under 20 ms of Skout time a row. User requests had no errors (the 600 s run's 28 recorded errors were the export sampler cancelling exports that had already finished; the sampler has since been corrected; the repeat below ran it without errors). The 100,000-row import was **not** part of these runs.

- **The same code varied up to twofold between runs.** Filter, search and the largest request missed at 2 CPUs in all three; sort and window sat on both sides of their limits.
- The one 4-CPU run here met every target except the largest request. **The repeat below did not reproduce that.**
- The run before the fix measured better (window 116, sort 701, filter 1,366, search 1,240, largest 1,693). **It is not comparable:** its run starts held the measurement back about 13 minutes, long after the data had been loaded, and its rows-per-second figure counted work done in that time. The grid queries are unchanged.

### Repeat, 18:27–18:55: 2, 4 and 8 database CPUs back to back
Same code and machine, **on battery** (45% falling to 22%). p95 ms; **bold** misses.

| Request (p95 target) | 2 CPUs, 180 s | 4 CPUs, 180 s | 8 CPUs, 180 s | 8 CPUs, 600 s |
|---|--:|--:|--:|--:|
| 200-row window (300) | 151 | 212 | 149 | 229 |
| Sort (1,500) | 799 | 972 | 726 | 1,067 |
| Filter (1,500) | **1,599** | **1,873** | 879 | 1,410 |
| Search (1,500) | **1,531** | 1,392 | 844 | **1,566** |
| Largest (1,500) | **1,955** | **1,801** | 1,293 | **2,268** |

No wrong values, one charge per cell, no reconciliation findings and no request errors in any of the four.

- **The 3-minute run at 8 CPUs met every target. The 10-minute run at 8 CPUs did not** (search and the largest request). The longer run has three times the samples.
- **4 CPUs was no better than 2 for filter.** More database CPUs alone have not been shown to meet the targets.
- API, run workers and test clients share one Node process here; whether that limits the result was not measured.
- Export acceptance in the 600 s run: queued p50 71, p95 371, p99 632 ms (n 56); direct download p50 1.6 s, p95 4.3 s, p99 4.6 s (n 28).

### Export acceptance, 600 s run (server-side)
| Request | n | p50 | p95 | p99 |
|---|--:|--:|--:|--:|
| 100,000 rows: queued, to be emailed | 57 | 42 ms | 298 ms | 330 ms |
| Searched, 5,044 rows: direct download, not queued | 28 | 1.9 s | 4.6 s | **5.8 s** |

The second is slow because counting a search's matches is the search itself. Product has not said whether the 5-second target covers it. File ready 4.6 s; email delivery to an inbox not measured.

### Grid queries: what was tried
Single queries on an idle 2-CPU database: search 308–346 ms, filter and sort 237–242, three sorts 361–379, largest 448. Each filtered or sorted column is another read of the workbook's partition. All variants returned identical results; none was adopted.

| Idea | Result |
|---|---|
| One read for the filter and sort columns | 6–19% faster alone: within run-to-run noise under load |
| One read for three sort columns | 29% faster; the load test's sort uses one column |
| The same for the largest request | slower (448 → 538 ms) |
| `strpos(lower())` instead of `ILIKE` for search | slower (346 → 543 ms) |

### Still needed
| Decision | Recommendation | Owner |
|---|---|---|
| Database capacity | Do not buy capacity on this evidence. Measure on a production-like environment, with the API and workers apart from the load clients, for at least 10 minutes a run | infrastructure (not named) |
| Search text index | Not yet. It adds to every cell write. Revisit with production-like figures | WB2-003 owners |
| Largest request | Needs further engineering or an approved exception; neither capacity nor the tries above fix it | product and engineering |

Raw results: `data/wb2-verify-*.json`.

## Follow-up, 3–4 December 2026: 100,000 rows under load and in a browser

**Not complete.** One cause of slow requests under load is fixed. Sort, filter, search and the largest request still miss their target under the combined load. Everything below is local; nothing was deployed or enabled.

### Where it was measured
- Apple M3 laptop (8 cores, 16 GB) **on battery, 65% falling to 34%**, with a browser, chat and editor open and other development containers running (one using up to 0.6 of a core).
- PostgreSQL 16.15 in a container, **2 CPUs, 2 GB**, `shared_buffers` 512 MB; Redis 7; API, run workers and test clients in one Node 24 process with the default pool of **10 database connections**; stand-in provider at 100 ms.
- 100,000 rows × 23 columns, three enrichment columns running, five users, one live follower, one export, 180 s; a worker replaced half way. "With import" adds a 100,000-row CSV import into a second workbook.
- Code: `develop` 3af67f48 (stand-in credit holds), and the branch with shared credit holds (#380, aa7ad465), without and with this change.
- **This machine was about twice as slow as earlier the same day.** The same `develop` measured then: window 95, sort 481, filter 780, search 849, largest 1,174 ms ([release readiness](workbooks-v2-116-release-readiness.md)). Compare columns within the table below only.

### Combined load, p95 ms
**Bold** misses the target. One run per column.

| Target (PRD §10) | Limit | `develop` | #380 | #380 + fix | #380 + fix, again | #380, with import | #380 + fix, with import |
|---|--:|--:|--:|--:|--:|--:|--:|
| 200-row window | 300 | 228 | **513** | 216 | 250 | **610** | **505** |
| Sort | 1,500 | 1,087 | **2,105** | **1,852** | **2,827** | **2,897** | **2,768** |
| Filter | 1,500 | **1,985** | **2,717** | **3,291** | **2,893** | **4,364** | **4,286** |
| Search | 1,500 | **1,604** | **2,097** | **2,285** | **1,886** | **3,626** | **3,938** |
| Largest request | 1,500 | **2,169** | **2,453** | **2,209** | **2,315** | **5,072** | **6,230** |
| Live updates | 2,000 | 589 | 840 | 583 | 582 | 996 | 771 |
| Skout processing per row | 50 | 16.7 | 17.9 | 18.9 | 20.1 | 20.7 | 20.8 |
| Import of 100k, upload to complete | 120 s | | | | | 54.7 s | 69.1 s |
| Rows processed a second | | 39 | 26 | 27 | 25 | 20 | 17 |
| Connections waiting on a lock, mean / peak (pool of 10) | | 3.8 / 9 | 4.7 / 9 | 0.4 / 1 | 0.5 / 2 | 4.4 / 8 | 0.5 / 3 |
| Database CPU, mean / peak (limit 200%) | | 133 / 209 | 144 / 277 | 145 / 237 | 153 / 298 | 155 / 250 | 157 / 215 |

p50 and p99 for every request kind are in `data/wb2-blocker2-*.json`; for #380 + fix (first run) window 54 / 349, sort 910 / 2,135, filter 1,183 / 3,693, search 1,212 / 2,713, largest 1,215 / 3,052.

### Root causes

| Failure | Cause | State |
|---|---|---|
| Row-run lock waits; slow windows under load | A block's five rows each opened a write transaction that locks the run's row, so they queued **in the database**, each holding one of the process's 10 connections, which people's requests share. `select … from workbook_runs … for update` took 653 s (`develop`) and 845 s (#380) of statement time in one run | **Fixed**: a block's run-locking writes take turns in the process (`inTurns` in `workbook-run-engine.ts`). The locks, their order and each transaction are unchanged. The statement left the 15 most expensive |
| Sort, filter, search and largest request | Each reads whole columns: a sequential scan of the 2,000,000-cell partition for each sorted or filtered column; search compares every cell; the largest request reads 862,754 matching cells. Alone on 2 CPUs, warm: sort 174–187 ms, filter 274–299, search 324–347, largest 543–586. Under load they share two database CPUs with five users and the runs | **Open** |
| Run start (preview and start, 14–24 s under load) | The preview plans all 100,000 rows in windows of 500; the start plans them again under the workbook's lock and writes 100,000 run rows | **Open**; PRD sets no limit |
| Fewer rows a second with shared holds (39 → 26) | Each charge keeps the workspace's wallet row locked to the end of the row's write, and sums open holds; the wallet lock took 59–74 s of statement time a run | **Open**; shared billing, for its owner. Per-row processing stays within target |

**Change:** `apps/api/src/services/workbook-run-engine.ts` only, with a test that fails without it (five write transactions at once before, one after). **No migration, index or setting. No frontend change.**

### Browser, 100,000 rows × 21 columns
Production web build, Chromium 149 headless at 1440 × 900, Apple M3 GPU, **one user**, same database limits. The second column has one enrichment column running; **the five-user combined load was not running behind the browser.** Reproduce: `scripts/perf/workbooks-v2-browser.mjs`. Raw: `data/wb2-blocker2-browser-*.json`; CPU profiles of the fling: `data/wb2-blocker2-browser-*.cpuprofile.gz` (open in Chrome DevTools).

| | Quiet | While a run updates cells |
|---|--:|--:|
| Frames a second: steady, fast, fling (35,795 rows), sideways | 60, 60, 60, 60 | 60, 60, 60, 60 |
| Frame time p95 / longest | 17.7 / 34.1 ms | 17.7 / 33.3 ms |
| Long tasks (over 50 ms) | none | none |
| Main thread idle during the fling (CPU profile) | 88.6% | 87.9% |
| JavaScript heap after forced collection: opened → after fling → end | 9 → 99 → 104 MB | 10 → 99 → 103 MB |
| DOM nodes: opened → end | 749 → 778 | 751 → 780 |
| Window requests during the 30 s fling, p50 / p95 | 358; 29 / 94 ms | 358; 28 / 81 ms |
| Jump to a far, unloaded row until its rows arrive | 80–149 ms | 93–207 ms |
| Search, typed to rows | 0.8–1.1 s | 1.1–1.3 s |
| Live updates, cell written to browser, p50 / p95 / max | | 263 / 521 / 1,205 ms (1,108 cells) |
| Open to first rows | 0.9 s | 0.9 s |

No frontend bottleneck was found that costs frames. Two things to watch: loaded windows stay cached for five minutes, so heap grows with the distance scrolled (about 90 MB for 36,000 rows; release afterwards was not measured); every window flung past is requested. React render counts were not measured (production build). Editing, selection, copy and paste, undo and saved views were not re-exercised in a browser; their code did not change. Software rendering was not repeated.

### Export, as a person waits
100,000 rows over the 10,000 limit, so the file is made in the background.

| Moment | Browser, quiet (every column, 30 MB) | Browser, a run working | Combined load, API (8 columns, 7.9 MB; the five runs of #380, with and without the fix and an import) |
|---|--:|--:|--:|
| 1. Click Export → progress shown / request accepted | 121 ms | 101 ms | 58–995 ms |
| 2. Click → file ready | 12.6 s shown | 12.5 s shown | 5.9–19.1 s (17.8–19.1 s with an import) |
| 3. Click Download → file saved / first byte once ready | 131 ms | 113 ms | 11–399 ms |

The screen asks for the export's state every 2 s. Email delivery was not measured.

**Product decision needed.** PRD §10: "A 100k-row CSV export starts streaming within 5 s". EXP-1: exports over 10,000 rows "are emailed as a link". The two do not describe one moment. If it means visible progress, it is met (about 0.1 s, one user). If it means the file is ready or downloading, **it is not met**. A direct streamed download for large exports would change EXP-1. Decision: ______ By: ______

### Integrity during the load runs
Six runs: 29,360 found cells checked, **0 wrong**; in every run charges equal distinct charged cells, reconciliation reports **0 findings** and user requests had **0 errors**, with a worker replaced half way. Tenant isolation, row ordering and pagination, export cancel and retry are covered by the test suite, not by the load run.

### Targets now

| Target | Under the combined load, with this change |
|---|---|
| 200-row window < 300 ms | met in two runs; **missed with an import** |
| Sort, filter, search, largest < 1.5 s | **missed** |
| Import < 2 min | met |
| Live updates ≤ 2 s | met |
| Under 50 ms a row | met |
| Export starts within 5 s | **not decided** |
| 60 FPS | met with one user and one column running; **not measured under the combined load** |

### Next, in order

| Blocker | Next step | Owner |
|---|---|---|
| Search | The text index of [the experiment](workbooks-v2-search-index-experiment.md): a typical single search 310–370 → 12–19 ms, +30% cell storage, slower cell writes | decision of WB2-003 (not named) |
| Sort, filter, largest | Try answering filters and sort keys in one pass over the cells (**not tried**); measure again | engineering |
| Two database CPUs | Capacity decision; measure on a production-like environment on stable hardware | infrastructure (not named) |
| Export definition | Decide, above | product (not named) |
| Wallet lock per charge | Review how long a charge holds the wallet | SahilPreet (shared billing) |
| Run start | Avoid planning every row twice | engineering |
| Browser under the combined load; repeat all runs on mains power | Measure | engineering |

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
