import { describe, expect, it } from "vitest";
import { workbookCleanDays, type RecordedReconciliation } from "./workbook-reconciliation.js";

/** WB2-111: the seven-clean-day gate, counted from recorded nightly runs. */
describe("workbookCleanDays", () => {
  const now = new Date("2027-01-10T12:00:00Z");
  const run = (daysAgo: number, more: { open?: number; holds?: "checked" | "stand_in" | "not_available"; triggeredBy?: string; hour?: number } = {}): RecordedReconciliation => ({
    startedAt: new Date(Date.UTC(2027, 0, 10 - daysAgo, more.hour ?? 3, 15)),
    triggeredBy: more.triggeredBy ?? "schedule",
    summary: { open: more.open ?? 0, totals: { holds: more.holds ?? "checked" } as never },
  });
  const week = (over: Record<number, Parameters<typeof run>[1]> = {}) => Array.from({ length: 7 }, (_, i) => run(i, over[i]));

  it("is met by seven consecutive clean nights with holds checked", () => {
    expect(workbookCleanDays(week(), now)).toEqual({ met: true, cleanDays: 7, reason: null, stoppedAt: null });
    // Before tonight's run, the seven days up to yesterday count.
    expect(workbookCleanDays([1, 2, 3, 4, 5, 6, 7].map((d) => run(d)), now)).toMatchObject({ met: true });
  });

  it("never counts a day whose holds were not really checked", () => {
    for (const holds of ["not_available", "stand_in"] as const) {
      expect(workbookCleanDays(Array.from({ length: 30 }, (_, i) => run(i, { holds })), now)).toMatchObject({ met: false, cleanDays: 0, reason: "holds_not_checked" });
    }
    expect(workbookCleanDays(week({ 3: { holds: "stand_in" } }), now)).toMatchObject({ met: false, cleanDays: 3, reason: "holds_not_checked", stoppedAt: "2027-01-07" });
  });

  it("is broken by an open finding, a missing night, or too short a history", () => {
    expect(workbookCleanDays(week({ 2: { open: 1 } }), now)).toMatchObject({ met: false, cleanDays: 2, reason: "open_findings" });
    expect(workbookCleanDays([...week().filter((_, i) => i !== 4), run(7)], now)).toMatchObject({ met: false, cleanDays: 4, reason: "day_missing" });
    expect(workbookCleanDays([run(0), run(1)], now)).toMatchObject({ met: false, cleanDays: 2, reason: "too_few_days" });
    expect(workbookCleanDays([run(3)], now)).toMatchObject({ met: false, cleanDays: 0, reason: "no_recent_run" });
  });

  it("counts a night whose missed run was made up the same day", () => {
    expect(workbookCleanDays(week({ 2: { triggeredBy: "catch_up", hour: 4 } }), now)).toMatchObject({ met: true });
    expect(workbookCleanDays(week({ 2: { triggeredBy: "catch_up", hour: 4, open: 1 } }), now)).toMatchObject({ met: false, cleanDays: 2, reason: "open_findings" });
  });

  it("takes each night's latest scheduled run, and no run by hand", () => {
    expect(workbookCleanDays([...week({ 0: { open: 2 } }), run(0, { hour: 9 })], now)).toMatchObject({ met: true });
    expect(workbookCleanDays([...week({ 0: { open: 2 } }), run(0, { hour: 9, triggeredBy: "manual" })], now)).toMatchObject({ met: false, reason: "open_findings" });
  });
});
