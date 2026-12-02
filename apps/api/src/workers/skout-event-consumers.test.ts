/** R6 — every SkoutEvent consumer runs at most once per event, and one failure does not repeat the others. */
import { describe, expect, it, vi } from "vitest";
import type { SkoutEvent } from "@skout/shared";
import { runSkoutEventConsumers, SKOUT_EVENT_CONSUMERS, type SkoutEventConsumer } from "./dexter-event.worker.js";

const EVENT: SkoutEvent = {
  id: "11111111-1111-4111-8111-111111111111",
  type: "icp.approved",
  version: "1",
  tenantId: "ws-1",
  aggregateId: "icp-1",
  correlationId: "11111111-1111-4111-8111-111111111111",
  occurredAt: new Date().toISOString(),
  data: {},
};

/** In-memory stand-in for cops_processed_events behind the drizzle calls the store makes. */
function processedDb() {
  const claimed = new Set<string>();
  let pending: { consumer: string; eventId: string } | null = null;
  return {
    claimed,
    db: {
      insert: () => ({
        values: (v: { consumer: string; eventId: string }) => {
          pending = v;
          return {
            onConflictDoNothing: () => ({
              returning: async () => {
                const key = `${pending!.consumer}:${pending!.eventId}`;
                if (claimed.has(key)) return [];
                claimed.add(key);
                return [{ eventId: pending!.eventId }];
              },
            }),
          };
        },
      }),
      delete: () => ({
        where: async () => {
          if (pending) claimed.delete(`${pending.consumer}:${pending.eventId}`);
        },
      }),
    },
  };
}

describe("runSkoutEventConsumers", () => {
  it("routes triggerable events to the orchestrator and every event to metrics and webhooks", () => {
    const names = SKOUT_EVENT_CONSUMERS.filter((c) => c.handles(EVENT)).map((c) => c.name);
    expect(names).toEqual(["spine-metrics", "spine-webhooks", "dexter-orchestrator"]);
    const notTriggerable = { ...EVENT, type: "reply.classified" as const };
    expect(SKOUT_EVENT_CONSUMERS.filter((c) => c.handles(notTriggerable)).map((c) => c.name)).not.toContain("dexter-orchestrator");
    const enriched = { ...EVENT, type: "enrichment.completed" as const };
    expect(SKOUT_EVENT_CONSUMERS.filter((c) => c.handles(enriched)).map((c) => c.name)).toContain("enrichment-rescore");
  });

  it("does not run a consumer twice for a redelivered event", async () => {
    const run = vi.fn(async () => {});
    const consumers: SkoutEventConsumer[] = [{ name: "c1", handles: () => true, run }];
    const { db } = processedDb();
    await runSkoutEventConsumers(EVENT, db as never, undefined, consumers);
    await runSkoutEventConsumers(EVENT, db as never, undefined, consumers);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a failing consumer is retried on redelivery while the ones that succeeded are not repeated", async () => {
    const ok = vi.fn(async () => {});
    const flaky = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const consumers: SkoutEventConsumer[] = [
      { name: "ok", handles: () => true, run: ok },
      { name: "flaky", handles: () => true, run: flaky },
    ];
    const { db } = processedDb();
    await expect(runSkoutEventConsumers(EVENT, db as never, undefined, consumers)).rejects.toThrow("boom");
    await runSkoutEventConsumers(EVENT, db as never, undefined, consumers);
    expect(ok).toHaveBeenCalledTimes(1);
    expect(flaky).toHaveBeenCalledTimes(2);
  });
});
