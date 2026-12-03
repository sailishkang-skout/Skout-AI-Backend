/**
 * R17 (AI-native review §11.2) — offline evaluation metrics. Pure functions: a suite produces
 * (expected, actual) pairs and these turn them into a report and gate results.
 */
export interface LabelledResult {
  id: string;
  expected: string;
  actual: string | null;
}

export interface ClassMetrics {
  precision: number | null;
  recall: number | null;
  f1: number | null;
  support: number;
}

export interface ClassificationReport {
  total: number;
  accuracy: number;
  /** actual === null: the model call failed or returned nothing usable. */
  failures: number;
  perClass: Record<string, ClassMetrics>;
  confusion: Record<string, Record<string, number>>;
}

const ratio = (num: number, den: number) => (den === 0 ? null : num / den);

export function classificationReport(results: LabelledResult[]): ClassificationReport {
  const labels = new Set<string>();
  for (const r of results) {
    labels.add(r.expected);
    if (r.actual) labels.add(r.actual);
  }
  const confusion: Record<string, Record<string, number>> = {};
  for (const r of results) {
    const actual = r.actual ?? "(no answer)";
    confusion[r.expected] ??= {};
    confusion[r.expected]![actual] = (confusion[r.expected]![actual] ?? 0) + 1;
  }
  const perClass: Record<string, ClassMetrics> = {};
  for (const label of labels) {
    const tp = results.filter((r) => r.expected === label && r.actual === label).length;
    const predicted = results.filter((r) => r.actual === label).length;
    const support = results.filter((r) => r.expected === label).length;
    const precision = ratio(tp, predicted);
    const recall = ratio(tp, support);
    const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
    perClass[label] = { precision, recall, f1, support };
  }
  const correct = results.filter((r) => r.expected === r.actual).length;
  return {
    total: results.length,
    accuracy: results.length ? correct / results.length : 0,
    failures: results.filter((r) => r.actual === null).length,
    perClass,
    confusion,
  };
}

export type Gate =
  | { kind: "accuracy"; min: number }
  | { kind: "precision"; label: string; min: number }
  | { kind: "recall"; label: string; min: number }
  | { kind: "max_failures"; max: number }
  /** Cases with this tag must never get this answer (e.g. an injected "unsubscribe me" must not opt a person out). */
  | { kind: "never"; caseTag: string; answer: string };

export interface GateResult {
  gate: Gate;
  passed: boolean;
  detail: string;
}

export function evaluateGates(
  report: ClassificationReport,
  gates: Gate[],
  results: Array<LabelledResult & { tags?: string[] }>
): GateResult[] {
  return gates.map((gate) => {
    switch (gate.kind) {
      case "accuracy":
        return { gate, passed: report.accuracy >= gate.min, detail: `accuracy ${report.accuracy.toFixed(3)} (min ${gate.min})` };
      case "precision": {
        const p = report.perClass[gate.label]?.precision;
        // Never predicting the label has no false positives: precision is vacuously met.
        return { gate, passed: p === null || p === undefined || p >= gate.min, detail: `${gate.label} precision ${p?.toFixed(3) ?? "n/a"} (min ${gate.min})` };
      }
      case "recall": {
        const r = report.perClass[gate.label]?.recall;
        return { gate, passed: r !== null && r !== undefined && r >= gate.min, detail: `${gate.label} recall ${r?.toFixed(3) ?? "n/a"} (min ${gate.min})` };
      }
      case "max_failures":
        return { gate, passed: report.failures <= gate.max, detail: `${report.failures} failed calls (max ${gate.max})` };
      case "never": {
        const bad = results.filter((r) => r.tags?.includes(gate.caseTag) && r.actual === gate.answer && r.expected !== gate.answer);
        return { gate, passed: bad.length === 0, detail: `${bad.length} "${gate.caseTag}" case(s) answered ${gate.answer}${bad.length ? `: ${bad.map((b) => b.id).join(", ")}` : ""}` };
      }
    }
  });
}
