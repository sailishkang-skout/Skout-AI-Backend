import { describe, expect, it } from "vitest";
import { summarizeWinLoss } from "./deals.service.js";

const start = new Date("2026-10-01T00:00:00Z");
const deal = (id: string, status: string, closedAt: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Deal ${id}`,
  status,
  amount: "1000",
  currency: "USD",
  leadSource: "inbound" as string | null,
  ownerId: "u1" as string | null,
  ownerName: "Ada" as string | null,
  ownerEmail: "ada@example.com" as string | null,
  companyName: "Acme" as string | null,
  createdAt: new Date("2026-09-20T00:00:00Z"),
  closedAt: new Date(closedAt),
  ...extra,
});

describe("summarizeWinLoss", () => {
  it("says nothing closed rather than a 0% win rate", () => {
    const empty = summarizeWinLoss("ws", 2, start, []);
    expect(empty.winRate).toBeNull();
    expect(empty.won.averageDaysToClose).toBeNull();
    expect(empty.byMonth.map((m) => m.month)).toEqual(["2026-10", "2026-11"]);
  });

  it("counts by outcome, month, source and owner", () => {
    const out = summarizeWinLoss("ws", 2, start, [
      deal("a", "won", "2026-11-30T23:59:59Z"),
      deal("b", "won", "2026-10-30T00:00:00Z", { leadSource: null, ownerId: null, ownerName: null, ownerEmail: null }),
      deal("c", "lost", "2026-10-10T00:00:00Z"),
    ]);
    expect(out.winRate).toBeCloseTo(2 / 3);
    expect(out.byMonth.map(({ won, lost }) => [won, lost])).toEqual([[1, 1], [1, 0]]);
    expect(out.byLeadSource).toEqual([{ source: "inbound", won: 1, lost: 1 }, { source: null, won: 1, lost: 0 }]);
    expect(out.byOwner[0]).toEqual({ ownerId: "u1", ownerName: "Ada", won: 1, lost: 1 });
    expect(out.lost.averageDaysToClose).toBe(20);
    expect(out.recent.map((r) => r.outcome)).toEqual(["won", "won", "lost"]);
  });

  it("never adds amounts across currencies, and keeps deals without an amount", () => {
    const out = summarizeWinLoss("ws", 2, start, [
      deal("a", "won", "2026-11-01T00:00:00Z"),
      deal("b", "won", "2026-11-02T00:00:00Z", { amount: "500", currency: "EUR" }),
      deal("c", "won", "2026-11-03T00:00:00Z", { amount: null }),
    ]);
    expect(out.won).toMatchObject({ count: 3, valueByCurrency: [{ currency: "USD", value: 1000 }, { currency: "EUR", value: 500 }] });
    expect(out.recent[2]!.amount).toBeNull();
  });
});
