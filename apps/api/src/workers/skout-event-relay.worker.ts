import { createDb } from "@skout/db";
import type { Db } from "@skout/db";
import { captureException, createLogger } from "@skout/observability";
import type { Env } from "../config/env.js";
import { isRedisAvailable } from "../lib/redis.js";
import { relaySkoutEventOutbox } from "../services/skout-event.service.js";

const log = createLogger("skout-event-relay.worker");

const POLL_INTERVAL_MS = 2_000;
/** Wait after a failed pass so a down Redis or Postgres is not hammered or spammed to Sentry. */
const FAILURE_BACKOFF_MS = 30_000;

/**
 * R6 — publishes SkoutEvents that emitSkoutEvent wrote to the outbox but could not put on the bus
 * (Redis down or slow). Same loop shape as the COPS outbox relay.
 */
export async function startSkoutEventRelay(db: Db, config: Env): Promise<() => Promise<void>> {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activePass: Promise<void> | null = null;
  let consecutiveFailures = 0;

  const tick = async () => {
    if (stopped) return;
    activePass = (async () => {
      try {
        const counts = await relaySkoutEventOutbox(db, config);
        consecutiveFailures = 0;
        if (counts.published + counts.retried + counts.deadLettered > 0) log.info("skout event relay pass", counts);
      } catch (err) {
        consecutiveFailures++;
        if (consecutiveFailures === 1) {
          log.error("skout event relay pass failed", { error: String(err) });
          captureException(err, { component: "skout-event-relay" });
        }
      } finally {
        activePass = null;
        if (!stopped) timer = setTimeout(() => void tick(), consecutiveFailures > 0 ? FAILURE_BACKOFF_MS : POLL_INTERVAL_MS);
      }
    })();
    await activePass;
  };
  void tick();

  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await activePass;
  };
}

export async function startSkoutEventRelayWorker(config: Env): Promise<() => Promise<void>> {
  if (!config.DATABASE_URL) {
    log.warn("DATABASE_URL not set — skout event relay disabled");
    return async () => {};
  }
  if (!(await isRedisAvailable(config))) {
    log.warn("skout event relay not started: Redis is not configured");
    return async () => {};
  }
  const database = createDb(config.DATABASE_URL);
  const stop = await startSkoutEventRelay(database.db, config);
  return async () => {
    await stop();
    await database.sql.end();
  };
}
