import {
  createEvent,
  relayCopsOutboxRow,
  GTM_OUTCOME_EVENT_TYPES,
  type CreateEventInput,
  type SkoutEvent,
  type SkoutEventType,
} from "@skout/shared";
import { createLogger } from "@skout/observability";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import { schema } from "@skout/db";
import type { Db } from "@skout/db";
import type { Env } from "../config/env.js";
import { enqueueDexterEventJob } from "../workers/dexter-event.queue.js";

const log = createLogger("skout-event");

/**
 * §7.3 / R6 — the event spine. `skout_events` is the outbox: the event is written first, then
 * published to the BullMQ bus (`skout-dexter-event`). If Redis is down or slow the row stays
 * unpublished and `relaySkoutEventOutbox` retries it with backoff, dead-lettering after
 * COPS_OUTBOX_MAX_ATTEMPTS. Consumers (metrics, webhooks, the Dexter orchestrator) run in the
 * bus worker, each at most once per event (dexter-event.worker.ts).
 *
 * Emitting never fails the caller's action. When the outbox row cannot be written (e.g. no db,
 * or a tenant id that is not a workspace), the event is published directly as before.
 */
export async function emitSkoutEvent<T extends Record<string, unknown>>(
  db: Db | null,
  config: Env,
  input: CreateEventInput<T>
): Promise<SkoutEvent<T>> {
  const event = createEvent(input);

  let stored = false;
  if (db) {
    stored = await db
      .insert(schema.skoutEvents)
      .values({
        id: event.id,
        workspaceId: event.tenantId,
        type: event.type,
        aggregateId: event.aggregateId,
        correlationId: event.correlationId,
        causationId: event.causationId ?? null,
        actorType: event.actor?.type ?? null,
        actorId: event.actor?.id ?? null,
        data: event.data,
        occurredAt: new Date(event.occurredAt),
      })
      .then(() => true)
      .catch((err: unknown) => {
        log.warn("could not write skout event to the outbox; publishing directly", {
          type: event.type,
          err: err instanceof Error ? err.message : String(err),
        });
        return false;
      });
  }

  const outcome = await enqueueDexterEventJob(config, { event }).catch(() => "failed" as const);
  if (stored && db) {
    if (outcome === "added") {
      await markPublished(db, event.id).catch(() => undefined);
    } else {
      log.info("skout event left for the outbox relay", { type: event.type, id: event.id, outcome });
    }
  } else if (outcome !== "added") {
    log.warn("skout event could not be stored or published", { type: event.type, id: event.id, outcome });
  }

  log.debug("emitted skout event", { type: event.type, id: event.id, correlationId: event.correlationId });
  return event;
}

async function markPublished(db: Db, id: string): Promise<void> {
  await db
    .update(schema.skoutEvents)
    .set({ publishedAt: new Date(), lastPublishError: null })
    .where(eq(schema.skoutEvents.id, id));
}

/** Rebuilds the envelope from an outbox row. */
export function skoutEventFromRow(row: typeof schema.skoutEvents.$inferSelect): SkoutEvent {
  return {
    id: row.id,
    type: row.type as SkoutEventType,
    version: "1",
    tenantId: row.workspaceId,
    aggregateId: row.aggregateId,
    correlationId: row.correlationId,
    occurredAt: row.occurredAt.toISOString(),
    data: (row.data ?? {}) as Record<string, unknown>,
    ...(row.causationId ? { causationId: row.causationId } : {}),
    ...(row.actorType ? { actor: { type: row.actorType as NonNullable<SkoutEvent["actor"]>["type"], id: row.actorId } } : {}),
  };
}

/**
 * R6 — one relay pass: publish due, unpublished outbox rows. Rows are claimed with
 * FOR UPDATE SKIP LOCKED so two relays never publish the same row at once; the bus job id is the
 * event id, and every consumer is idempotent, so a row published twice is still handled once.
 */
export async function relaySkoutEventOutbox(
  db: Db,
  config: Env,
  opts: {
    limit?: number;
    /** Only this workspace's rows (support replay, tests). Omit for the normal relay. */
    workspaceId?: string;
    publish?: (event: SkoutEvent) => Promise<"added" | "failed" | "timeout">;
  } = {}
): Promise<{ published: number; retried: number; deadLettered: number }> {
  const publish = opts.publish ?? ((event: SkoutEvent) => enqueueDexterEventJob(config, { event }));
  const { skoutEvents } = schema;
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(skoutEvents)
      .where(
        and(
          isNull(skoutEvents.publishedAt),
          isNull(skoutEvents.deadLetteredAt),
          // Database time on both sides: next_publish_at defaults to now() in Postgres.
          lte(skoutEvents.nextPublishAt, sql`now()`),
          opts.workspaceId ? eq(skoutEvents.workspaceId, opts.workspaceId) : undefined
        )
      )
      .orderBy(asc(skoutEvents.nextPublishAt))
      .limit(opts.limit ?? 100)
      .for("update", { skipLocked: true });

    const counts = { published: 0, retried: 0, deadLettered: 0 };
    for (const row of rows) {
      const update = await relayCopsOutboxRow({ id: row.id, attempts: row.publishAttempts, envelope: skoutEventFromRow(row) }, async (envelope) => {
        const outcome = await publish(envelope as SkoutEvent);
        if (outcome !== "added") throw new Error(`bus publish ${outcome}`);
      });
      if (update.kind === "published") {
        counts.published++;
        await tx.update(skoutEvents).set({ publishedAt: update.publishedAt, lastPublishError: null }).where(eq(skoutEvents.id, row.id));
      } else if (update.kind === "retry") {
        counts.retried++;
        await tx
          .update(skoutEvents)
          .set({ publishAttempts: update.attempts, nextPublishAt: update.nextAttemptAt, lastPublishError: update.lastError })
          .where(eq(skoutEvents.id, row.id));
      } else {
        counts.deadLettered++;
        log.error("skout event dead-lettered after repeated publish failures", undefined, { id: row.id, type: row.type });
        await tx
          .update(skoutEvents)
          .set({ publishAttempts: update.attempts, deadLetteredAt: update.deadLetteredAt, lastPublishError: update.lastError })
          .where(eq(skoutEvents.id, row.id));
      }
    }
    return counts;
  });
}

/** Puts dead-lettered events back on the relay (support replay). Scoped to one workspace. */
export async function replayDeadLetteredSkoutEvents(db: Db, workspaceId: string, ids?: string[]): Promise<number> {
  const { skoutEvents } = schema;
  const rows = await db
    .update(skoutEvents)
    .set({ deadLetteredAt: null, publishAttempts: 0, nextPublishAt: sql`now()` })
    .where(
      and(
        eq(skoutEvents.workspaceId, workspaceId),
        isNotNull(skoutEvents.deadLetteredAt),
        ids && ids.length > 0 ? inArray(skoutEvents.id, ids) : undefined
      )
    )
    .returning({ id: skoutEvents.id });
  return rows.length;
}

export interface ListSkoutEventsOptions {
  type?: string;
  /** Keyset pagination — pass the last-seen row's occurredAt to fetch the next older page. */
  before?: string | Date;
  limit?: number;
}

/**
 * §7.3 SP-11 — reverse-chronological event feed for the Dexter command center's event timeline.
 * Tenant-scoped, filterable by exact event type, keyset-paginated on occurredAt (not
 * offset-based — an event feed is append-heavy and offset pagination drifts under concurrent
 * writes).
 */
export async function listSkoutEvents(db: Db, workspaceId: string, options: ListSkoutEventsOptions = {}) {
  const { skoutEvents } = schema;
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);

  const conditions = [eq(skoutEvents.workspaceId, workspaceId)];
  if (options.type) conditions.push(eq(skoutEvents.type, options.type));
  if (options.before) conditions.push(lt(skoutEvents.occurredAt, new Date(options.before)));

  return db
    .select()
    .from(skoutEvents)
    .where(and(...conditions))
    .orderBy(desc(skoutEvents.occurredAt))
    .limit(limit);
}

export function isDexterSpineEvent(type: string): type is SkoutEventType {
  return (
    type.startsWith("icp.") ||
    type.startsWith("tam.") ||
    type.startsWith("regional_brief.") ||
    type.startsWith("dexter.") ||
    (GTM_OUTCOME_EVENT_TYPES as readonly string[]).includes(type)
  );
}