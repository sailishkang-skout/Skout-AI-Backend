/**
 * WB2-111: says whether the nightly reconciliation has been clean for the days the release gate asks for. Reads only.
 *
 *   pnpm --filter @skout/api workbooks:reconciliation-gate
 */
import { createDb, latestReconciliationRuns, workbookCleanDays } from "@skout/db";
import { loadEnv } from "./config/env.js";

async function main() {
  const config = loadEnv();
  if (!config.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const { db, sql } = createDb(config.DATABASE_URL);
  try {
    const runs = await latestReconciliationRuns(db, 100);
    const result = workbookCleanDays(runs.map((r) => ({ startedAt: new Date(r.startedAt), triggeredBy: r.triggeredBy, summary: (r.summary ?? null) as never })));
    console.log(JSON.stringify(result, null, 2));
    if (!result.met) process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

void main();
