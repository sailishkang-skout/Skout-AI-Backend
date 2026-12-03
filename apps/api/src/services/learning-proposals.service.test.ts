import { describe, expect, it } from "vitest";
import { shouldPauseVariant, shouldRaiseThreshold, twoProportionP } from "./learning-proposals.service.js";

describe("learning proposals — statistics (N8)", () => {
  it("two-proportion p-value: clear differences are significant, equal ones are not", () => {
    expect(twoProportionP({ n: 200, replies: 10 }, { n: 200, replies: 40 })).toBeLessThan(0.001);
    expect(twoProportionP({ n: 200, replies: 20 }, { n: 200, replies: 20 })).toBeCloseTo(1, 5);
    expect(twoProportionP({ n: 0, replies: 0 }, { n: 10, replies: 1 })).toBe(1);
    const p = twoProportionP({ n: 100, replies: 10 }, { n: 100, replies: 18 });
    expect(p).toBeGreaterThan(0.05); // ~0.10: suggestive, not significant
  });

  it("proposes a higher threshold only with enough data, a large gap and significance", () => {
    const ev = (near: [number, number], above: [number, number], threshold = 60) => ({
      threshold,
      nearBand: { n: near[0], replies: near[1] },
      aboveBand: { n: above[0], replies: above[1] },
      pValue: twoProportionP({ n: near[0], replies: near[1] }, { n: above[0], replies: above[1] }),
    });
    expect(shouldRaiseThreshold(ev([200, 6], [200, 30]))).toBe(true);
    expect(shouldRaiseThreshold(ev([20, 0], [200, 30]))).toBe(false); // too little data
    expect(shouldRaiseThreshold(ev([200, 25], [200, 30]))).toBe(false); // not half the rate
    expect(shouldRaiseThreshold(ev([200, 6], [200, 30], 95))).toBe(false); // nowhere to raise to
  });

  it("recommends pausing a variant only against a significantly better sibling", () => {
    const e = (v: [number, number], best: [number, number], key = "B") => ({
      sequenceId: "s",
      variantKey: key,
      variant: { n: v[0], replies: v[1] },
      bestKey: "A",
      best: { n: best[0], replies: best[1] },
      pValue: twoProportionP({ n: v[0], replies: v[1] }, { n: best[0], replies: best[1] }),
    });
    expect(shouldPauseVariant(e([300, 6], [300, 36]))).toBe(true);
    expect(shouldPauseVariant(e([300, 30], [300, 36]))).toBe(false);
    expect(shouldPauseVariant(e([300, 6], [300, 36], "A"))).toBe(false);
  });
});
