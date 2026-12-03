import { Queue, Worker } from "bullmq";
import { createDb, schema } from "@skout/db";
import { createLogger, withSpan } from "@skout/observability";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import { sweepDealRisk } from "../services/deal-risk.service.js";

const log = createLogger("deal-risk-sweep.worker");
const QUEUE_NAME = "deal-risk-sweep";

/** Phase E / N9 — once a day, flag open deals at risk into the attention queue. */
export async function startDealRiskSweepWorker(config: Env) {
  if (!config.DATABASE_URL) {
    log.warn("DATABASE_URL not set — deal risk sweep disabled");
    return () => Promise.resolve();
  }
  if (!(await isRedisAvailable(config))) {
    log.warn("Redis unavailable — deal risk sweep disabled");
    return () => Promise.resolve();
  }
  const connection = redisBullMqConnection(config.REDIS_URL);
  const queue = new Queue(QUEUE_NAME, { connection });
  await queue.upsertJobScheduler("deal-risk-sweep-all", { pattern: "0 6 * * *" }, { name: "deal-risk-sweep-all", data: {} });
  const { db, sql } = createDb(config.DATABASE_URL);

  const worker = new Worker(
    QUEUE_NAME,
    async () => {
      await withSpan("deal-risk-sweep.tick", async () => {
        const all = await db.select({ id: schema.workspaces.id }).from(schema.workspaces);
        let flagged = 0;
        for (const ws of all) {
          try {
            flagged += (await sweepDealRisk(db, ws.id)).flagged;
          } catch (err) {
            log.error("deal risk sweep failed for workspace", err, { workspaceId: ws.id });
          }
        }
        if (flagged > 0) log.info(`Deal risk sweep flagged ${flagged} deal(s)`);
      });
    },
    { connection, concurrency: 1 }
  );
  worker.on("failed", (job, err) => log.error("deal risk sweep job failed", err, { jobId: job?.id }));
  log.info("Deal risk sweep worker started (daily 06:00 UTC)");
  return async () => {
    await worker.close();
    await queue.close();
    await sql.end();
  };
}
