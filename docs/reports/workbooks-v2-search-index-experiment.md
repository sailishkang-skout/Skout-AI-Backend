# Search text index: experiment and decision needed (WB2-110, 3 December 2026)

Written for: whoever decided in WB2-003 not to add a text index, and the release owner. **No index has been added.** Measured locally on 3.2 million cells (single queries) and with the combined load (one run each), PostgreSQL 16 with 2 CPUs.

```sql
create extension if not exists pg_trgm;
create index on workbook_cells using gin (((value #>> '{}') collate "C") gin_trgm_ops)
  where jsonb_typeof(value) in ('string','number','boolean');
```

It serves plain ASCII searches only (the query compares those under "C"), and none of fewer than three characters.

## Single queries
| | Without | With |
|---|--:|--:|
| Search, typical word | 310–370 ms | 12–19 ms |
| Search, very common substring | 359 ms | 121 ms |
| Search, two characters | 370 ms | 405 ms |
| Cell storage | 688 MB | 895 MB (+30%) |
| Insert 140,000 cells | about 1.2 s | about 3.8 s |
| Update 5,000 cells | about 22 ms | about 67 ms |
| Building it | | 6 s; blocks writes to the table meanwhile |

Results were identical with and without.

## Combined load, p95 ms (limits: window 300; sort, filter, search, largest 1,500)
| | Without (two runs) | With (one run) | With, and a 100k import (one run) | Without, and the import (one run) |
|---|--:|--:|--:|--:|
| Window | 151, 190 | 166 | 268 | 206 |
| Sort | 1,253, 837 | 1,116 | **2,060** | 1,102 |
| Filter | 1,435, 1,471 | **2,243** | **2,363** | **1,680** |
| Search | **1,934, 1,579** | 346 | 523 | **1,592** |
| Largest request | **2,124, 1,970** | **1,872** | **2,229** | **2,321** |
| Import (limit 120 s) | | | 55 s | 35 s |

## Reading
The index puts search well within target. It does **not** fix the largest request. Filter and, with an import, sort came out worse; whether that is the index's write cost or run-to-run variation is not known from one run each. These runs also include the later run-planner change, which the "without" runs do not.

## Decision
Add it / not: ______  By: ______  Date: ______

Before adding: repeat the load runs; plan how to build it on a live partitioned table; confirm `pg_trgm` is allowed on the production database.
