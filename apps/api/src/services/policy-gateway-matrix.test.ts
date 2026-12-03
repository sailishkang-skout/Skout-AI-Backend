/** R3 — classifyAndRecord outcome for every mode, with and without a recorded human approval. */
import { describe, expect, it, vi } from "vitest";
import { AUTOMATION_MODES, classifyAndRecord, levelForMode, modeForLevel } from "./policy-gateway.service.js";

/** The action's mode on the first lookup; later lookups (kill switch, limits) find no row. */
function fakeDb(mode: string, opts: { killSwitchOff?: boolean; dailyCap?: number; usedToday?: number } = {}) {
  let lookups = 0;
  return {
    select: vi.fn((cols?: Record<string, unknown>) => {
      const c: Record<string, unknown> = {};
      c.from = vi.fn().mockReturnValue(c);
      const isCount = Boolean(cols && "n" in cols);
      const isLimits = Boolean(cols && "limits" in cols);
      c.where = vi.fn(() => (isCount ? Promise.resolve([{ n: String(opts.usedToday ?? 0) }]) : c));
      c.limit = vi.fn(async () => {
        if (isLimits) return opts.dailyCap === undefined ? [] : [{ limits: { dailyCap: opts.dailyCap } }];
        lookups++;
        if (lookups === 1) return [{ mode }];
        return opts.killSwitchOff ? [{ mode: "off" }] : [];
      });
      return c;
    }),
    insert: vi.fn(() => ({ values: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "dec-1" }]) })) })),
  };
}

const EXPECTED: Record<string, { without: string; withApproval: string }> = {
  off: { without: "denied", withApproval: "denied" },
  auto: { without: "allowed", withApproval: "allowed" },
  ask: { without: "proposed", withApproval: "allowed" },
  draft: { without: "staged", withApproval: "allowed" },
  approve: { without: "denied", withApproval: "allowed" },
};

describe("classifyAndRecord mode matrix", () => {
  for (const mode of AUTOMATION_MODES) {
    it(`${mode}: ${EXPECTED[mode]!.without} without approval, ${EXPECTED[mode]!.withApproval} with`, async () => {
      const without = await classifyAndRecord(fakeDb(mode) as never, { workspaceId: "ws", actionKey: "k" });
      const withApproval = await classifyAndRecord(fakeDb(mode) as never, { workspaceId: "ws", actionKey: "k", priorApproval: true });
      expect(without.outcome).toBe(EXPECTED[mode]!.without);
      expect(withApproval.outcome).toBe(EXPECTED[mode]!.withApproval);
    });
  }
});

describe("Phase C — kill switch, daily cap, agents", () => {
  it("the kill switch holds an auto action for approval", async () => {
    const r = await classifyAndRecord(fakeDb("auto", { killSwitchOff: true }) as never, { workspaceId: "ws", actionKey: "k" });
    expect(r).toMatchObject({ outcome: "denied", heldBy: "kill_switch" });
  });

  it("a reached daily cap holds an auto action; under the cap it runs", async () => {
    expect(await classifyAndRecord(fakeDb("auto", { dailyCap: 5, usedToday: 5 }) as never, { workspaceId: "ws", actionKey: "k" })).toMatchObject({
      outcome: "denied",
      heldBy: "daily_cap",
    });
    expect(await classifyAndRecord(fakeDb("auto", { dailyCap: 5, usedToday: 4 }) as never, { workspaceId: "ws", actionKey: "k" })).toMatchObject({
      outcome: "allowed",
    });
  });

  it("a person's approval still runs while the kill switch is on (it only stops unattended runs)", async () => {
    const r = await classifyAndRecord(fakeDb("auto", { killSwitchOff: true }) as never, { workspaceId: "ws", actionKey: "k", priorApproval: true });
    expect(r.outcome).toBe("allowed");
  });

  it("an agent is refused prohibited namespaces whatever the mode; a person is not", async () => {
    for (const key of ["automation_policy.update", "export.dataset", "billing.change_plan", "api_key.create"]) {
      expect(await classifyAndRecord(fakeDb("auto") as never, { workspaceId: "ws", actionKey: key, actorType: "agent" })).toMatchObject({
        outcome: "denied",
        deniedBy: "prohibited_for_agents",
      });
    }
    expect((await classifyAndRecord(fakeDb("auto") as never, { workspaceId: "ws", actionKey: "export.dataset", actorType: "user" })).outcome).toBe("allowed");
  });

  it("maps levels 0-4 onto modes and back", () => {
    expect([0, 1, 2, 3, 4].map(modeForLevel)).toEqual(["off", "ask", "draft", "approve", "auto"]);
    expect(levelForMode("approve")).toBe(3);
  });
});
