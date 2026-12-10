import { beforeEach, describe, expect, it, vi } from "vitest";

const availableCredits = vi.fn();
const assertSubscriptionAllowsUse = vi.fn();
vi.mock("../api-credits.service.js", () => ({ availableCredits: (...a: unknown[]) => availableCredits(...a) }));
vi.mock("../cops-subscription-access.js", () => ({
  assertSubscriptionAllowsUse: (...a: unknown[]) => assertSubscriptionAllowsUse(...a),
}));

import { DbStore } from "./db-store.js";

/** canSpend mirrors deductCredits' checks, so a live AI call is only made when its charge will succeed. */
describe("DbStore.canSpend", () => {
  const store = new DbStore({} as never);

  beforeEach(() => {
    availableCredits.mockReset();
    assertSubscriptionAllowsUse.mockReset().mockResolvedValue(undefined);
  });

  it("is true when balance minus active holds covers the amount", async () => {
    availableCredits.mockResolvedValue({ balance: 10, held: 5, available: 5 });
    expect(await store.canSpend("ws", 2)).toBe(true);
  });

  it("is false when a positive balance is fully held", async () => {
    availableCredits.mockResolvedValue({ balance: 10, held: 10, available: 0 });
    expect(await store.canSpend("ws", 2)).toBe(false);
  });

  it("is false when the subscription is suspended", async () => {
    availableCredits.mockResolvedValue({ balance: 100, held: 0, available: 100 });
    assertSubscriptionAllowsUse.mockRejectedValue(new Error("subscription_restricted"));
    expect(await store.canSpend("ws", 2)).toBe(false);
  });
});
