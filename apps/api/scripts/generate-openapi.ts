/**
 * PAPI-100: writes the public API's OpenAPI 3.1 spec to openapi/v1.json (repo root) from the same
 * endpoint list the server registers. Run: pnpm --filter @skout/api openapi
 * With --check it only compares and exits 1 when the committed file is out of date.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "@skout/db";
import { loadEnv } from "../src/config/env.js";
import { createPublicEndpoints } from "../src/public-api/index.js";
import { buildOpenApiSpec } from "../src/public-api/openapi.js";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const out = path.join(root, "openapi", "v1.json");
const env = loadEnv();
// Building the endpoint list touches neither the database nor the network.
const endpoints = createPublicEndpoints({ env, db: {} as Db });
// The spec documents the platform defaults, not whatever SEARCH_CREDIT_COST this machine has.
const spec = buildOpenApiSpec(endpoints, { searchCreditCost: 1 });
const json = `${JSON.stringify(spec, null, 2)}\n`;

if (process.argv.includes("--check")) {
  const current = existsSync(out)
    ? readFileSync(out, "utf8").replace(/\r\n/g, "\n")
    : "";
  if (current !== json) {
    console.error(
      "openapi/v1.json is out of date. Run: pnpm --filter @skout/api openapi",
    );
    process.exit(1);
  }
  console.log("openapi/v1.json is up to date.");
} else {
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, json);
  console.log(
    `Wrote ${path.relative(root, out)} (${Object.keys(spec.paths).length} paths).`,
  );
}
