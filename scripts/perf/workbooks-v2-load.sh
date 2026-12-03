#!/bin/sh
# WB2-110: the Workbooks V2 performance tests, on a throwaway database and Redis you provide.
#
#   PGADMIN_URL=postgresql://postgres:pw@localhost:55432/postgres REDIS_URL=redis://localhost:56379 \
#     scripts/perf/workbooks-v2-load.sh [load|rows|imports|all] [seconds]
#
# Never point it at a real database: it creates and drops `wb_perf`. Results are written to ./perf-results.
set -eu
: "${PGADMIN_URL:?a postgres admin url for a throwaway server}"
: "${REDIS_URL:?a throwaway redis url}"
what=${1:-all}
seconds=${2:-180}
here=$(cd "$(dirname "$0")/../.." && pwd)
out="$here/perf-results"
mkdir -p "$out"
base=${PGADMIN_URL%/*}
psql "$PGADMIN_URL" -qc "drop database if exists wb_perf with (force)" -c "create database wb_perf"
# Statement statistics, so the report can say where the database's time went. Needs pg_stat_statements preloaded; without
# it the run goes on and the report's list is empty.
psql "$base/wb_perf" -qc "create extension if not exists pg_stat_statements" || true
export CI=true DATABASE_URL="$base/wb_perf" REDIS_URL
cd "$here"
pnpm --filter '@skout/api^...' build
pnpm db:migrate && pnpm --filter @skout/db apply-pending && pnpm --filter @skout/db backfill-rbac && pnpm --filter @skout/db seed-model-versions
cd apps/api
if [ "$what" = rows ] || [ "$what" = all ]; then
  ROWS_BENCHMARK=1 ROWS_BENCHMARK_REPORT="$out/rows.json" npx vitest run src/routes/workbook-v2-rows.bench.test.ts
fi
if [ "$what" = imports ] || [ "$what" = all ]; then
  IMPORT_BENCHMARK=1 WORKBOOK_IMPORT_TEST_REDIS_URL="$REDIS_URL" IMPORT_BENCHMARK_REPORT="$out/imports.json" npx vitest run src/routes/workbook-v2-imports.bench.test.ts
fi
if [ "$what" = load ] || [ "$what" = all ]; then
  LOAD_BENCHMARK=1 WORKBOOK_LOAD_REDIS_URL="$REDIS_URL" LOAD_SECONDS="$seconds" LOAD_BENCHMARK_REPORT="$out/load.json" npx vitest run src/routes/workbook-v2-load.bench.test.ts
fi
