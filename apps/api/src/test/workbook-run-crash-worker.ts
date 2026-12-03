/**
 * A run worker for the crash test, started as its own process so it can be killed outright. Prints a line as each
 * provider call starts and after each row's answer is kept.
 */
import { createDb } from "@skout/db";
import { loadEnv, type Env } from "../config/env.js";
import { createStubWorkbookCreditHolds } from "../services/workbook-credit-holds.js";
import { processRunChunk } from "../services/workbook-run-engine.js";
import { createSharedWorkbookCreditHolds } from "../services/workbook-shared-holds.js";
import { RUN_TEST_PROVIDERS, fakeFetch } from "./workbook-run-providers.js";

const [workspaceId, runId] = process.argv.slice(2);
const config = { ...loadEnv(), ...RUN_TEST_PROVIDERS } as unknown as Env;
const { db } = createDb(config.DATABASE_URL!);
globalThis.fetch = fakeFetch({ calls: [], busy: 0, delayMs: 60 }, (name) => process.stdout.write(`CALL ${name}\n`)) as typeof fetch;
// The same holds as the test that started this process.
const holds = process.env.WORKBOOK_TEST_HOLDS === "shared" ? createSharedWorkbookCreditHolds(db) : createStubWorkbookCreditHolds(db, { nodeEnv: "test" });
for (;;) {
  const outcome = await processRunChunk({ db, config, holds, rowsPerChunk: 7, concurrency: 3 }, workspaceId!, runId!);
  if (outcome.state !== "more") break;
}
process.stdout.write("FINISHED\n");
process.exit(0);
