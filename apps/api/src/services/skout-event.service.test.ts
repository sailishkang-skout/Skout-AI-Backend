import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Env } from "../config/env.js";

const enqueueDexterEventJob = vi.fn(async (..._args: unknown[]): Promise<string> => "added");
vi.mock("../workers/dexter-event.queue.js", () => ({
  enqueueDexterEventJob: (...args: unknown[]) => enqueueDexterEventJob(...args),
}));

const dispatchWebhookEvent = vi.fn(async (..._args: unknown[]) => {});
vi.mock("./webhook.service.js", () => ({
  dispatchWebhookEvent: (...args: unknown[]) => dispatchWebhookEvent(...args),
}));

const { emitSkoutEvent, isDexterSpineEvent } = await import("./skout-event.service.js");

const config = {} as Env;

const insertValues = vi.fn(() => Promise.resolve());
const updateSet = vi.fn((..._args: unknown[]) => ({ where: vi.fn(() => Promise.resolve()) }));
function makeFakeDb() {
  return { insert: vi.fn(() => ({ values: insertValues })), update: vi.fn(() => ({ set: updateSet })) } as never;
}
let fakeDb = makeFakeDb();

beforeEach(() => {
  vi.clearAllMocks();
  insertValues.mockImplementation(() => Promise.resolve());
  enqueueDexterEventJob.mockImplementation(async () => "added");
  fakeDb = makeFakeDb();
});

describe("emitSkoutEvent", () => {
  it("builds a versioned envelope and enqueues it onto the dexter event queue", async () => {
    const event = await emitSkoutEvent(fakeDb, config, {
      type: "signal.detected",
      tenantId: "ws-1",
      aggregateId: "sig-1",
      data: { workspaceId: "ws-1", signalId: "sig-1" },
    });

    expect(event.id).toBeTruthy();
    expect(event.version).toBe("1");
    expect(event.tenantId).toBe("ws-1");
    expect(event.correlationId).toBe(event.id);
    expect(enqueueDexterEventJob).toHaveBeenCalledWith(config, { event });
  });

  it("threads an explicit correlationId instead of starting a new chain", async () => {
    const event = await emitSkoutEvent(fakeDb, config, {
      type: "reply.classified",
      tenantId: "ws-1",
      aggregateId: "t-1",
      correlationId: "root-event-id",
      data: {},
    });

    expect(event.correlationId).toBe("root-event-id");
    expect(event.correlationId).not.toBe(event.id);
  });

  it("R6: does not send webhooks inline; they are a bus consumer (dexter-event.worker)", async () => {
    await emitSkoutEvent(fakeDb, config, { type: "opportunity.updated", tenantId: "ws-1", aggregateId: "deal-1", data: {} });
    expect(dispatchWebhookEvent).not.toHaveBeenCalled();
  });

  it("R6: marks the outbox row published once the bus accepted it", async () => {
    await emitSkoutEvent(fakeDb, config, { type: "opportunity.updated", tenantId: "ws-1", aggregateId: "deal-1", data: {} });
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ publishedAt: expect.any(Date) }));
  });

  it("R6: leaves the outbox row unpublished for the relay when the bus is slow", async () => {
    enqueueDexterEventJob.mockImplementationOnce(async () => "timeout");
    await emitSkoutEvent(fakeDb, config, { type: "opportunity.updated", tenantId: "ws-1", aggregateId: "deal-1", data: {} });
    expect(insertValues).toHaveBeenCalled();
    expect(updateSet).not.toHaveBeenCalled();
  });

  it("envelope v2: records causation and actor", async () => {
    const event = await emitSkoutEvent(fakeDb, config, {
      type: "reply.classified",
      tenantId: "ws-1",
      aggregateId: "t-1",
      causationId: "cause-1",
      actor: { type: "ai", id: "reply-tagger" },
      data: {},
    });
    expect(event.causationId).toBe("cause-1");
    expect(event.actor).toEqual({ type: "ai", id: "reply-tagger" });
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ causationId: "cause-1", actorType: "ai", actorId: "reply-tagger" }));
  });

  it("skips webhook dispatch entirely when db is null", async () => {
    await emitSkoutEvent(null, config, {
      type: "meeting.completed",
      tenantId: "ws-1",
      aggregateId: "m-1",
      data: {},
    });

    expect(dispatchWebhookEvent).not.toHaveBeenCalled();
    expect(enqueueDexterEventJob).toHaveBeenCalled();
  });

  it("still returns the event and does not throw when the queue enqueue rejects", async () => {
    enqueueDexterEventJob.mockRejectedValueOnce(new Error("redis unreachable"));

    const event = await emitSkoutEvent(fakeDb, config, {
      type: "enrichment.completed",
      tenantId: "ws-1",
      aggregateId: "run-1",
      data: {},
    });

    expect(event.type).toBe("enrichment.completed");
    // Stored in the outbox, not marked published: the relay retries it.
    expect(insertValues).toHaveBeenCalled();
    expect(updateSet).not.toHaveBeenCalled();
  });

  it("still returns the event and does not throw when webhook dispatch rejects", async () => {
    dispatchWebhookEvent.mockRejectedValueOnce(new Error("endpoint unreachable"));

    const event = await emitSkoutEvent(fakeDb, config, {
      type: "sequence.approved",
      tenantId: "ws-1",
      aggregateId: "seq-1",
      data: {},
    });

    expect(event.type).toBe("sequence.approved");
  });

  it("persists the event to the durable log when a db is provided", async () => {
    const event = await emitSkoutEvent(fakeDb, config, {
      type: "signal.detected",
      tenantId: "ws-1",
      aggregateId: "sig-1",
      data: { foo: "bar" },
    });

    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        id: event.id,
        workspaceId: "ws-1",
        type: "signal.detected",
        aggregateId: "sig-1",
        correlationId: event.correlationId,
        data: { foo: "bar" },
        occurredAt: expect.any(Date),
      })
    );
  });

  it("skips persistence entirely when db is null", async () => {
    await emitSkoutEvent(null, config, {
      type: "meeting.completed",
      tenantId: "ws-1",
      aggregateId: "m-1",
      data: {},
    });

    expect(insertValues).not.toHaveBeenCalled();
  });

  it("still returns the event and does not throw when persisting to the event log rejects", async () => {
    insertValues.mockRejectedValueOnce(new Error("db unreachable"));

    const event = await emitSkoutEvent(fakeDb, config, {
      type: "touchpoint.completed",
      tenantId: "ws-1",
      aggregateId: "tp-1",
      data: {},
    });

    expect(event.type).toBe("touchpoint.completed");
    // No outbox row: published directly, as before.
    expect(enqueueDexterEventJob).toHaveBeenCalled();
  });
});

describe("isDexterSpineEvent", () => {
  it.each(["icp.approved", "tam.approved", "regional_brief.approved", "dexter.plan.proposed"])(
    "recognizes the pre-existing spine prefix %s",
    (type) => {
      expect(isDexterSpineEvent(type)).toBe(true);
    }
  );

  it.each([
    "signal.detected",
    "enrichment.completed",
    "sequence.approved",
    "touchpoint.completed",
    "reply.classified",
    "meeting.completed",
    "opportunity.updated",
  ])("recognizes the new GTM outcome event %s", (type) => {
    expect(isDexterSpineEvent(type)).toBe(true);
  });

  it("rejects a type that isn't part of the event spine", () => {
    expect(isDexterSpineEvent("prospect.enrolled")).toBe(false);
    expect(isDexterSpineEvent("some.random.event")).toBe(false);
  });
});
