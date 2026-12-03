/** R3 — classifyAndRecord outcome for every mode, with and without a recorded human approval. */
import { describe, expect, it, vi } from "vitest";
import { AUTOMATION_MODES, classifyAndRecord } from "./policy-gateway.service.js";

function fakeDb(mode: string) {
  return {
    select: vi.fn(() => {
      const c: Record<string, unknown> = {};
      c.from = vi.fn().mockReturnValue(c);
      c.where = vi.fn().mockReturnValue(c);
      c.limit = vi.fn().mockResolvedValue([{ mode }]);
      return c;
    }),
    insert: vi.fn(() => ({ values: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "dec-1" }]) })) })),
  };
}

const EXPECTED: Record<string, { without: string; withApproval: string }> = {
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
