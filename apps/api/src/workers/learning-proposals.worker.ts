import { Queue, Worker } from "bullmq";
import { createDb, schema } from "@skout/db";
import { createLogger, withSpan } from "@skout/observability";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import { generateLearningProposals } from "../services/learning-proposals.service.js";

const log = createLogger("learning-proposals.worker");
const QUEUE_NAME = "learning-proposals";

/** Phase E / N8 — weekly (Monday 07:00 UTC), measured outcomes become proposals for a person. */
export async function startLearningProposalsWorker(config: Env) {
  if (!config.DATABASE_URL) {
    log.warn("DATABASE_URL not set — learning proposals disabled");
    return () => Promise.resolve();
  }
  if (!(await isRedisAvailable(config))) {
    log.warn("Redis unavailable — learning proposals disabled");
    return () => Promise.resolve();
  }
  const connection = redisBullMqConnection(config.REDIS_URL);
  const queue = new Queue(QUEUE_NAME, { connection });
  await queue.upsertJobScheduler("learning-proposals-all", { pattern: "0 7 * * 1" }, { name: "learning-proposals-all", data: {} });
  const { db, sql } = createDb(config.DATABASE_URL);

  const worker = new Worker(
    QUEUE_NAME,
    async () => {
      await withSpan("learning-proposals.tick", async () => {
        const all = await db.select({ id: schema.workspaces.id }).from(schema.workspaces);
        for (const ws of all) {
          try {
            const out = await generateLearningProposals(db, ws.id);
            if (out.thresholdProposals + out.variantRecommendations > 0) log.info("learning proposals raised", { workspaceId: ws.id, ...out });
          } catch (err) {
            log.error("learning proposals failed for workspace", err, { workspaceId: ws.id });
          }
        }
      });
    },
    { connection, concurrency: 1 }
  );
  worker.on("failed", (job, err) => log.error("learning proposals job failed", err, { jobId: job?.id }));
  return async () => {
    await worker.close();
    await queue.close();
    await sql.end();
  };
}
