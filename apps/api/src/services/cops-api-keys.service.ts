import {
  and,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { HttpError } from "../utils/http.js";
import { notifyPublicKeyChange } from "../lib/public-key-cache.js";
import {
  keyStatus,
  keyView,
  maskKey,
  type ApiKeyView,
  type KeyStatus,
} from "./public-api-keys.service.js";

const { apiKeys, apiRequestLog, workspaces, users, auditLogs } = schema;

/** Days of usage shown per key. */
export const KEY_USAGE_DAYS = 30;

export interface OpsKeyView extends ApiKeyView {
  workspace_id: string;
  workspace_name: string;
  created_by_email: string | null;
  usage: {
    requests: number;
    credits: number;
    errors: number;
    last_request_at: string | null;
  };
}

export interface ListKeysQuery {
  q?: string;
  workspaceId?: string;
  status?: KeyStatus | "all";
  type?: "live" | "test";
  limit?: number;
  /** ISO created_at of the last row of the previous page. */
  cursor?: string;
}

/** SQL for keyStatus(): revoked → expired → suspended → grace → active, same boundaries (<= now). */
function statusWhere(status: KeyStatus, now: Date): SQL | undefined {
  const revokedNow = and(
    isNotNull(apiKeys.revokedAt),
    lte(apiKeys.revokedAt, now),
  );
  const notRevoked = or(isNull(apiKeys.revokedAt), gt(apiKeys.revokedAt, now));
  const expired = lte(apiKeys.expiresAt, now);
  const live = and(notRevoked, gt(apiKeys.expiresAt, now));
  switch (status) {
    case "revoked":
      // Revoked, or a rotated key whose grace period ended before it expired.
      return or(
        revokedNow,
        and(
          notRevoked,
          gt(apiKeys.expiresAt, now),
          isNull(apiKeys.suspendedAt),
          isNotNull(apiKeys.graceUntil),
          lte(apiKeys.graceUntil, now),
        ),
      );
    case "expired":
      return and(notRevoked, expired);
    case "suspended":
      return and(live, isNotNull(apiKeys.suspendedAt));
    case "grace":
      return and(
        live,
        isNull(apiKeys.suspendedAt),
        isNotNull(apiKeys.graceUntil),
        gt(apiKeys.graceUntil, now),
      );
    case "active":
      return and(live, isNull(apiKeys.suspendedAt), isNull(apiKeys.graceUntil));
  }
}

/**
 * PAPI-092 (OPS-3): every customer key across workspaces, masked, with its last 30 days of usage,
 * newest first. Never returns a key secret or hash.
 */
export async function listAllApiKeys(
  db: Db,
  query: ListKeysQuery,
  now = new Date(),
): Promise<{ data: OpsKeyView[]; next_cursor: string | null }> {
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
  const conds: (SQL | undefined)[] = [];
  if (query.workspaceId) conds.push(eq(apiKeys.workspaceId, query.workspaceId));
  if (query.type) conds.push(eq(apiKeys.type, query.type));
  if (query.status && query.status !== "all")
    conds.push(statusWhere(query.status, now));
  if (query.cursor) conds.push(lt(apiKeys.createdAt, new Date(query.cursor)));
  const q = query.q?.trim();
  if (q) {
    const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
    // The prefix is what the masked key shows after sk_live_/sk_test_, so ops can paste it to find the key.
    const prefix = q.replace(/^sk_(live|test)_/, "").replace(/_.*$/, "");
    conds.push(
      or(
        ilike(apiKeys.name, like),
        ilike(workspaces.name, like),
        eq(apiKeys.prefix, prefix),
      ),
    );
  }
  const rows = await db
    .select({
      key: apiKeys,
      workspaceName: workspaces.name,
      creatorEmail: users.email,
    })
    .from(apiKeys)
    .innerJoin(workspaces, eq(workspaces.id, apiKeys.workspaceId))
    .leftJoin(users, eq(users.id, apiKeys.createdBy))
    .where(and(...conds))
    .orderBy(desc(apiKeys.createdAt))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const ids = page.map((r) => r.key.id);
  const since = new Date(now.getTime() - KEY_USAGE_DAYS * 86_400_000);
  const usage = ids.length
    ? await db
        .select({
          keyId: apiRequestLog.apiKeyId,
          requests: sql<number>`count(*)::int`,
          credits: sql<number>`coalesce(sum(${apiRequestLog.creditsCharged}), 0)::int`,
          errors: sql<number>`count(*) filter (where ${apiRequestLog.statusCode} >= 400)::int`,
          last: sql<Date | null>`max(${apiRequestLog.createdAt})`,
        })
        .from(apiRequestLog)
        .where(
          and(
            inArray(apiRequestLog.apiKeyId, ids),
            gte(apiRequestLog.createdAt, since),
          ),
        )
        .groupBy(apiRequestLog.apiKeyId)
    : [];
  const byKey = new Map(usage.map((u) => [u.keyId, u]));
  return {
    data: page.map((r) => {
      const u = byKey.get(r.key.id);
      const last = u?.last ? new Date(u.last).toISOString() : null;
      return {
        ...keyView(r.key, now),
        workspace_id: r.key.workspaceId,
        workspace_name: r.workspaceName,
        created_by_email: r.creatorEmail ?? null,
        usage: {
          requests: u?.requests ?? 0,
          credits: u?.credits ?? 0,
          errors: u?.errors ?? 0,
          last_request_at: last,
        },
      };
    }),
    next_cursor:
      rows.length > limit
        ? page[page.length - 1]!.key.createdAt.toISOString()
        : null,
  };
}

export type OpsKeyAction = "suspend" | "unsuspend" | "revoke";

export interface OpsKeyActionResult {
  key: ApiKeyView;
  workspace_id: string;
  workspace_name: string;
  masked_key: string;
  key_name: string;
}

/**
 * PAPI-092: Skout ops suspend (reversible), lift a suspension, or revoke (permanent) a customer key,
 * always with a reason. Audited in the customer's workspace as staff, and dropped from every
 * instance's key cache at once. The caller emails the workspace owners.
 */
export async function opsKeyAction(
  db: Db,
  input: {
    keyId: string;
    staffId: string;
    action: OpsKeyAction;
    reason: string;
  },
  now = new Date(),
): Promise<OpsKeyActionResult> {
  const reason = input.reason.trim();
  if (!reason)
    throw new HttpError("reason_required", 422, { message: "Give a reason." });
  const result = await db.transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const [row] = await tx
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.id, input.keyId))
      .for("update")
      .limit(1);
    if (!row)
      throw new HttpError("not_found", 404, { message: "Key not found." });
    const before = keyStatus(row, now);
    if (before === "revoked" || before === "expired") {
      throw new HttpError("key_not_usable", 409, {
        message: `This key is already ${before}.`,
      });
    }
    if (input.action === "suspend" && row.suspendedAt)
      throw new HttpError("already_suspended", 409, {
        message: "This key is already suspended.",
      });
    if (input.action === "unsuspend" && !row.suspendedAt)
      throw new HttpError("not_suspended", 409, {
        message: "This key isn't suspended.",
      });

    const set =
      input.action === "suspend"
        ? {
            suspendedAt: now,
            suspendedReason: reason,
            suspendedBy: input.staffId,
          }
        : input.action === "unsuspend"
          ? { suspendedAt: null, suspendedReason: null, suspendedBy: null }
          : { revokedAt: now, revokeReason: reason };
    const [updated] = await tx
      .update(apiKeys)
      .set(set)
      .where(eq(apiKeys.id, row.id))
      .returning();
    const masked = maskKey(row.type, row.prefix);
    await tx.insert(auditLogs).values({
      workspaceId: row.workspaceId,
      actorId: null,
      actorType: "staff",
      actorRef: input.staffId,
      action:
        input.action === "suspend"
          ? "api_key.suspended"
          : input.action === "unsuspend"
            ? "api_key.unsuspended"
            : "api_key.revoked",
      entityType: "api_key",
      entityId: row.id,
      beforeState: { masked_key: masked, status: before },
      afterState: { status: keyStatus(updated!, now), by: "customerops" },
      reason,
    });
    const [ws] = await tx
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, row.workspaceId))
      .limit(1);
    return {
      key: keyView(updated!, now),
      workspace_id: row.workspaceId,
      workspace_name: ws?.name ?? "",
      masked_key: masked,
      key_name: row.name,
      prefix: row.prefix,
    };
  });
  await notifyPublicKeyChange({ prefixes: [result.prefix] });
  const { prefix: _prefix, ...rest } = result;
  return rest;
}
