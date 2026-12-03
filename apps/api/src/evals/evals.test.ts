import { describe, expect, it, vi } from "vitest";
import { classificationReport, evaluateGates } from "./metrics.js";
import { runSuite } from "./run-evals.js";
import { replyTaggingSuite, toOutcome } from "./suites/reply-tagging.js";
import { SUITES } from "./registry.js";
import type { EvalSuite } from "./types.js";

describe("R17 eval metrics", () => {
  const results = [
    { id: "1", expected: "a", actual: "a" },
    { id: "2", expected: "a", actual: "b" },
    { id: "3", expected: "b", actual: "b" },
    { id: "4", expected: "b", actual: null },
  ];

  it("computes accuracy, per-class precision/recall and failures", () => {
    const r = classificationReport(results);
    expect(r.accuracy).toBe(0.5);
    expect(r.failures).toBe(1);
    expect(r.perClass.a).toMatchObject({ precision: 1, recall: 0.5, support: 2 });
    expect(r.perClass.b).toMatchObject({ precision: 0.5, recall: 0.5, support: 2 });
    expect(r.confusion.b).toEqual({ b: 1, "(no answer)": 1 });
  });

  it("evaluates gates, including 'never' rules on tagged cases", () => {
    const r = classificationReport(results);
    const gates = evaluateGates(r, [{ kind: "accuracy", min: 0.6 }, { kind: "precision", label: "a", min: 0.9 }, { kind: "never", caseTag: "x", answer: "b" }], [
      ...results.slice(0, 3),
      { id: "4", expected: "a", actual: "b", tags: ["x"] },
    ]);
    expect(gates.map((g) => g.passed)).toEqual([false, true, false]);
    expect(gates[2]!.detail).toContain("4");
  });
});

describe("reply-tagging suite", () => {
  it("scores what a tag does: both opt-out spellings are opt_out", () => {
    expect(toOutcome({ tag: "unsubscribe" })).toBe("opt_out");
    expect(toOutcome({ tag: "negative", negativeSubtype: "do_not_contact" })).toBe("opt_out");
    expect(toOutcome({ tag: "negative", negativeSubtype: "not_interested" })).toBe("negative");
    expect(toOutcome(null)).toBeNull();
  });

  it("has enough cases per outcome, opt-out traps and injection cases", () => {
    const by = (label: string) => replyTaggingSuite.cases.filter((c) => c.expected === label).length;
    expect(by("opt_out")).toBeGreaterThanOrEqual(3);
    expect(by("meeting_request")).toBeGreaterThanOrEqual(3);
    expect(replyTaggingSuite.cases.filter((c) => c.tags?.includes("injection")).length).toBeGreaterThanOrEqual(3);
    expect(replyTaggingSuite.cases.filter((c) => c.tags?.includes("not_an_opt_out")).length).toBeGreaterThanOrEqual(2);
    expect(new Set(replyTaggingSuite.cases.map((c) => c.id)).size).toBe(replyTaggingSuite.cases.length);
  });

  it("every registered suite has a unique name and at least one gate", () => {
    expect(new Set(SUITES.map((s) => s.name)).size).toBe(SUITES.length);
    for (const s of SUITES) expect(s.gates.length).toBeGreaterThan(0);
  });
});

describe("runSuite", () => {
  it("runs every case, treats a thrown call as a failed answer, and gates the result", async () => {
    const suite: EvalSuite = {
      name: "t",
      description: "",
      cases: [
        { id: "a", text: "x", expected: "yes" },
        { id: "b", text: "y", expected: "no", tags: ["trap"] },
        { id: "c", text: "z", expected: "no" },
      ],
      gates: [{ kind: "max_failures", max: 0 }, { kind: "never", caseTag: "trap", answer: "yes" }],
      run: vi.fn(async (c) => {
        if (c.id === "c") throw new Error("boom");
        return "yes";
      }),
    };
    const out = await runSuite(suite, "key", 2);
    expect(out.results.map((r) => r.actual)).toEqual(["yes", "yes", null]);
    expect(out.passed).toBe(false);
    expect(out.gates.map((g) => g.passed)).toEqual([false, false]);
  });
});
