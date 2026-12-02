/**
 * R6 (AI-native review F-07/F-08) — the SkoutEvent outbox against a real Postgres: an event the
 * bus did not take stays in skout_events and the relay publishes it, retries it with backoff, and
 * dead-letters it after the limit; replay puts it back.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { COPS_OUTBOX_MAX_ATTEMPTS } from "@skout/shared";
import { loadEnv } from "../config/env.js";

vi.mock("../workers/dexter-event.queue.js", () => ({ enqueueDexterEventJob: vi.fn(async () => "timeout") }));

const { emitSkoutEvent, relaySkoutEventOutbox, replayDeadLetteredSkoutEvents } = await import("./skout-event.service.js");
const { skoutEvents, workspaces } = schema;

describe("skout_events outbox relay (R6)", () => {
  const config = loadEnv();
  const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");
  let workspaceId: string;

  beforeAll(async () => {
    const [ws] = await db
      .insert(workspaces)
      .values({ name: `Outbox Test WS ${Date.now()}`, slug: `outbox-test-${Date.now()}` })
      .returning();
    workspaceId = ws!.id;
  });

  afterAll(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await sql.end();
  });

  const row = async (id: string) => (await db.select().from(skoutEvents).where(eq(skoutEvents.id, id)))[0]!;

  it("keeps an event the bus did not accept, then the relay publishes it", async () => {
    const event = await emitSkoutEvent(db, config, { type: "icp.approved", tenantId: workspaceId, aggregateId: "icp-1", data: {} });
    expect((await row(event.id)).publishedAt).toBeNull();

    const published: string[] = [];
    await relaySkoutEventOutbox(db, config, {
      workspaceId,
      publish: async (e) => {
        if (e.tenantId === workspaceId) published.push(e.id);
        return "added";
      },
    });
    expect(published).toContain(event.id);
    expect((await row(event.id)).publishedAt).not.toBeNull();
  });

  it("retries with backoff, dead-letters at the limit, and replay puts it back", async () => {
    const event = await emitSkoutEvent(db, config, { type: "tam.approved", tenantId: workspaceId, aggregateId: "tam-1", data: { x: 1 } });

    await relaySkoutEventOutbox(db, config, { workspaceId, publish: async () => "failed" });
    let r = await row(event.id);
    expect(r.publishAttempts).toBe(1);
    expect(r.nextPublishAt.getTime()).toBeGreaterThan(Date.now());
    expect(r.lastPublishError).toMatch(/failed/);

    // Jump to the last attempt and make it due.
    await db
      .update(skoutEvents)
      .set({ publishAttempts: COPS_OUTBOX_MAX_ATTEMPTS - 1, nextPublishAt: new Date(0) })
      .where(eq(skoutEvents.id, event.id));
    await relaySkoutEventOutbox(db, config, { workspaceId, publish: async () => "timeout" });
    r = await row(event.id);
    expect(r.deadLetteredAt).not.toBeNull();
    expect(r.publishedAt).toBeNull();

    expect(await replayDeadLetteredSkoutEvents(db, workspaceId, [event.id])).toBe(1);
    r = await row(event.id);
    expect(r.deadLetteredAt).toBeNull();
    expect(r.publishAttempts).toBe(0);
  });

  it("rebuilds the full envelope, including envelope v2 fields, for the bus", async () => {
    const event = await emitSkoutEvent(db, config, {
      type: "reply.classified",
      tenantId: workspaceId,
      aggregateId: "t-1",
      causationId: "11111111-1111-4111-8111-111111111111",
      actor: { type: "ai", id: "reply-tagger" },
      data: { tag: "positive" },
    });
    let seen: unknown = null;
    await relaySkoutEventOutbox(db, config, {
      workspaceId,
      publish: async (e) => {
        if (e.id === event.id) seen = e;
        return "added";
      },
    });
    expect(seen).toEqual(event);
  });
});
