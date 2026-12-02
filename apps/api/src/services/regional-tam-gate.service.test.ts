import { describe, expect, it, vi } from "vitest";
import { schema } from "@skout/db";
import { getRegionalTamGate } from "./regional-tam-gate.service.js";

/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md for the audit and rationale.
 *   - Tables touched directly: deals (owned by apps/crm) - read only
 *   - Owning service: apps/crm (apps/api has direct Postgres access via the shared instance)
 *   - Reason: test fixtures for the regional TAM gate above, which reads deals under the same exception
 *   - Review date: with regional-tam-gate.service.ts
 */
function dbWith(crm: number, manual: number) {
  return {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({ where: vi.fn(async () => [{ n: table === schema.deals ? crm : manual }]) })),
    })),
  } as never;
}

describe("getRegionalTamGate", () => {
  it.each([
    [0, 0, "not_validated", 0],
    [3, 0, "not_validated", 3],
    [4, 0, "validated", 4],
    // The same deal may be in both, so they are not added up.
    [3, 3, "not_validated", 3],
    // A workspace that passed with hand-entered deals keeps its result.
    [1, 5, "validated", 5],
  ])("%i closed CRM deals and %i hand-entered: %s", async (crm, manual, gate, dealsReviewed) => {
    expect(await getRegionalTamGate(dbWith(crm, manual), "ws-1")).toEqual({ gate, dealsReviewed, minDeals: 4 });
  });
});
