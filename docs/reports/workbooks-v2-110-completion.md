# WB2-110 completion report: performance under combined load (3 December 2026)

Written for: reviewers and the release owner. All measurements are local (laptop, containers), not production or staging.

**Is the task complete? No.** Search and the largest request miss their 1.5 s target under combined load, and export start has no agreed meaning.

| Item | |
|---|---|
| 1. Acceptance criteria | A 100k-row workbook with 3 enrichment columns running and 5 users scrolling and filtering meets PRD §10: 60 FPS; 200-row window < 300 ms p95; sort and filter < 1.5 s; import < 2 min; < 50 ms processing a row; live updates ≤ 2 s; export starts within 5 s |
| 2. Already implemented (#345) | Windowed grid, indexes and query fixes, load, rows and import benchmarks, report |
| 3. New changes | One process for filtered and sorted queries; grouped pass for multi-column filters; "C" collation for ASCII patterns; a run planner query that cannot fall into the slow plan; load script collects statement statistics; optional import under load |
| 4. Files | `services/workbook-rows.query.ts`, `services/workbook-run-planner.ts`, `routes/workbook-v2-rows.routes.test.ts`, `routes/workbook-v2-load.bench.test.ts`, `scripts/perf/workbooks-v2-load.sh`, `docs/reports/workbooks-v2-performance.md`, `docs/reports/data/wb2-110-closure-*.json` |
| 5. Tests run | Rows, views, exports and runs suites; full suite in the commit hook; load (before, after, 8 CPUs, with import); rows benchmark before and after; browser scrolling |
| 6. Before and after | Tables in `workbooks-v2-performance.md`, "Closure work". Window p95 635 → 151/190 ms; filter 4,184 → 1,435/1,471; search 3,353 → 1,934/1,579; largest 5,181 → 2,124/1,970; throughput 23 → 36/52 rows/s |
| 7. External dependencies | Product: what "export starts within 5 s" means. Infrastructure: database CPU capacity. WB2-003 owners: whether a text index may be added |
| 8. Blockers | Search and largest request targets; export start definition; nothing measured on a deployment |
| 9. Complete? | **No** |

Trade-off to accept: on an idle database some single-user queries are slower than before (up to about twice), all still within target.
