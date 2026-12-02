import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FORMULA_LIMITS, compilePattern, derivedTemplateToJoin, evaluateFormula, evaluateRow, formulaReads, matchPattern, type FormulaCell } from "./workbook-formula.js";

const read = (file: string) => readFileSync(new URL(file, import.meta.url));
const vectors = JSON.parse(read("./workbook-formula.vectors.json").toString()) as {
  engineSha256: string;
  columns: string[];
  cases: Array<{ name: string; config: unknown; cells: Record<string, unknown>; expected: unknown }>;
  rows: Array<{ name: string; formulas: Array<{ id: string; config: unknown }>; cells: Record<string, unknown>; expected: Record<string, unknown> }>;
};
const cellsOf = (values: Record<string, unknown>) => new Map<string, FormulaCell>(Object.entries(values).map(([id, value]) => [id, { value }]));
const columns = new Set(vectors.columns);

/** The cases the browser's copy runs too (WB2-061). */
describe("shared formula cases", () => {
  it("belong to this engine: after changing it, update the hash here and copy both files to the frontend", () => {
    // Hash with LF endings, so a Windows checkout (core.autocrlf) gives the same result.
    const engine = read("./workbook-formula.ts").toString("utf8").replace(/\r\n/g, "\n");
    expect(createHash("sha256").update(engine).digest("hex")).toBe(vectors.engineSha256);
  });

  it.each(vectors.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(evaluateFormula(c.config, cellsOf(c.cells), columns)).toEqual(c.expected);
  });

  it.each(vectors.rows.map((r) => [r.name, r] as const))("%s", (_name, r) => {
    expect(Object.fromEntries(evaluateRow(r.formulas, cellsOf(r.cells), columns))).toEqual(r.expected);
  });

  it("covers every function", () => {
    const used = new Set(vectors.cases.map((c) => (c.config as { fn?: string }).fn));
    for (const fn of ["extract_domain", "split_name", "join", "change_case", "trim_clean", "find_replace", "if_then_else", "number_format", "date_part", "first_non_empty", "regex_extract"]) expect(used).toContain(fn);
  });
});

describe("the pattern matcher", () => {
  /** A small deterministic generator, so a failure can be repeated. */
  function random(seed: number) {
    return (n: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
  }

  it("matches what JavaScript matches, on thousands of generated patterns", () => {
    const next = random(7);
    const atoms = ["a", "b", "1", " ", ".", "\\d", "\\w", "\\s", "[ab]", "[^a]", "\\b", "A"];
    const quantifiers = ["", "", "", "*", "+", "?", "*?", "+?", "??", "{2}", "{1,3}"];
    const build = (depth: number): string => {
      const pieces = Array.from({ length: 1 + next(3) }, () => {
        if (depth < 2 && next(5) === 0) return `${next(2) ? "(" : "(?:"}${build(depth + 1)}|${build(depth + 1)})`;
        const atom = atoms[next(atoms.length)]!;
        return atom === "\\b" ? atom : atom + quantifiers[next(quantifiers.length)];
      });
      return `${next(8) === 0 ? "^" : ""}${pieces.join("")}${next(8) === 0 ? "$" : ""}`;
    };
    let compared = 0;
    for (let i = 0; i < 6_000; i += 1) {
      const source = build(0);
      const ignoreCase = next(4) === 0;
      const text = Array.from({ length: next(10) }, () => "ab1 A-"[next(6)]).join("");
      const ours = compilePattern(source, ignoreCase);
      expect(ours.ok, source).toBe(true);
      if (!ours.ok) continue;
      const found = matchPattern(ours.pattern, text);
      const theirs = new RegExp(source, ignoreCase ? "i" : "").exec(text);
      // The whole match agrees. Groups inside a repeated group may differ: JavaScript forgets them on each round.
      expect(found.ok && (found.match?.[0] ?? null), `${source} on ${JSON.stringify(text)}`).toBe(theirs?.[0] ?? null);
      compared += 1;
    }
    expect(compared).toBe(6_000);
  });

  it("excludes both cases from a negated class when case is ignored", () => {
    const compiled = compilePattern("[^a-c]+", true);
    expect(compiled.ok && matchPattern(compiled.pattern, "AbCdE")).toEqual({ ok: true, match: ["dE"] });
  });

  it("stays within its budget on the worst inputs, quickly", () => {
    for (const source of ["(a+)+$", "(a*)*(a*)*(a*)*b", "(?:a|a|a|a|a|a|a|a){50}b", "(?:a?){100}(?:a?){100}(?:a?){100}a{100}"]) {
      const compiled = compilePattern(source);
      expect(compiled.ok, source).toBe(true);
      if (!compiled.ok) continue;
      const began = Date.now();
      const result = matchPattern(compiled.pattern, "a".repeat(FORMULA_LIMITS.value - 1) + "!");
      expect(Date.now() - began, source).toBeLessThan(2_000);
      expect(result.ok || result.error === "pattern_too_complex").toBe(true);
    }
  });

  it("refuses an oversized pattern and oversized text", () => {
    expect(compilePattern("a".repeat(FORMULA_LIMITS.pattern + 1))).toEqual({ ok: false, error: "pattern_too_complex" });
    const a = compilePattern("a");
    expect(a.ok && matchPattern(a.pattern, "a".repeat(FORMULA_LIMITS.value + 1))).toEqual({ ok: false, error: "value_too_large" });
  });
});

describe("the engine's reach", () => {
  it("uses nothing that runs text or leaves the process", () => {
    const code = read("./workbook-formula.ts").toString().replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    for (const banned of [/\beval\b/, /\bFunction\s*\(/, /\bimport\b/, /\brequire\s*\(/, /\bprocess\b/, /\bfetch\b/, /\bglobalThis\b/, /\bwindow\b/, /new RegExp/]) expect(code).not.toMatch(banned);
  });

  it("recomputes from the cells it is given, and changes nothing", () => {
    const config = { fn: "change_case", source: { columnId: "a" }, case: "upper" };
    const cells = cellsOf({ a: "one" });
    expect(evaluateFormula(config, cells)).toEqual({ ok: true, value: "ONE" });
    cells.set("a", { value: "two" });
    expect(evaluateFormula(config, cells)).toEqual({ ok: true, value: "TWO" });
    expect([...cells]).toEqual([["a", { value: "two" }]]);
  });

  it("names the columns a formula reads, and none for nonsense", () => {
    expect(formulaReads({ fn: "if_then_else", condition: { match: "all", rules: [{ columnId: "c", op: "has_value" }] }, then: { columnId: "t" }, else: { value: 1 } })).toEqual(["t", "c"]);
    expect(formulaReads({ fn: "join", parts: [{ columnId: "a" }, { text: "x" }, { columnId: "a" }] })).toEqual(["a"]);
    expect(formulaReads("nonsense")).toEqual([]);
  });
});

describe("old derived columns (FX-4)", () => {
  const column = (key: string) => ({ first: "c1", last: "c2" })[key];

  it("become join formulas that read the same", () => {
    const converted = derivedTemplateToJoin("{{first}} {{last}} <hi>", column);
    expect(converted).toEqual({ ok: true, config: { fn: "join", parts: [{ columnId: "c1" }, { text: " " }, { columnId: "c2" }, { text: " <hi>" }], separator: "" } });
    if (converted.ok) expect(evaluateFormula(converted.config, cellsOf({ c1: "Ada", c2: "Lovelace" }))).toEqual({ ok: true, value: "Ada Lovelace <hi>" });
  });

  it("splits long text, and says why a template can't be converted", () => {
    const long = derivedTemplateToJoin(`${"x".repeat(450)}{{first}}`, column);
    expect(long.ok && long.config.parts).toHaveLength(4);
    expect(derivedTemplateToJoin("{{other}}", column)).toEqual({ ok: false, reason: 'No column holds "other"' });
    expect(derivedTemplateToJoin("fixed text", column)).toMatchObject({ ok: false });
    expect(derivedTemplateToJoin("{{first}}".repeat(21), column)).toMatchObject({ ok: false });
  });
});
