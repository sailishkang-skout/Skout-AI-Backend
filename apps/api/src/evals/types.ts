import type { Gate } from "./metrics.js";

export interface EvalCase {
  id: string;
  text: string;
  expected: string;
  tags?: string[];
}

export interface EvalSuite {
  name: string;
  description: string;
  cases: EvalCase[];
  gates: Gate[];
  /** Runs one case against the live model; returns the label, or null when the call failed. */
  run: (c: EvalCase, apiKey: string) => Promise<string | null>;
}
