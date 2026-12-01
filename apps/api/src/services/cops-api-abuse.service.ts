import { sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { maskKey } from "./public-api-keys.service.js";

/**
 * PAPI-094 (OPS-5, PRD §9.4, §13): the CustomerOps abuse dashboard. Everything is computed from
 * api_request_log (one row per public API request, rejected ones included) and provider_cost_events;
 * nothing is stored.
 */

export const SPIKE_MULTIPLIER = 5;
export const SPIKE_BASELINE_DAYS = 7;
/** A key used from this many countries in the last 7 days is listed. */
export const MULTI_COUNTRY_THRESHOLD = 3;
export const SEARCH_MARGIN_DAYS = 30;
/** Error codes that mean someone presented a bad, dead or blocked key. */
export const AUTH_FAILURE_CODES = [
  "authentication_failed",
  "key_revoked",
  "key_expired",
  "key_suspended",
  "ip_not_allowed",
] as const;

export interface AbuseConfig {
  /** USD millionths one credit earns (PUBLIC_API_CREDIT_VALUE_USD_MICROS). */
  creditValueMicros: number;
  /** PUBLIC_API_SPIKE_MIN_REQUESTS. */
  spikeMinRequests: number;
}

export interface KeyRef {
  key_id: string;
  key_name: string;
  masked_key: string;
  key_type: string;
  workspace_id: string;
  workspace_name: string;
}

export interface ApiSpike extends KeyRef {
  last_24h: number;
  daily_average_7d: number;
  /** last_24h / daily average; null when the key had no traffic in the 7 days before. */
  ratio: number | null;
}

export interface AbuseOverview {
  window_hours: number;
  generated_at: string;
  totals: {
    requests: number;
    errors: number;
    error_rate: number;
    auth_failures: number;
    credits: number;
  };
  top_keys: (KeyRef & {
    requests: number;
    credits: number;
    errors: number;
    error_rate: number;
    countries: number;
    ips: number;
  })[];
  endpoints: {
    endpoint: string;
    requests: number;
    client_errors: number;
    server_errors: number;
    error_rate: number;
  }[];
  auth_failures: {
    total: number;
    by_code: { code: string; count: number }[];
    top_ips: {
      ip: string;
      country: string | null;
      count: number;
      last_at: string;
    }[];
  };
  spikes: ApiSpike[];
  multi_country: (KeyRef & {
    countries: { country: string; requests: number }[];
  })[];
  search_margin: {
    days: number;
    credit_value_usd: number;
    kinds: {
      kind: "index_only" | "vendor_topped";
      pages: number;
      credits: number;
      revenue_usd: number;
      provider_cost_usd: number;
      margin_usd: number;
      margin_pct: number | null;
      /** Vendor calls with no configured unit cost (PROVIDER_UNIT_COSTS_JSON); the cost is understated. */
      uncosted_calls: number;
    }[];
  };
}

type Row = Record<string, unknown>;
const rows = async (db: Db, q: ReturnType<typeof sql>) =>
  (await db.execute(q)) as unknown as Row[];
const num = (v: unknown) => Number(v ?? 0);
const rate = (part: number, whole: number) =>
  whole ? Math.round((part / whole) * 10000) / 10000 : 0;
const usd = (micros: number) => Math.round(micros / 10_000) / 100;

function keyRef(r: Row): KeyRef {
  return {
    key_id: String(r.key_id),
    key_name: String(r.key_name ?? ""),
    masked_key: maskKey(String(r.key_type), String(r.key_prefix)),
    key_type: String(r.key_type),
    workspace_id: String(r.workspace_id),
    workspace_name: String(r.workspace_name ?? ""),
  };
}

/**
 * PRD §9.4: keys whose last 24 hours exceed SPIKE_MULTIPLIER × their daily average over the 7 days
 * before, with at least `minRequests` requests (so a quiet key going from 1 to 6 calls isn't a spike).
 * A key with no traffic in the baseline counts once it reaches `minRequests` (ratio null).
 */
export async function detectApiSpikes(
  db: Db,
  minRequests: number,
  now = new Date(),
): Promise<ApiSpike[]> {
  const dayAgo = new Date(now.getTime() - 86_400_000);
  const baselineStart = new Date(
    dayAgo.getTime() - SPIKE_BASELINE_DAYS * 86_400_000,
  );
  const result = await rows(
    db,
    sql`
      with recent as (
        select api_key_id, count(*)::int as n from api_request_log
        where api_key_id is not null and created_at >= ${dayAgo.toISOString()}::timestamptz and created_at < ${now.toISOString()}::timestamptz
        group by api_key_id
      ), base as (
        select api_key_id, count(*)::int as n from api_request_log
        where api_key_id is not null and created_at >= ${baselineStart.toISOString()}::timestamptz and created_at < ${dayAgo.toISOString()}::timestamptz
        group by api_key_id
      )
      select r.api_key_id as key_id, r.n as recent, coalesce(b.n, 0) as base,
             k.name as key_name, k.type as key_type, k.prefix as key_prefix, k.workspace_id, w.name as workspace_name
      from recent r
      left join base b on b.api_key_id = r.api_key_id
      join api_keys k on k.id = r.api_key_id
      join workspaces w on w.id = k.workspace_id
      where r.n >= ${minRequests} and r.n > ${SPIKE_MULTIPLIER} * coalesce(b.n, 0)::numeric / ${SPIKE_BASELINE_DAYS}
      order by r.n desc
      limit 50`,
  );
  return result.map((r) => {
    const avg = num(r.base) / SPIKE_BASELINE_DAYS;
    return {
      ...keyRef(r),
      last_24h: num(r.recent),
      daily_average_7d: Math.round(avg * 10) / 10,
      ratio: avg > 0 ? Math.round((num(r.recent) / avg) * 10) / 10 : null,
    };
  });
}

export async function abuseOverview(
  db: Db,
  cfg: AbuseConfig,
  windowHours: number,
  now = new Date(),
): Promise<AbuseOverview> {
  const since = new Date(now.getTime() - windowHours * 3_600_000).toISOString();
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const marginSince = new Date(
    now.getTime() - SEARCH_MARGIN_DAYS * 86_400_000,
  ).toISOString();
  const authCodes = sql.join(
    AUTH_FAILURE_CODES.map((c) => sql`${c}`),
    sql`, `,
  );

  const [
    totals,
    topKeys,
    endpoints,
    authByCode,
    authIps,
    spikes,
    countries,
    margin,
  ] = await Promise.all([
    rows(
      db,
      sql`select count(*)::int as requests, count(*) filter (where status_code >= 400)::int as errors,
                 count(*) filter (where error_code in (${authCodes}))::int as auth_failures,
                 coalesce(sum(credits_charged), 0)::int as credits
          from api_request_log where created_at >= ${since}::timestamptz`,
    ),
    rows(
      db,
      sql`select l.api_key_id as key_id, count(*)::int as requests, coalesce(sum(l.credits_charged), 0)::int as credits,
                 count(*) filter (where l.status_code >= 400)::int as errors,
                 count(distinct l.country)::int as countries, count(distinct l.ip)::int as ips,
                 k.name as key_name, k.type as key_type, k.prefix as key_prefix, k.workspace_id, w.name as workspace_name
          from api_request_log l
          join api_keys k on k.id = l.api_key_id
          join workspaces w on w.id = k.workspace_id
          where l.created_at >= ${since}::timestamptz
          group by l.api_key_id, k.name, k.type, k.prefix, k.workspace_id, w.name
          order by requests desc
          limit 20`,
    ),
    rows(
      db,
      sql`select endpoint, count(*)::int as requests,
                 count(*) filter (where status_code between 400 and 499)::int as client_errors,
                 count(*) filter (where status_code >= 500)::int as server_errors
          from api_request_log where created_at >= ${since}::timestamptz
          group by endpoint order by requests desc limit 30`,
    ),
    rows(
      db,
      sql`select error_code as code, count(*)::int as count from api_request_log
          where created_at >= ${since}::timestamptz and error_code in (${authCodes})
          group by error_code order by count desc`,
    ),
    rows(
      db,
      sql`select ip, max(country) as country, count(*)::int as count, max(created_at) as last_at from api_request_log
          where created_at >= ${since}::timestamptz and error_code in (${authCodes}) and ip is not null
          group by ip order by count desc limit 10`,
    ),
    detectApiSpikes(db, cfg.spikeMinRequests, now),
    rows(
      db,
      sql`with c as (
            select api_key_id, country, count(*)::int as requests from api_request_log
            where api_key_id is not null and country is not null and created_at >= ${weekAgo}::timestamptz
            group by api_key_id, country
          ), many as (
            select api_key_id from c group by api_key_id having count(*) >= ${MULTI_COUNTRY_THRESHOLD}
          )
          select c.api_key_id as key_id, c.country, c.requests,
                 k.name as key_name, k.type as key_type, k.prefix as key_prefix, k.workspace_id, w.name as workspace_name
          from c join many m on m.api_key_id = c.api_key_id
          join api_keys k on k.id = c.api_key_id
          join workspaces w on w.id = k.workspace_id
          order by c.api_key_id, c.requests desc`,
    ),
    // A search page is vendor-topped when vendors were called for it (they cost Skout money even if
    // they returned nothing) or it was charged more than the index-page price.
    rows(
      db,
      sql`with pages as (
            select request_id, credits_charged, coalesce((price_applied->>'search.index_page')::int, 0) as index_price
            from api_request_log
            where endpoint = '/people/search' and status_code < 400 and created_at >= ${marginSince}::timestamptz
          ), costs as (
            select 'req_' || replace(request_id, '-', '') as request_id,
                   coalesce(sum(cost_micros), 0)::bigint as cost, count(*) filter (where cost_micros is null)::int as uncosted
            from provider_cost_events
            where source = 'search' and request_id is not null and created_at >= ${marginSince}::timestamptz - interval '1 day'
            group by 1
          )
          select case when c.request_id is not null or p.credits_charged > p.index_price then 'vendor_topped' else 'index_only' end as kind,
                 count(*)::int as pages, coalesce(sum(p.credits_charged), 0)::int as credits,
                 coalesce(sum(c.cost), 0)::bigint as cost, coalesce(sum(c.uncosted), 0)::int as uncosted
          from pages p left join costs c on c.request_id = p.request_id
          group by 1`,
    ),
  ]);

  const t = totals[0] ?? {};
  const byKey = new Map<string, AbuseOverview["multi_country"][number]>();
  for (const r of countries) {
    const id = String(r.key_id);
    if (!byKey.has(id)) byKey.set(id, { ...keyRef(r), countries: [] });
    byKey
      .get(id)!
      .countries.push({
        country: String(r.country),
        requests: num(r.requests),
      });
  }

  const kinds = (["index_only", "vendor_topped"] as const).map((kind) => {
    const m = margin.find((r) => r.kind === kind) ?? {};
    const credits = num(m.credits);
    const revenueMicros = credits * cfg.creditValueMicros;
    const costMicros = num(m.cost);
    return {
      kind,
      pages: num(m.pages),
      credits,
      revenue_usd: usd(revenueMicros),
      provider_cost_usd: usd(costMicros),
      margin_usd: usd(revenueMicros - costMicros),
      margin_pct:
        revenueMicros > 0
          ? Math.round(((revenueMicros - costMicros) / revenueMicros) * 1000) /
            10
          : null,
      uncosted_calls: num(m.uncosted),
    };
  });

  return {
    window_hours: windowHours,
    generated_at: now.toISOString(),
    totals: {
      requests: num(t.requests),
      errors: num(t.errors),
      error_rate: rate(num(t.errors), num(t.requests)),
      auth_failures: num(t.auth_failures),
      credits: num(t.credits),
    },
    top_keys: topKeys.map((r) => ({
      ...keyRef(r),
      requests: num(r.requests),
      credits: num(r.credits),
      errors: num(r.errors),
      error_rate: rate(num(r.errors), num(r.requests)),
      countries: num(r.countries),
      ips: num(r.ips),
    })),
    endpoints: endpoints.map((r) => ({
      endpoint: String(r.endpoint),
      requests: num(r.requests),
      client_errors: num(r.client_errors),
      server_errors: num(r.server_errors),
      error_rate: rate(
        num(r.client_errors) + num(r.server_errors),
        num(r.requests),
      ),
    })),
    auth_failures: {
      total: num(t.auth_failures),
      by_code: authByCode.map((r) => ({
        code: String(r.code),
        count: num(r.count),
      })),
      top_ips: authIps.map((r) => ({
        ip: String(r.ip),
        country: r.country ? String(r.country) : null,
        count: num(r.count),
        last_at: new Date(String(r.last_at)).toISOString(),
      })),
    },
    spikes,
    multi_country: [...byKey.values()],
    search_margin: {
      days: SEARCH_MARGIN_DAYS,
      credit_value_usd: cfg.creditValueMicros / 1_000_000,
      kinds,
    },
  };
}
