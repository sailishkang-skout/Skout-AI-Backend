import { Worker } from "bullmq";
import { captureException, createLogger } from "@skout/observability";
import { parseCopsEvent, processCopsEventOnce, type CopsPhase1EventType, type SkoutEvent } from "@skout/shared";
import { dispatchWebhookEvent, type WebhookEventType } from "../services/webhook.service.js";
import { rescoreAfterEnrichment } from "../services/enrichment-rescore.service.js";
import { handleReplyClassified } from "../services/conversation-pipeline.service.js";
import { attentionFromSignal } from "../services/attention-producers.service.js";
import { handleDexterEvent as handleOrchestratorEvent, TRIGGERABLE_EVENT_TYPES } from "./dexter-orchestrator.worker.js";
import { createDb, schema, type Db } from "@skout/db";
import { and, eq } from "drizzle-orm";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import { DEXTER_EVENT_QUEUE, type DexterEventJobPayload } from "./dexter-event.queue.js";
import { incrJourneyMetric } from "../services/journey-metrics.js";
import {
  getCopsNotificationRecipients,
  resolveCopsNotificationRoles,
} from "../services/cops-notification-routing.js";
import { deliverNotificationChannels } from "../services/notifications.service.js";
import { projectCopsEventToTimelineRow } from "../services/cops-timeline.service.js";
import { startFollowUp } from "../services/cops-follow-up.service.js";
import { ensureActivationInstance } from "../services/cops-activation.service.js";
import { handleTicketEscalated } from "../services/cops-onboarding-settings.service.js";
import { enqueueSequenceAdvanceJob } from "./sequence-enrollment.queue.js";

const log = createLogger("dexter-event.worker");
const { copsNotificationRoutes, copsProcessedEvents, notifications } = schema;

/**
 * §7.3 — Dexter event spine consumer (BullMQ transport).
 */
export async function handleDexterEvent(
  event: DexterEventJobPayload["event"],
  db: Db | null,
  config?: Env
): Promise<void> {
  if ("event_type" in event) {
    const copsEvent = parseCopsEvent(event);
    if (!db) throw new Error("DATABASE_URL is required to process COPS events idempotently");
    const processing = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .insert(copsProcessedEvents)
        .values({ consumer: "skout-dexter-event", eventId: copsEvent.event_id })
        .onConflictDoNothing()
        .returning({ eventId: copsProcessedEvents.eventId });
      if (!claimed) return { claimed: false, rows: [] };

      const [routeOverride] = await tx
        .select({ roleKeys: copsNotificationRoutes.roleKeys })
        .from(copsNotificationRoutes)
        .where(
          and(
            eq(copsNotificationRoutes.workspaceId, copsEvent.tenant_id),
            eq(copsNotificationRoutes.eventType, copsEvent.event_type)
          )
        )
        .limit(1);
      const roleKeys = resolveCopsNotificationRoles(
        copsEvent.event_type as CopsPhase1EventType,
        copsEvent.payload,
        routeOverride?.roleKeys
      );
      const recipientIds = await getCopsNotificationRecipients(tx, copsEvent.tenant_id, roleKeys);
      const title = `CustomerOps: ${copsEvent.event_type.replace(/([a-z])([A-Z])/g, "$1 $2")}`;
      const body = "A CustomerOps update is available for this record.";
      const rows = [];
      for (const userId of recipientIds) {
        const [row] = await tx
          .insert(notifications)
          .values({
            workspaceId: copsEvent.tenant_id,
            userId,
            type: `cops.${copsEvent.event_type}`,
            title,
            body,
            entityType: copsEvent.aggregate_type,
            entityId: copsEvent.aggregate_id,
            sourceEventId: copsEvent.event_id,
            deliveredChannels: ["in_app"],
          })
          .onConflictDoNothing()
          .returning();
        if (row) rows.push(row);
      }
      return { claimed: true, rows };
    });

    if (!processing.claimed) {
      log.info("recovered duplicate COPS event delivery", { eventId: copsEvent.event_id, type: copsEvent.event_type });
      if (!config) return;
      const existingRows = await db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, copsEvent.tenant_id),
            eq(notifications.sourceEventId, copsEvent.event_id)
          )
        );
      processing.rows = existingRows;
    }
    if (config) {
      for (const row of processing.rows) {
        await deliverNotificationChannels(db, config, {
          id: row.id,
          workspaceId: row.workspaceId,
          userId: row.userId,
          type: row.type,
          title: row.title,
          body: row.body,
          entityType: row.entityType,
          entityId: row.entityId,
          deliveredChannels: row.deliveredChannels as string[],
          readAt: row.readAt?.toISOString() ?? null,
          createdAt: row.createdAt.toISOString(),
        }, {
          eventId: copsEvent.event_id,
          correlationId: copsEvent.correlation_id,
          eventType: copsEvent.event_type,
        }, {
          retryFailedDelivery: true,
        });
      }
    }
    await projectCopsEventToTimelineRow(db, copsEvent);
    // COPS-05: every WelcomeEmailSent yields an enrollment or a task. startFollowUp is idempotent on
    // the event id, so a redelivery after a crash completes the follow-up without duplicating it.
    // COPS-05: a provisioned account starts its activation instance (idempotent per account).
    if (copsEvent.event_type === "WorkspaceProvisioned") {
      await ensureActivationInstance(db, copsEvent.tenant_id, copsEvent.aggregate_id);
    }
    // COPS-05 Appendix C: a critical escalation stops the onboarding follow-up, if the workspace opted in.
    if (copsEvent.event_type === "TicketEscalated") {
      await handleTicketEscalated(db, copsEvent as never);
    }
    if (copsEvent.event_type === "WelcomeEmailSent" && config) {
      await startFollowUp(db, copsEvent as never, {
        config,
        scheduleFirstStep: async ({ enrollmentId, workspaceId, prospectId, sequenceId, firstStepAt }) => {
          const delayMs = config.BYPASS_BUSINESS_HOURS || !firstStepAt ? 0 : Math.max(0, firstStepAt.getTime() - Date.now());
          await enqueueSequenceAdvanceJob(config, { enrollmentId, workspaceId, prospectId, sequenceId }, delayMs);
        },
      });
    }
    log.info("processed COPS event on the existing dexter event spine", {
      type: copsEvent.event_type,
      eventId: copsEvent.event_id,
      correlationId: copsEvent.correlation_id,
    });
    return;
  }

  await runSkoutEventConsumers(event, db, config);
  log.info("processed dexter spine event", { type: event.type, correlationId: event.correlationId });
}

/** One consumer of the SkoutEvent bus. Each runs at most once per event (cops_processed_events). */
export interface SkoutEventConsumer {
  name: string;
  handles: (event: SkoutEvent) => boolean;
  run: (event: SkoutEvent, db: Db | null, config?: Env) => Promise<void>;
}

export const SKOUT_EVENT_CONSUMERS: SkoutEventConsumer[] = [
  { name: "spine-metrics", handles: () => true, run: async (event) => recordSpineMetric(event) },
  {
    // Webhooks used to be sent inline from emitSkoutEvent; now they are a bus consumer, so an
    // event that waited in the outbox still reaches customer endpoints.
    name: "spine-webhooks",
    handles: () => true,
    run: async (event, db, config) => {
      if (!db || !config) return;
      await dispatchWebhookEvent(db, config, event.type as WebhookEventType, event.tenantId, event as unknown as Record<string, unknown>);
    },
  },
  {
    // Phase D / N1 — a classified reply is logged on the CRM timeline, raises attention, and a
    // meeting request becomes a (governed) follow-up task.
    name: "conversation-pipeline",
    handles: (event) => event.type === "reply.classified",
    run: async (event, db) => {
      if (!db) return;
      await handleReplyClassified(db, event);
    },
  },
  {
    // Phase D / N2-N3 — a new signal re-prioritises the attention queue.
    name: "attention-signals",
    handles: (event) => event.type === "signal.detected",
    run: async (event, db) => {
      if (!db) return;
      await attentionFromSignal(db, event);
    },
  },
  {
    // R14 — enrichment results feed scoring (opt-in per workspace; see enrichment-rescore.service.ts).
    name: "enrichment-rescore",
    handles: (event) => event.type === "enrichment.completed",
    run: async (event, db, config) => {
      if (!db || !config) return;
      const outcome = await rescoreAfterEnrichment(db, config, event);
      log.debug("enrichment rescore", { outcome, eventId: event.id });
    },
  },
  {
    // R6 (F-07) — the orchestrator listened on a separate queue that only the signal sweep wrote
    // to, so icp/tam/regional_brief approvals never reached it. It now consumes the main bus.
    name: "dexter-orchestrator",
    handles: (event) => TRIGGERABLE_EVENT_TYPES.has(event.type),
    run: async (event, db, config) => {
      if (!db || !config) return;
      await handleOrchestratorEvent(db, config, event as SkoutEvent<Record<string, unknown>>);
    },
  },
];

/**
 * Runs every consumer that handles the event. A consumer that already processed this event id is
 * skipped, and a failing consumer releases its claim and rethrows so the bus retries it, while
 * consumers that already succeeded are not repeated.
 */
export async function runSkoutEventConsumers(
  event: SkoutEvent,
  db: Db | null,
  config?: Env,
  consumers: SkoutEventConsumer[] = SKOUT_EVENT_CONSUMERS
): Promise<void> {
  const store = db
    ? {
        insertIfAbsent: async (consumer: string, eventId: string) => {
          const [claimed] = await db
            .insert(copsProcessedEvents)
            .values({ consumer, eventId })
            .onConflictDoNothing()
            .returning({ eventId: copsProcessedEvents.eventId });
          return Boolean(claimed);
        },
        release: async (consumer: string, eventId: string) => {
          await db
            .delete(copsProcessedEvents)
            .where(and(eq(copsProcessedEvents.consumer, consumer), eq(copsProcessedEvents.eventId, eventId)));
        },
      }
    : null;

  const failures: unknown[] = [];
  for (const consumer of consumers) {
    if (!consumer.handles(event)) continue;
    try {
      if (store) await processCopsEventOnce(store, consumer.name, event.id, () => consumer.run(event, db, config));
      else await consumer.run(event, db, config);
    } catch (err) {
      failures.push(err);
      log.warn("skout event consumer failed", { consumer: consumer.name, type: event.type, id: event.id, err: String(err) });
    }
  }
  if (failures.length > 0) throw failures[0];
}

function recordSpineMetric(event: SkoutEvent): void {
  switch (event.type) {
    case "icp.approved":
      incrJourneyMetric("icpApproved");
      break;
    case "tam.approved":
      incrJourneyMetric("tamApproved");
      break;
    case "regional_brief.approved":
      incrJourneyMetric("regionalBriefApproved");
      break;
    case "dexter.plan.proposed":
    case "dexter.plan.approved":
    case "dexter.plan.invoked":
    case "dexter.action.executed":
    case "dexter.learning.approved":
      incrJourneyMetric("dexterPlanInvoke");
      break;
    default:
      break;
  }
}

export async function startDexterEventWorker(config: Env): Promise<() => Promise<void>> {
  if (!config.REDIS_URL || !(await isRedisAvailable(config))) {
    log.warn("REDIS_URL unset or unavailable — dexter event worker not started");
    return async () => {};
  }

  const database = config.DATABASE_URL ? createDb(config.DATABASE_URL) : null;
  const worker = new Worker<DexterEventJobPayload>(
    DEXTER_EVENT_QUEUE,
    async (job) => {
      await handleDexterEvent(job.data.event, database?.db ?? null, config);
    },
    { connection: redisBullMqConnection(config.REDIS_URL), concurrency: 4 }
  );

  worker.on("failed", (job, err) => {
    log.error("dexter event job failed", { jobId: job?.id, err: err.message });
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      captureException(err, {
        module: "dexter-event.worker",
        jobId: job.id,
        eventId: "id" in job.data.event ? job.data.event.id : job.data.event.event_id,
        eventType: "type" in job.data.event ? job.data.event.type : job.data.event.event_type,
        attempts: job.attemptsMade,
      });
    }
  });

  log.info("dexter event worker started");
  return async () => {
    await worker.close();
    await database?.sql.end();
  };
}
