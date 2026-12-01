/**
 * WB2-102: reports whether the old workbooks may be removed, and records an approval. It removes nothing.
 *
 *   pnpm --filter @skout/api legacy-workbooks:retirement
 *   pnpm --filter @skout/api legacy-workbooks:retirement -- --approve "<name or address>"
 */
import { createDb } from "@skout/db";
import { loadEnv } from "./config/env.js";
import { RETIREMENT_TARGETS, RetirementRefused, approveRetirement, retirementStatus } from "./services/legacy-workbook-retirement.service.js";

async function main() {
  const config = loadEnv();
  if (!config.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const { db, sql } = createDb(config.DATABASE_URL);
  try {
    const at = process.argv.indexOf("--approve");
    const status = at === -1 ? await retirementStatus(db, config) : await approveRetirement(db, config, process.argv[at + 1] ?? "");
    console.log(JSON.stringify({ status, targets: RETIREMENT_TARGETS, approved: at !== -1, removed: false }, null, 2));
  } catch (error) {
    if (!(error instanceof RetirementRefused)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

void main();
