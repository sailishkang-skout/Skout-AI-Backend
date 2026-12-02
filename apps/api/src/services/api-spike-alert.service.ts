import { createHash } from "node:crypto";
import { schema, type Db } from "@skout/db";
import { createLogger } from "@skout/observability";
import { getCopsNotificationRecipients } from "./cops-notification-routing.js";
import { internalWorkspaceId } from "./ops-access.service.js";
import { alertFields } from "./public-api-metrics.service.js";
import {
  detectApiSpikes,
  SPIKE_MULTIPLIER,
  type ApiSpike,
} from "./cops-api-abuse.service.js";

const log = createLogger("api-spike-alert");

/** Who in the ops workspace hears about API spikes: the same people as other operational alerts. */
export const API_SPIKE_ALERT_ROLE_KEYS = [
  "admin",
  "owner",
  "engineering",
] as const;

/** One stable id per key per UTC day, so the hourly run alerts once a day per spiking key. */
export function spikeEventId(keyId: string, now: Date): string {
  const h = createHash("sha256")
    .update(`api-spike:${keyId}:${now.toISOString().slice(0, 10)}`)
    .digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function spikeAlertText(s: ApiSpike): { title: string; body: string } {
  const why =
    s.ratio === null
      ? `${s.last_24h.toLocaleString("en-US")} requests in the last 24 hours with no traffic in the 7 days before.`
      : `${s.last_24h.toLocaleString("en-US")} requests in the last 24 hours, ${s.ratio}× its 7-day daily average of ${s.daily_average_7d}.`;
  return {
    title:
      `[API spike] ${s.key_name} (${s.masked_key}) in ${s.workspace_name || "a workspace"}`.slice(
        0,
        500,
      ),
    body: `${why}\n\nReview it in CustomerOps → Access → API abuse; suspend the key there if it looks like abuse.`,
  };
}

/**
 * PRD §9.4: alerts CustomerOps when a key exceeds 5× its 7-day average. Runs hourly; creates an in-app
 * notification for the Admin, Owner and Engineering members of the ops workspace (OPS_ALERT_WORKSPACE_ID,
 * else the Skout workspace), at most once per key per day.
 */
export async function runApiSpikeAlerts(
  db: Db,
  cfg: {
    opsWorkspaceId: string | undefined;
    INTERNAL_WORKSPACE_ID: string | undefined;
    spikeMinRequests: number;
  },
  now = new Date(),
): Promise<{ spikes: number; notified: number }> {
  const spikes = await detectApiSpikes(db, cfg.spikeMinRequests, now);
  if (!spikes.length) return { spikes: 0, notified: 0 };
  for (const s of spikes)
    log.warn(
      "public API key spike",
      alertFields("spike", {
        key_id: s.key_id,
        last_24h: s.last_24h,
        ratio: s.ratio,
      }),
    );
  const workspaceId =
    cfg.opsWorkspaceId ?? (await internalWorkspaceId(db, cfg));
  if (!workspaceId) {
    log.warn("API spikes found but there is no ops workspace to alert", {
      spikes: spikes.length,
    });
    return { spikes: spikes.length, notified: 0 };
  }
  const recipients = await getCopsNotificationRecipients(
    db,
    workspaceId,
    API_SPIKE_ALERT_ROLE_KEYS,
  );
  if (!recipients.length)
    log.warn("API spike alert had no recipients", { workspaceId });
  let notified = 0;
  for (const s of spikes) {
    const { title, body } = spikeAlertText(s);
    for (const userId of recipients) {
      const inserted = await db
        .insert(schema.notifications)
        .values({
          workspaceId,
          userId,
          type: "cops.api_spike",
          title,
          body,
          entityType: "api_key",
          entityId: s.key_id,
          sourceEventId: spikeEventId(s.key_id, now),
          deliveredChannels: ["in_app"],
        })
        .onConflictDoNothing()
        .returning({ id: schema.notifications.id });
      notified += inserted.length;
    }
  }
  log.info("API spike alerts", {
    spikes: spikes.length,
    notified,
    multiplier: SPIKE_MULTIPLIER,
  });
  return { spikes: spikes.length, notified };
}
