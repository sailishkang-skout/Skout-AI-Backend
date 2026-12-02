import { eq } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { createLogger } from "@skout/observability";
import { digestsEqual, hmacSha256Hex } from "../lib/api-key-crypto.js";
import { notifyPublicKeyChange } from "../lib/public-key-cache.js";
import type { MailOptions } from "./mail.service.js";
import {
  keyStatus,
  maskKey,
  parsePublicApiKey,
} from "./public-api-keys.service.js";
import { notifyOwnersOfLeakedKey } from "./public-api-key-notify.service.js";

const log = createLogger("api-key-leak");
const { apiKeys, auditLogs } = schema;

export const LEAK_REVOKE_REASON = "Leaked: reported by GitHub secret scanning";

export interface LeakReport {
  token: string;
  /** Where GitHub found it. Shown to the owners, never fetched. */
  url?: string;
}

/**
 * PAPI-110 (KEY-13): revokes each reported key that is really ours. The whole key must match, so a
 * prefix alone can't revoke anything. A key that no longer works is left alone, which also makes a
 * replayed report harmless: no second audit event or email.
 */
export async function revokeLeakedKeys(
  db: Db,
  deps: {
    pepper: string;
    send: (m: MailOptions) => Promise<unknown>;
    appUrl: string | undefined;
  },
  reports: LeakReport[],
  now = new Date(),
): Promise<{ revoked: number }> {
  let revoked = 0;
  const unique = new Map(reports.map((r) => [r.token, r]));
  for (const report of unique.values()) {
    const parsed = parsePublicApiKey(report.token);
    if (!parsed) continue;
    const key = await db.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      const [row] = await tx
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.prefix, parsed.prefix))
        .for("update")
        .limit(1);
      if (!row || row.type !== parsed.type) return null;
      if (!digestsEqual(hmacSha256Hex(report.token, deps.pepper), row.keyHmac))
        return null;
      const before = keyStatus(row, now);
      if (before === "revoked" || before === "expired") return null;
      await tx
        .update(apiKeys)
        .set({ revokedAt: now, revokeReason: LEAK_REVOKE_REASON })
        .where(eq(apiKeys.id, row.id));
      await tx.insert(auditLogs).values({
        workspaceId: row.workspaceId,
        actorId: null,
        actorType: "system",
        actorRef: "github-secret-scanning",
        action: "api_key.revoked",
        entityType: "api_key",
        entityId: row.id,
        beforeState: {
          masked_key: maskKey(row.type, row.prefix),
          status: before,
        },
        afterState: { status: "revoked", by: "github_secret_scanning" },
        reason: LEAK_REVOKE_REASON,
      });
      return row;
    });
    if (!key) continue;
    revoked++;
    // KEY-9: drop it from every instance's cache at once.
    await notifyPublicKeyChange({ prefixes: [key.prefix] });
    log.warn("API key revoked after a leak report", {
      workspaceId: key.workspaceId,
      keyId: key.id,
    });
    await notifyOwnersOfLeakedKey(db, deps.send, {
      workspaceId: key.workspaceId,
      keyName: key.name,
      maskedKey: maskKey(key.type, key.prefix),
      foundAt: report.url,
      appUrl: deps.appUrl,
    });
  }
  return { revoked };
}
