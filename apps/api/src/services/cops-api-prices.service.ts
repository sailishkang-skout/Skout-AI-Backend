import { and, desc, eq, inArray } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import {
  API_PRICE_OPERATIONS,
  WORKBOOK_ONLY_PRICE_OPERATIONS,
  type ApiPriceOperation,
  type PriceOperation,
} from "@skout/shared";
import { HttpError } from "../utils/http.js";
import {
  listConfigVersions,
  type AdminConfigContext,
} from "./cops-admin-config.service.js";
import { internalWorkspaceId } from "./ops-access.service.js";
import {
  API_PRICE_CONFIG_KEY,
  API_PRICE_CONFIG_KIND,
  API_PRICE_ENTITLEMENT_PREFIX,
  codeDefaultPrices,
  type ApiPricingService,
  type PriceSource,
  type PricingConfig,
} from "./api-pricing.service.js";

const { users, auditLogs, entitlements, workspaces } = schema;

/** One price change: who, when, old value, new value (OPS-2, D4). */
export interface PriceChange {
  at: string;
  by: string | null;
  by_email: string | null;
  operation: ApiPriceOperation;
  old_credits: number | null;
  new_credits: number | null;
  reason: string | null;
}

export interface GlobalPricesView {
  prices: {
    operation: ApiPriceOperation;
    code_default: number;
    global: number | null;
    effective: number;
  }[];
  history: PriceChange[];
}

export interface WorkspacePricesView {
  workspace_id: string;
  workspace_name: string;
  prices: {
    operation: ApiPriceOperation;
    effective: number;
    source: PriceSource;
    override: number | null;
    global_effective: number;
  }[];
  history: PriceChange[];
}

type Prices = Partial<Record<ApiPriceOperation, number>>;

async function emailsFor(
  db: Db,
  ids: (string | null)[],
): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (!unique.length) return new Map();
  const rows = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(inArray(users.id, unique));
  return new Map(rows.map((r) => [r.id, r.email]));
}

function savedPrices(value: unknown): Prices {
  const prices =
    (value as { prices?: Record<string, unknown> } | null | undefined)
      ?.prices ?? {};
  const out: Prices = {};
  for (const op of API_PRICE_OPERATIONS)
    if (typeof prices[op] === "number") out[op] = prices[op] as number;
  return out;
}

/** Workbook prices live in the same config. This screen doesn't edit them, so a save must keep them. */
function savedWorkbookPrices(
  value: unknown,
): Partial<Record<PriceOperation, number>> {
  const prices =
    (value as { prices?: Record<string, unknown> } | null | undefined)
      ?.prices ?? {};
  const out: Partial<Record<PriceOperation, number>> = {};
  for (const op of WORKBOOK_ONLY_PRICE_OPERATIONS)
    if (typeof prices[op] === "number") out[op] = prices[op] as number;
  return out;
}

async function globalVersions(
  db: Db,
  cfg: Pick<PricingConfig, "INTERNAL_WORKSPACE_ID">,
) {
  const internal = await internalWorkspaceId(db, cfg);
  return internal
    ? listConfigVersions(
        db,
        internal,
        API_PRICE_CONFIG_KIND,
        API_PRICE_CONFIG_KEY,
      )
    : [];
}

/** PAPI-091: the global default price per operation, and every change to it, newest first. */
export async function globalPricesView(
  db: Db,
  cfg: PricingConfig,
): Promise<GlobalPricesView> {
  const defaults = codeDefaultPrices(cfg);
  const versions = await globalVersions(db, cfg); // newest first
  const current = savedPrices(versions[0]?.value);
  const effectiveOf = (p: Prices, op: ApiPriceOperation) =>
    p[op] ?? defaults[op];

  const raw: Omit<PriceChange, "by_email">[] = [];
  versions.forEach((v, i) => {
    const now = savedPrices(v.value);
    const before = savedPrices(versions[i + 1]?.value);
    for (const op of API_PRICE_OPERATIONS) {
      if (effectiveOf(now, op) === effectiveOf(before, op)) continue;
      raw.push({
        at: v.created_at!,
        by: v.created_by,
        operation: op,
        old_credits: effectiveOf(before, op),
        new_credits: effectiveOf(now, op),
        reason: v.reason,
      });
    }
  });
  const emails = await emailsFor(
    db,
    raw.map((r) => r.by),
  );
  return {
    prices: API_PRICE_OPERATIONS.map((op) => ({
      operation: op,
      code_default: defaults[op],
      global: current[op] ?? null,
      effective: effectiveOf(current, op),
    })),
    history: raw.map((r) => ({
      ...r,
      by_email: r.by ? (emails.get(r.by) ?? null) : null,
    })),
  };
}

/**
 * PAPI-091: change global default prices. `null` removes the saved price, so the code default
 * applies again. Saved as a new admin-config version (the old version stays as history).
 */
export async function updateGlobalPrices(
  db: Db,
  pricing: Pick<ApiPricingService, "setGlobalPrices">,
  cfg: PricingConfig,
  ctx: AdminConfigContext,
  changes: Partial<Record<ApiPriceOperation, number | null>>,
  reason: string,
): Promise<GlobalPricesView> {
  const why = reason.trim();
  if (!why)
    throw new HttpError("reason_required", 422, {
      message: "Give a reason for the price change.",
    });
  const [latest] = await globalVersions(db, cfg);
  const next = savedPrices(latest?.value);
  for (const [op, credits] of Object.entries(changes) as [
    ApiPriceOperation,
    number | null,
  ][]) {
    if (credits === null) delete next[op];
    else next[op] = credits;
  }
  await pricing.setGlobalPrices(
    ctx,
    { ...savedWorkbookPrices(latest?.value), ...next } as Record<
      string,
      number
    >,
    why,
  );
  return globalPricesView(db, cfg);
}

/** PAPI-091: a workspace's effective prices, its overrides, and the history of its overrides. */
export async function workspacePricesView(
  db: Db,
  pricing: Pick<ApiPricingService, "priceList">,
  cfg: PricingConfig,
  workspaceId: string,
): Promise<WorkspacePricesView> {
  const [ws] = await db
    .select({ id: workspaces.id, name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (!ws)
    throw new HttpError("not_found", 404, { message: "Workspace not found." });
  const keys = API_PRICE_OPERATIONS.map(
    (op) => API_PRICE_ENTITLEMENT_PREFIX + op,
  );
  const [list, overrides, global, audit] = await Promise.all([
    pricing.priceList(workspaceId),
    db
      .select({ key: entitlements.key, value: entitlements.value })
      .from(entitlements)
      .where(
        and(
          eq(entitlements.workspaceId, workspaceId),
          inArray(entitlements.key, keys),
        ),
      ),
    globalPricesView(db, cfg),
    db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.workspaceId, workspaceId),
          eq(auditLogs.action, "api_price.workspace_override_set"),
        ),
      )
      .orderBy(desc(auditLogs.createdAt))
      .limit(200),
  ]);
  const override = new Map(
    overrides.map((o) => [
      o.key.slice(API_PRICE_ENTITLEMENT_PREFIX.length),
      typeof o.value === "number" ? o.value : null,
    ]),
  );
  const globalOf = new Map(
    global.prices.map((p) => [p.operation, p.effective]),
  );
  const emails = await emailsFor(
    db,
    audit.map((a) => a.actorRef),
  );
  return {
    workspace_id: ws.id,
    workspace_name: ws.name,
    prices: API_PRICE_OPERATIONS.map((op) => ({
      operation: op,
      effective: list[op].credits,
      source: list[op].source,
      override: override.get(op) ?? null,
      global_effective: globalOf.get(op)!,
    })),
    history: audit.map((a) => {
      const before = (a.beforeState ?? {}) as {
        operation?: ApiPriceOperation;
        credits?: number | null;
      };
      const after = (a.afterState ?? {}) as {
        operation?: ApiPriceOperation;
        credits?: number | null;
      };
      return {
        at: a.createdAt.toISOString(),
        by: a.actorRef,
        by_email: a.actorRef ? (emails.get(a.actorRef) ?? null) : null,
        operation: (after.operation ?? before.operation)!,
        old_credits: before.credits ?? null,
        new_credits: after.credits ?? null,
        reason: a.reason,
      };
    }),
  };
}
