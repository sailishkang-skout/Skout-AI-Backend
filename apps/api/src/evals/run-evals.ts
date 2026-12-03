/**
 * R17 — runs the offline AI eval suites against the live model and fails when a gate is missed.
 *
 *   OPENROUTER_API_KEY=... pnpm --filter @skout/api eval:ai [suite-name]
 *
 * Calls go through the LLM gateway (purpose-routed models, so AI_MODEL_<PURPOSE> is what gets
 * evaluated). A JSON report is written to apps/api/eval-reports/. Exit code 1 = a gate failed.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classificationReport, evaluateGates, type LabelledResult } from "./metrics.js";
import { SUITES } from "./registry.js";
import type { EvalSuite } from "./types.js";

export async function runSuite(suite: EvalSuite, apiKey: string, concurrency = 4) {
  const results: Array<LabelledResult & { tags?: string[] }> = [];
  const queue = [...suite.cases];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        let actual: string | null = null;
        try {
          actual = await suite.run(c, apiKey);
        } catch {
          actual = null;
        }
        results.push({ id: c.id, expected: c.expected, actual, tags: c.tags });
      }
    })
  );
  results.sort((a, b) => a.id.localeCompare(b.id));
  const report = classificationReport(results);
  const gates = evaluateGates(report, suite.gates, results);
  return { suite: suite.name, report, gates, passed: gates.every((g) => g.passed), results };
}

async function main() {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.log("OPENROUTER_API_KEY is not set — skipping AI evals.");
    return;
  }
  const only = process.argv[2];
  const suites = SUITES.filter((s) => !only || s.name === only);
  if (suites.length === 0) throw new Error(`Unknown suite ${only}. Known: ${SUITES.map((s) => s.name).join(", ")}`);

  const outDir = join(process.cwd(), "eval-reports");
  mkdirSync(outDir, { recursive: true });
  let failed = false;
  for (const suite of suites) {
    const run = await runSuite(suite, apiKey);
    const file = join(outDir, `${suite.name}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    writeFileSync(file, JSON.stringify({ model: process.env.AI_MODEL_REPLY_TAG ?? process.env.AI_MODEL ?? "default", ...run }, null, 2));
    console.log(`\n${suite.name}: accuracy ${run.report.accuracy.toFixed(3)} over ${run.report.total} cases (${run.report.failures} failed calls)`);
    for (const g of run.gates) console.log(`  ${g.passed ? "PASS" : "FAIL"}  ${g.detail}`);
    for (const r of run.results.filter((x) => x.actual !== x.expected)) console.log(`  miss  ${r.id}: expected ${r.expected}, got ${r.actual}`);
    console.log(`  report: ${file}`);
    failed ||= !run.passed;
  }
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && /run-evals\.(t|j)s$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
