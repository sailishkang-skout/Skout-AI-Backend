import { Worker, Queue } from "bullmq";
import { createDb } from "@skout/db";
import { createLogger, withSpan } from "@skout/observability";
import type { Env } from "../config/env.js";
import { isRedisAvailable, redisBullMqConnection } from "../lib/redis.js";
import { executeDueDeletions } from "../services/account-deletion.service.js";
import { sendMail, type MailOptions } from "../services/mail.service.js";
import { DB_SHUTDOWN_TIMEOUT_SECONDS } from "../plugins/db.js";

const log = createLogger("account-deletion.worker");

const QUEUE_NAME = "account-deletion";

/**
 * Daily sweep: carries out approved account deletions whose grace period has ended. A request whose
 * situation changed since approval (someone joined, a new workspace) goes to `needs_review` instead.
 */
export async function startAccountDeletionWorker(config: Env) {
  if (!config.DATABASE_URL) {
    log.warn("DATABASE_URL not set — account deletion worker disabled");
    return () => Promise.resolve();
  }
  if (!(await isRedisAvailable(config))) {
    log.warn("Redis unavailable — account deletion worker disabled");
    return () => Promise.resolve();
  }

  const connection = redisBullMqConnection(config.REDIS_URL);
  const queue = new Queue(QUEUE_NAME, { connection });
  // 03:41 UTC daily: off the hour, away from the other sweeps.
  await queue.upsertJobScheduler("account-deletion-daily", { pattern: "41 3 * * *" }, { name: "account-deletion-daily", data: {} });

  const { db, sql } = createDb(config.DATABASE_URL);
  const notify = async (mail: MailOptions) => {
    await sendMail(config, mail);
  };
  const worker = new Worker(
    QUEUE_NAME,
    async () => {
      await withSpan("account-deletion.tick", async () => {
        const out = await executeDueDeletions(db, new Date(), { notify });
        log.info("account deletions executed", out);
      });
    },
    { connection }
  );
  worker.on("failed", (_job, err) => log.error("account deletion sweep failed", err));

  return async () => {
    await worker.close();
    await queue.close();
    await sql.end({ timeout: DB_SHUTDOWN_TIMEOUT_SECONDS });
  };
}
