import type { Db } from "@skout/db";
import {
  EnrichmentEngine,
  createRegistryFromConfig,
  hasLiveProviders,
  type EmailVerifier,
  type PalConfig,
} from "@skout/pal";
import { createLogger } from "@skout/observability";
import type { Env } from "../../config/env.js";
import { HttpError } from "../../utils/http.js";
import { getWorkspaceIcp, getWorkspaceIcpVersion } from "../icp.service.js";
import { getRedis, isRedisAvailable } from "../../lib/redis.js";
import { writeScoreToOpenSearch } from "../score-opensearch.js";
import { flagIfQualified } from "@skout/crm-bridge";
import { ensureDemoWorkspace } from "../demo-workspace.js";
import { createIntegrationService, workspaceEngineCacheKey } from "../integration.service.js";
import { hasWorkspacePalKeys } from "../integration-providers.js";
import { DbStore } from "./db-store.js";
import { MemoryStore } from "./memory-store.js";
import { EnrichmentService } from "./service.js";
import type { EnrichmentStore } from "./types.js";
import type { ProspectSnapshot as ActivateSnapshot } from "./service.js";
import { applyEnrichmentAutoFill } from "../enrichment-autofill.service.js";
import { withEmailIntel } from "./email-intel-providers.js";
import type { AttemptLog } from "@skout/pal";
import { createProviderCostRecorder, parseProviderUnitCosts, providerCallsFromAttempts } from "../provider-cost.service.js";

export * from "./types.js";
export { EnrichmentService, SCORE_CREDIT_COST } from "./service.js";
export type { ProspectSnapshot, EnrichOptions } from "./service.js";

// Single in-memory store shared across requests when no DB is configured.
const memoryStore = new MemoryStore();

export function palConfigFromEnv(config: Env): PalConfig {
  return {
    hunterApiKey: config.HUNTER_API_KEY,
    millionVerifierApiKey: config.MILLIONVERIFIER_API_KEY,
    zeroBounceApiKey: config.ZEROBOUNCE_API_KEY,
    neverBounceApiKey: config.NEVERBOUNCE_API_KEY,
    pdlApiKey: config.PDL_API_KEY,
    revenueBaseApiKey: config.REVENUEBASE_API_KEY,
    exploriumApiKey: config.EXPLORIUM_API_KEY,
    coresignalApiKey: config.CORESIGNAL_API_KEY,
    datagmaApiKey: config.DATAGMA_API_KEY,
    kasprApiKey: config.KASPR_API_KEY,
    lushaApiKey: config.LUSHA_API_KEY,
    contactOutApiKey: config.CONTACTOUT_API_KEY,
    cognismApiKey: config.COGNISM_API_KEY,
    wizaApiKey: config.WIZA_API_KEY,
    hunterBaseUrl: config.HUNTER_BASE_URL,
    millionVerifierBaseUrl: config.MILLIONVERIFIER_BASE_URL,
    zeroBounceBaseUrl: config.ZEROBOUNCE_BASE_URL,
    neverBounceBaseUrl: config.NEVERBOUNCE_BASE_URL,
    pdlBaseUrl: config.PDL_BASE_URL,
    revenueBaseBaseUrl: config.REVENUEBASE_BASE_URL,
    exploriumBaseUrl: config.EXPLORIUM_BASE_URL,
    coresignalBaseUrl: config.CORESIGNAL_BASE_URL,
    datagmaBaseUrl: config.DATAGMA_BASE_URL,
    kasprBaseUrl: config.KASPR_BASE_URL,
    lushaBaseUrl: config.LUSHA_BASE_URL,
    contactOutBaseUrl: config.CONTACTOUT_BASE_URL,
    cognismBaseUrl: config.COGNISM_BASE_URL,
    wizaBaseUrl: config.WIZA_BASE_URL,
    requestTimeoutMs: config.ENRICHMENT_REQUEST_TIMEOUT_MS,
    unitCosts: successCosts(config.PROVIDER_UNIT_COSTS_JSON),
  };
}

/** What one successful call costs per "provider:operation" (per-call fee + one unit), to order waterfalls cheapest first. */
function successCosts(raw: string | undefined): Record<string, number> | undefined {
  const parsed = parseProviderUnitCosts(raw);
  if (!parsed.size) return undefined;
  return Object.fromEntries([...parsed].map(([key, c]) => [key, (c.perCall ?? 0) + (c.perUnit ?? 0)]));
}

const log = createLogger("enrichment.index");

const engineCache = new Map<string, EnrichmentEngine>();

function buildEngine(config: Env, workspaceOverrides: Partial<PalConfig> = {}): EnrichmentEngine {
  const platform = palConfigFromEnv(config);
  const cacheKey = workspaceEngineCacheKey(platform, workspaceOverrides, config.ENRICHMENT_PHONE_SCORE_GATE);
  const cached = engineCache.get(cacheKey);
  if (cached) return cached;

  const engine = new EnrichmentEngine(withEmailIntel(createRegistryFromConfig(platform, workspaceOverrides), config), {
    phoneScoreGate: config.ENRICHMENT_PHONE_SCORE_GATE,
  });
  engineCache.set(cacheKey, engine);
  return engine;
}

export function getStore(db: Db | null): EnrichmentStore {
  return db ? new DbStore(db) : memoryStore;
}

/**
 * Resolves the highest-priority email verifier for a workspace (workspace BYOK key first,
 * then platform key, then a stub). Reuses the same provider waterfall as enrichment so bulk
 * list verification and inline enrichment behave identically.
 */
export async function resolveEmailVerifier(
  db: Db | null,
  config: Env,
  workspaceId: string
): Promise<EmailVerifier> {
  const platform = palConfigFromEnv(config);
  let workspacePal: Partial<PalConfig> = {};
  if (db) {
    const integrationSvc = createIntegrationService(db, config);
    workspacePal = await integrationSvc.loadWorkspacePalConfig(workspaceId);
  }
  return createRegistryFromConfig(platform, workspacePal).emailVerifiers[0]!;
}

/**
 * The provider waterfall for a workspace: its own BYOK keys when it has any, else the platform's.
 * In production, refuses (503) rather than fall back to stub providers that invent contacts.
 */
export async function resolveWorkspaceEngine(db: Db | null, config: Env, workspaceId: string): Promise<EnrichmentEngine> {
  const platform = palConfigFromEnv(config);
  let workspacePal: Partial<PalConfig> = {};
  if (db) {
    workspacePal = await createIntegrationService(db, config).loadWorkspacePalConfig(workspaceId);
  }

  // Production must not invent contacts via stub providers when no API keys exist.
  if (config.NODE_ENV === "production" && !hasLiveProviders(platform) && !hasWorkspacePalKeys(workspacePal)) {
    throw new HttpError("enrichment_providers_not_configured", 503, "No enrichment provider API keys are configured for this environment.");
  }

  if (!db || !hasWorkspacePalKeys(workspacePal)) return buildEngine(config);
  return buildEngine(config, workspacePal);
}

/** Build a request-scoped EnrichmentService bound to the right store + providers. */
export function buildEnrichmentService(db: Db | null, config: Env): EnrichmentService {
  const resolveEngine = (workspaceId: string): Promise<EnrichmentEngine> => resolveWorkspaceEngine(db, config, workspaceId);

  return new EnrichmentService(
    getStore(db),
    resolveEngine,
    config.AI_SERVICE_URL,
    config.ENRICHMENT_AI_TIMEOUT_MS,
    db ? (ws) => getWorkspaceIcp(db, ws) : undefined,
    db ? (ws) => ensureDemoWorkspace(db, ws) : undefined,
    async (result, workspaceId) => {
      await writeScoreToOpenSearch(config, result);
      // Best-effort — a promotion-flag failure must never fail a scoring request that may already
      // have deducted credits, matching the afterActivate hook's documented convention below.
      if (db) {
        try {
          await flagIfQualified(db, workspaceId, result.prospectId, result.icpScore);
        } catch (err) {
          log.warn("flagIfQualified failed", { workspaceId, prospectId: result.prospectId, err: (err as Error).message });
        }
      }
    },
    config.OPENROUTER_API_KEY,
    // R13.3 — `activate` always sets prospectId/companyId on the snapshot before calling this.
    db
      ? (ws, snapshot) =>
          applyEnrichmentAutoFill(
            db,
            ws,
            snapshot as ActivateSnapshot & { prospectId: string; companyId: string },
            config
          )
      : undefined,
    db ? recordEnrichmentProviderCalls(db, config) : undefined,
    {
      loadIcpVersion: (ws) => getWorkspaceIcpVersion(db, ws),
      getRedis: async () => (config.REDIS_URL && (await isRedisAvailable(config)) ? getRedis(config) : null),
    }
  );
}

/** PAPI-013: one provider_cost_events row per real provider call in the enrichment waterfall. */
export function recordEnrichmentProviderCalls(db: Db, config: Env) {
  const record = createProviderCostRecorder(db, config.PROVIDER_UNIT_COSTS_JSON);
  return (workspaceId: string, attempts: AttemptLog[]) =>
    record(providerCallsFromAttempts(attempts), { source: "enrichment", workspaceId });
}
