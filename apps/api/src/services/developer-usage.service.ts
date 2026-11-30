import { and, desc, eq, gte, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { API_PRICE_OPERATIONS, type ApiPriceOperation } from "@skout/shared";
import { availableCredits } from "./api-credits.service.js";
import type { ApiPricingService } from "./api-pricing.service.js";
import { maskKey } from "./public-api-keys.service.js";

const { apiRequestLog, apiKeys } = schema;

/** Days of history in the usage chart. */
export const USAGE_CHART_DAYS = 30;
/** Rows in the recent-requests table. */
export const RECENT_REQUESTS_LIMIT = 50;
/** Rows in the CSV export (the chart window, capped so one export stays small). */
export const CSV_EXPORT_LIMIT = 10_000;

export interface RecentRequest {
  created_at: string;
  key: { id: string; name: string; masked_key: string } | null;
  method: string;
  endpoint: string;
  status: number;
  error_code: string | null;
  credits: number;
  request_id: string;
}

/** Settings → Developers → Usage (PAPI-083, UI-3). */
export interface DeveloperUsage {
  credits: { balance: number; held: number; available: number };
  /** Credits the workspace spent through the public API (UTC day and month). */
  spent: { today: number; this_month: number };
  /** One row per UTC day and endpoint with traffic, oldest first, over the last USAGE_CHART_DAYS days. */
  daily: {
    date: string;
    endpoint: string;
    requests: number;
    credits: number;
  }[];
  recent: RecentRequest[];
  /** Credits per operation for this workspace, as currently charged. */
  prices: Record<ApiPriceOperation, number>;
}

function startOfUtcDay(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

async function requestRows(
  db: Db,
  workspaceId: string,
  since: Date,
  limit: number,
): Promise<RecentRequest[]> {
  const rows = await db
    .select({
      createdAt: apiRequestLog.createdAt,
      keyId: apiKeys.id,
      keyName: apiKeys.name,
      keyType: apiKeys.type,
      keyPrefix: apiKeys.prefix,
      method: apiRequestLog.method,
      endpoint: apiRequestLog.endpoint,
      status: apiRequestLog.statusCode,
      errorCode: apiRequestLog.errorCode,
      credits: apiRequestLog.creditsCharged,
      requestId: apiRequestLog.requestId,
    })
    .from(apiRequestLog)
    .leftJoin(apiKeys, eq(apiKeys.id, apiRequestLog.apiKeyId))
    .where(
      and(
        eq(apiRequestLog.workspaceId, workspaceId),
        gte(apiRequestLog.createdAt, since),
      ),
    )
    .orderBy(desc(apiRequestLog.createdAt))
    .limit(limit);
  return rows.map((r) => ({
    created_at: r.createdAt.toISOString(),
    key: r.keyId
      ? {
          id: r.keyId,
          name: r.keyName!,
          masked_key: maskKey(r.keyType!, r.keyPrefix!),
        }
      : null,
    method: r.method,
    endpoint: r.endpoint,
    status: r.status,
    error_code: r.errorCode,
    credits: r.credits,
    request_id: r.requestId,
  }));
}

export async function developerUsage(
  db: Db,
  pricing: Pick<ApiPricingService, "priceList">,
  workspaceId: string,
  now = new Date(),
): Promise<DeveloperUsage> {
  const today = startOfUtcDay(now);
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const chartStart = new Date(
    today.getTime() - (USAGE_CHART_DAYS - 1) * 86_400_000,
  );
  const day = sql<string>`to_char(date_trunc('day', ${apiRequestLog.createdAt} at time zone 'UTC'), 'YYYY-MM-DD')`;

  const [credits, [spent], daily, recent, prices] = await Promise.all([
    availableCredits(db, workspaceId, now),
    db
      .select({
        today: sql<number>`coalesce(sum(${apiRequestLog.creditsCharged}) filter (where ${apiRequestLog.createdAt} >= ${today.toISOString()}), 0)::int`,
        month: sql<number>`coalesce(sum(${apiRequestLog.creditsCharged}), 0)::int`,
      })
      .from(apiRequestLog)
      .where(
        and(
          eq(apiRequestLog.workspaceId, workspaceId),
          gte(apiRequestLog.createdAt, month),
        ),
      ),
    db
      .select({
        date: day,
        endpoint: apiRequestLog.endpoint,
        requests: sql<number>`count(*)::int`,
        credits: sql<number>`coalesce(sum(${apiRequestLog.creditsCharged}), 0)::int`,
      })
      .from(apiRequestLog)
      .where(
        and(
          eq(apiRequestLog.workspaceId, workspaceId),
          gte(apiRequestLog.createdAt, chartStart),
        ),
      )
      .groupBy(day, apiRequestLog.endpoint)
      .orderBy(day, apiRequestLog.endpoint),
    requestRows(db, workspaceId, chartStart, RECENT_REQUESTS_LIMIT),
    pricing.priceList(workspaceId),
  ]);

  return {
    credits,
    spent: { today: spent?.today ?? 0, this_month: spent?.month ?? 0 },
    daily,
    recent,
    prices: Object.fromEntries(
      API_PRICE_OPERATIONS.map((op) => [op, prices[op].credits]),
    ) as Record<ApiPriceOperation, number>,
  };
}

const CSV_HEADER = [
  "time",
  "key_name",
  "key",
  "method",
  "endpoint",
  "status",
  "error_code",
  "credits",
  "request_id",
];

/** Quote a CSV cell, and neutralise spreadsheet formulas (a key name like "=HYPERLINK(...)"). */
function csvCell(value: string | number | null): string {
  let s = value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The last USAGE_CHART_DAYS days of requests as CSV, newest first, at most CSV_EXPORT_LIMIT rows. */
export async function developerUsageCsv(
  db: Db,
  workspaceId: string,
  now = new Date(),
): Promise<string> {
  const since = new Date(
    startOfUtcDay(now).getTime() - (USAGE_CHART_DAYS - 1) * 86_400_000,
  );
  const rows = await requestRows(db, workspaceId, since, CSV_EXPORT_LIMIT);
  const lines = rows.map((r) =>
    [
      r.created_at,
      r.key?.name ?? null,
      r.key?.masked_key ?? null,
      r.method,
      r.endpoint,
      r.status,
      r.error_code,
      r.credits,
      r.request_id,
    ]
      .map(csvCell)
      .join(","),
  );
  return [CSV_HEADER.join(","), ...lines].join("\n") + "\n";
}
