import { and, eq, inArray } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { API_PRICE_OPERATIONS, PRICE_OPERATIONS, apiPriceValueSchema, type ApiPriceOperation, type PriceOperation } from "@skout/shared";
import { HttpError } from "../utils/http.js";
import { getConfig, saveConfig, type AdminConfigContext } from "./cops-admin-config.service.js";
import { internalWorkspaceId, isInternalWorkspace } from "./ops-access.service.js";
import { SCORE_CREDIT_COST } from "./enrichment/service.js";

const { entitlements, auditLogs } = schema;

/**
 * Public API prices (PAPI-030, public API PRD CRED-11, D4, §8). Each operation's price is read in
 * this order:
 *   1. the workspace override, entitlement `api.price.<operation>`
 *   2. the global default in CustomerOps admin config (kind `api_price`, key `default`), saved in the
 *      internal Skout workspace (COPS-15: INTERNAL_WORKSPACE_ID, else the Ops access holders' workspace)
 *   3. the code default below
 * Prices are cached for at most 60 seconds, so a change reaches new requests within a minute with no
 * deploy; changes made through this service also drop the cache at once on this instance.
 *
 * Workbooks (WB2-031) use the same resolver for their own operations and for the lower price of a
 * value found with the customer's own provider key (PRD BILL-3), read in this order:
 *   1. the workspace override, entitlement `api.own_key_price.<operation>`
 *   2. `own_key_prices` of the same global config
 *   3. 75% of the operation's price for that workspace, rounded up
 */
export type PriceSource = "workspace" | "global" | "default";
export interface ResolvedPrice<O extends PriceOperation = ApiPriceOperation> {
  operation: O;
  credits: number;
  source: PriceSource;
}

export const PRICE_CACHE_TTL_MS = 60_000;
export const API_PRICE_ENTITLEMENT_PREFIX = "api.price.";
export const OWN_KEY_PRICE_ENTITLEMENT_PREFIX = "api.own_key_price.";
export const API_PRICE_CONFIG_KIND = "api_price" as const;
export const API_PRICE_CONFIG_KEY = "default";

export interface PricingConfig {
  /** INTERNAL_WORKSPACE_ID (COPS-15); when unset the Ops access holders' workspace is used. */
  INTERNAL_WORKSPACE_ID: string | undefined;
  /** SEARCH_CREDIT_COST, today's in-app search price (PRD §8.1: search.index_page starts at it). */
  searchCreditCost: number;
}

/** The default own-key price: 75% of the normal price, rounded up (PRD BILL-3). */
export const defaultOwnKeyPrice = (price: number) => Math.ceil((price * 3) / 4);

/** Starting defaults of the operations only workbooks bill (Workbooks PRD §7.3.2). */
export const WORKBOOK_ONLY_DEFAULT_PRICES = { "people.linkedin_profile": 1, "companies.domain_from_name": 1 } as const;

/** PRD §8 starting defaults. Scoring follows the app's own scoring price. */
export function codeDefaultPrices(cfg: Pick<PricingConfig, "searchCreditCost">): Record<ApiPriceOperation, number> {
  return {
    "search.index_page": cfg.searchCreditCost,
    "search.vendor_result": 1,
    "people.lookup": 1,
    "companies.lookup": 1,
    "companies.jobs": 1,
    "contacts.email_find": 1,
    "contacts.phone_find": 10,
    "emails.verify": 0,
    "scores.score": SCORE_CREDIT_COST,
  };
}

/** An operation the public API bills; workbook-only operations are not. */
export function isApiPriceOperation(op: string): op is ApiPriceOperation {
  return (API_PRICE_OPERATIONS as readonly string[]).includes(op);
}

/** Any operation the price config holds, the workbook-only ones included. */
export function isPriceOperation(op: string): op is PriceOperation {
  return (PRICE_OPERATIONS as readonly string[]).includes(op);
}

/** Reads a stored price; anything that isn't a whole, non-negative number counts as unset. */
function asPrice(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "object" && value !== null ? (value as { credits?: unknown }).credits : undefined;
  return apiPriceValueSchema.safeParse(n).success ? (n as number) : null;
}

type Prices = Partial<Record<PriceOperation, number>>;
/** Normal and own-key prices as one level (workspace or global) sets them. */
interface Level {
  prices: Prices;
  ownKey: Prices;
}

export class ApiPricingService {
  private globalCache: ({ at: number } & Level) | null = null;
  private readonly workspaceCache = new Map<string, { at: number } & Level>();

  constructor(
    private readonly db: Db,
    private readonly cfg: PricingConfig,
    private readonly clock: () => number = Date.now
  ) {}

  /** The price of one operation for a workspace, and where it came from. */
  async priceFor<O extends PriceOperation>(workspaceId: string, operation: O): Promise<ResolvedPrice<O>> {
    const [ws, global] = await Promise.all([this.workspacePrices(workspaceId), this.globalPrices()]);
    return this.resolve(ws, global, operation);
  }

  /** The own-key price of one operation for a workspace (PRD BILL-3). */
  async ownKeyPriceFor<O extends PriceOperation>(workspaceId: string, operation: O): Promise<ResolvedPrice<O>> {
    const [ws, global] = await Promise.all([this.workspacePrices(workspaceId), this.globalPrices()]);
    if (ws.ownKey[operation] !== undefined) return { operation, credits: ws.ownKey[operation]!, source: "workspace" };
    if (global.ownKey[operation] !== undefined) return { operation, credits: global.ownKey[operation]!, source: "global" };
    const normal = this.resolve(ws, global, operation);
    return { operation, credits: defaultOwnKeyPrice(normal.credits), source: normal.source };
  }

  private resolve<O extends PriceOperation>(ws: Level, global: Level, operation: O): ResolvedPrice<O> {
    if (ws.prices[operation] !== undefined) return { operation, credits: ws.prices[operation]!, source: "workspace" };
    if (global.prices[operation] !== undefined) return { operation, credits: global.prices[operation]!, source: "global" };
    const defaults: Record<PriceOperation, number> = { ...codeDefaultPrices(this.cfg), ...WORKBOOK_ONLY_DEFAULT_PRICES };
    return { operation, credits: defaults[operation], source: "default" };
  }

  /** Every operation's current price for a workspace (CRED-13: GET /usage and the docs show this). */
  async priceList(workspaceId: string): Promise<Record<ApiPriceOperation, ResolvedPrice>> {
    const [ws, global] = await Promise.all([this.workspacePrices(workspaceId), this.globalPrices()]);
    const out = {} as Record<ApiPriceOperation, ResolvedPrice>;
    for (const op of API_PRICE_OPERATIONS) out[op] = this.resolve(ws, global, op);
    return out;
  }

  /** The prices applied to a request, as stored on its api_request_log row (CRED-12). */
  async priceSnapshot(workspaceId: string, operations: ApiPriceOperation[]): Promise<Record<string, number>> {
    const list = await this.priceList(workspaceId);
    return Object.fromEntries(operations.map((op) => [op, list[op].credits]));
  }

  /** Drops cached prices on this instance (other instances pick changes up within the TTL). */
  invalidate(workspaceId?: string): void {
    if (workspaceId) this.workspaceCache.delete(workspaceId);
    else this.workspaceCache.clear();
    this.globalCache = null;
  }

  private fresh(at: number) {
    return this.clock() - at < PRICE_CACHE_TTL_MS;
  }

  private async workspacePrices(workspaceId: string): Promise<Level> {
    const hit = this.workspaceCache.get(workspaceId);
    if (hit && this.fresh(hit.at)) return hit;
    const keys = [
      ...PRICE_OPERATIONS.flatMap((op) => [API_PRICE_ENTITLEMENT_PREFIX + op, OWN_KEY_PRICE_ENTITLEMENT_PREFIX + op]),
      "enrichment.score_credit_cost",
    ];
    const rows = await this.db
      .select({ key: entitlements.key, value: entitlements.value })
      .from(entitlements)
      .where(and(eq(entitlements.workspaceId, workspaceId), inArray(entitlements.key, keys)));
    const level: Level = { prices: {}, ownKey: {} };
    for (const r of rows) {
      for (const [prefix, into] of [[API_PRICE_ENTITLEMENT_PREFIX, level.prices], [OWN_KEY_PRICE_ENTITLEMENT_PREFIX, level.ownKey]] as const) {
        if (!r.key.startsWith(prefix)) continue;
        const op = r.key.slice(prefix.length);
        const v = asPrice(r.value);
        if (isPriceOperation(op) && v !== null) into[op] = v;
      }
    }
    // PRD §8: scoring costs what the app charges this workspace for scoring, unless overridden for the API.
    if (level.prices["scores.score"] === undefined) {
      const appScore = asPrice(rows.find((r) => r.key === "enrichment.score_credit_cost")?.value);
      if (appScore !== null) level.prices["scores.score"] = appScore;
    }
    const entry = { at: this.clock(), ...level };
    this.workspaceCache.set(workspaceId, entry);
    return entry;
  }

  private async globalPrices(): Promise<Level> {
    if (this.globalCache && this.fresh(this.globalCache.at)) return this.globalCache;
    const stored = await this.storedGlobal();
    const level: Level = { prices: {}, ownKey: {} };
    for (const [from, into] of [[stored?.prices, level.prices], [stored?.own_key_prices, level.ownKey]] as const) {
      for (const [op, value] of Object.entries(from ?? {})) {
        const v = asPrice(value);
        if (isPriceOperation(op) && v !== null) into[op] = v;
      }
    }
    this.globalCache = { at: this.clock(), ...level };
    return this.globalCache;
  }

  private async storedGlobal() {
    const internal = await internalWorkspaceId(this.db, this.cfg);
    if (!internal) return undefined;
    const saved = await getConfig(this.db, internal, API_PRICE_CONFIG_KIND, API_PRICE_CONFIG_KEY);
    return saved?.value as { prices?: Record<string, unknown>; own_key_prices?: Record<string, unknown> } | undefined;
  }

  // --- Changing prices (OPS-2; the CustomerOps screens come in PAPI-091) -----------------------

  /**
   * Sets or clears (null) one workspace's override for an operation, with an audit row that has who,
   * when, the old value and the new value.
   */
  async setWorkspacePrice(
    actor: { workspaceId: string; staffId: string; requestId?: string },
    customerWorkspaceId: string,
    operation: string,
    credits: number | null,
    reason: string,
    /** "own_key": the price of a value found with the customer's own provider key. */
    kind: "standard" | "own_key" = "standard"
  ): Promise<ResolvedPrice<PriceOperation>> {
    if (!isPriceOperation(operation)) throw new HttpError(`Unknown operation: ${operation}`, 422);
    if (credits !== null && !apiPriceValueSchema.safeParse(credits).success) {
      throw new HttpError("A price is a whole number of credits from 0 to 100000", 422);
    }
    const why = reason?.trim();
    if (!why) throw new HttpError("Give a reason for the price change", 422);
    const key = (kind === "own_key" ? OWN_KEY_PRICE_ENTITLEMENT_PREFIX : API_PRICE_ENTITLEMENT_PREFIX) + operation;
    await this.db.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      const [before] = await tx
        .select({ value: entitlements.value })
        .from(entitlements)
        .where(and(eq(entitlements.workspaceId, customerWorkspaceId), eq(entitlements.key, key)))
        .for("update")
        .limit(1);
      if (credits === null) {
        await tx.delete(entitlements).where(and(eq(entitlements.workspaceId, customerWorkspaceId), eq(entitlements.key, key)));
      } else {
        await tx
          .insert(entitlements)
          .values({ workspaceId: customerWorkspaceId, key, value: credits, source: "customerops", updatedAt: new Date() })
          .onConflictDoUpdate({ target: [entitlements.workspaceId, entitlements.key], set: { value: credits, source: "customerops", updatedAt: new Date() } });
      }
      await tx.insert(auditLogs).values({
        workspaceId: customerWorkspaceId,
        actorType: "staff",
        actorRef: actor.staffId,
        action: kind === "own_key" ? "api_price.workspace_own_key_override_set" : "api_price.workspace_override_set",
        entityType: "api_price",
        entityId: customerWorkspaceId,
        beforeState: { operation, credits: asPrice(before?.value) },
        afterState: { operation, credits },
        reason: why,
        correlationId: actor.requestId ?? null,
      });
    });
    this.invalidate(customerWorkspaceId);
    return kind === "own_key" ? this.ownKeyPriceFor(customerWorkspaceId, operation) : this.priceFor(customerWorkspaceId, operation);
  }

  /**
   * Saves the global default prices as a new admin-config version (audited by the config store with
   * the old and new values). Operations left out keep the code default.
   */
  async setGlobalPrices(ctx: AdminConfigContext, prices: Record<string, number>, reason: string, ownKeyPrices?: Record<string, number>): Promise<void> {
    if (!(await isInternalWorkspace(this.db, this.cfg, ctx.workspaceId))) {
      throw new HttpError("Global API prices can only be changed from the internal Skout (CustomerOps) workspace", 403);
    }
    // Own-key prices left out of this change stay as they are.
    const ownKey = ownKeyPrices ?? (await this.storedGlobal())?.own_key_prices;
    await saveConfig(this.db, ctx, API_PRICE_CONFIG_KIND, API_PRICE_CONFIG_KEY, { value: { prices, ...(ownKey ? { own_key_prices: ownKey } : {}) }, reason });
    this.invalidate();
  }
}
