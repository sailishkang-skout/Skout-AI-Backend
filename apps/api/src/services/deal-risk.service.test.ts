import { describe, expect, it } from "vitest";
import { scoreDealRisk, type DealRiskInput } from "./deal-risk.service.js";

const NOW = new Date("2026-12-03T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);
const base = (over: Partial<DealRiskInput> = {}): DealRiskInput => ({
  deal: { id: "d-1", name: "Acme expansion", closeDate: null, createdAt: daysAgo(60) },
  lastActivityAt: daysAgo(2),
  lastActivityId: "a-1",
  riskSignals: [],
  now: NOW,
  ...over,
});

describe("scoreDealRisk (N9)", () => {
  it("a recently active deal with no other drivers is low risk with nothing to explain", () => {
    expect(scoreDealRisk(base())).toMatchObject({ score: 0, level: "low", drivers: [] });
  });

  it("every point of the score is explained by a driver that cites its rows", () => {
    const r = scoreDealRisk(
      base({
        lastActivityAt: daysAgo(25),
        deal: { id: "d-1", name: "Acme", closeDate: "2026-11-20", createdAt: daysAgo(90) },
        riskSignals: [{ id: "s-1", signalType: "budget_freeze", who: "Ada Lovelace" }],
      })
    );
    expect(r.score).toBe(Math.min(100, r.drivers.reduce((s, d) => s + d.weight, 0)));
    expect(r.drivers.map((d) => d.code)).toEqual(["no_recent_activity", "close_date_passed", "risk_signal"]);
    expect(r.level).toBe("high");
    for (const d of r.drivers) expect(d.sources.length).toBeGreaterThan(0);
    expect(r.drivers.find((d) => d.code === "risk_signal")!.text).toContain("(inferred)");
  });

  it("flags a deal closing soon that has gone quiet, and one never worked", () => {
    expect(scoreDealRisk(base({ lastActivityAt: daysAgo(8), deal: { id: "d", name: "x", closeDate: "2026-12-10", createdAt: daysAgo(30) } })).drivers.map((d) => d.code)).toEqual([
      "closing_soon_quiet",
    ]);
    expect(scoreDealRisk(base({ lastActivityAt: null, lastActivityId: null })).drivers.map((d) => d.code)).toEqual(["never_engaged"]);
    expect(scoreDealRisk(base({ lastActivityAt: null, lastActivityId: null, deal: { id: "d", name: "x", closeDate: null, createdAt: daysAgo(3) } })).score).toBe(0);
  });

  it("counts each kind of risk signal once and caps the score at 100", () => {
    const r = scoreDealRisk(
      base({
        lastActivityAt: daysAgo(40),
        deal: { id: "d", name: "x", closeDate: "2026-10-01", createdAt: daysAgo(200) },
        riskSignals: [
          { id: "1", signalType: "budget_freeze", who: "A" },
          { id: "2", signalType: "budget_freeze", who: "B" },
          { id: "3", signalType: "negative_sentiment", who: "C" },
        ],
      })
    );
    expect(r.drivers.filter((d) => d.code === "risk_signal")).toHaveLength(2);
    expect(r.score).toBe(100);
  });
});
