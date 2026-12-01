import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";

/**
 * PAPI-101 (DOC-8): the committed openapi/v1.json and the routes the running API actually serves
 * must match exactly. Fails if a public route is missing from the spec, or the spec lists a route
 * that doesn't exist. Needs the database so the full public API registers (otherwise only /health).
 */
const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
const PREFIX = "/api/public/v1";
/** Served but deliberately not in the spec. */
const UNDOCUMENTED = new Set(["GET /health"]);

const specPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../openapi/v1.json",
);
const spec = JSON.parse(readFileSync(specPath, "utf8")) as {
  paths: Record<string, Record<string, unknown>>;
};
const specOps = Object.entries(spec.paths).flatMap(([p, ops]) =>
  Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`),
);

maybe("public API routes match openapi/v1.json (PAPI-101)", () => {
  let app: FastifyInstance;
  const served = new Set<string>();

  beforeAll(async () => {
    app = await buildApp({
      ...loadEnv(),
      CLERK_SECRET_KEY: undefined,
      LOG_LEVEL: "fatal",
      OPENSEARCH_URL: undefined,
      PUBLIC_API_ENABLED: "true",
    });
    await app.ready();
    // printRoutes lists every route with its full path; keep the public ones.
    for (const line of app.printRoutes({ commonPrefix: false }).split("\n")) {
      const m = line.match(/(\/api\/public\/v1\/\S*) \(([A-Z, ]+)\)/);
      if (!m) continue;
      const route =
        m[1]!.slice(PREFIX.length).replace(/:([A-Za-z_]+)/g, "{$1}") || "/";
      // Fastify adds a HEAD route for every GET (exposeHeadRoutes); it isn't a separate operation.
      for (const method of m[2]!.split(",").map((s) => s.trim()))
        if (method !== "HEAD") served.add(`${method} ${route}`);
    }
  }, 60000);

  afterAll(async () => {
    await app?.close();
  });

  it("serves every operation in the spec", () => {
    expect(specOps.length).toBeGreaterThanOrEqual(16);
    const missing = specOps.filter((op) => {
      const [method, p] = op.split(" ");
      return !app.hasRoute({
        method: method as "GET",
        url: `${PREFIX}${p!.replace(/\{([A-Za-z_]+)\}/g, ":$1")}`,
      });
    });
    expect(missing, "in openapi/v1.json but not served").toEqual([]);
  });

  it("documents every public route it serves", () => {
    expect(served.size).toBeGreaterThan(0);
    const undocumented = [...served].filter(
      (r) => !UNDOCUMENTED.has(r) && !specOps.includes(r),
    );
    expect(undocumented, "served but missing from openapi/v1.json").toEqual([]);
  });
});
