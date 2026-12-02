import { describe, expect, it } from "vitest";
import { loadEnv } from "../config/env.js";
import { aiModel, askAi } from "./workbook-ai.service.js";

/**
 * WB2-060: two real calls to OpenRouter, one plain and one with web research. OFF unless asked for, so tests and CI
 * never depend on a paid service:
 *
 *   WORKBOOK_AI_SMOKE=1 OPENROUTER_API_KEY=... npx vitest run src/services/workbook-ai.smoke.test.ts
 *
 * Each run is charged by OpenRouter (two completions and one web search). It sends only the made-up question below:
 * no workspace data. No database is needed and nothing is stored.
 */
const wanted = process.env.WORKBOOK_AI_SMOKE === "1";

describe.skipIf(!wanted)("Workbook AI against the real provider", () => {
  const env = loadEnv();

  it("has a key to use (asked for, so a missing key is a failure, not a skip)", () => {
    expect(Boolean(env.OPENROUTER_API_KEY)).toBe(true);
  });

  it("answers a question in the column's type", async () => {
    const answer = await askAi(env, { prompt: "", output: { type: "category", options: ["Fruit", "Vehicle"] }, webResearch: false }, "What is <value>banana</value>?");
    expect(answer, `model ${aiModel()}`).toMatchObject({ ok: true, value: "Fruit", researched: false, sources: [] });
  }, 60_000);

  it("researches the web and comes back with pages", async () => {
    const answer = await askAi(env, { prompt: "", output: { type: "text" }, webResearch: true }, "In one sentence, what does the organisation at <value>wikipedia.org</value> do?");
    expect(answer, `model ${aiModel()}`).toMatchObject({ ok: true, researched: true });
    if (answer.ok) {
      expect(answer.sources.length).toBeGreaterThan(0);
      expect(answer.sources.every((s) => /^https?:\/\//.test(s))).toBe(true);
    }
  }, 90_000);
});
