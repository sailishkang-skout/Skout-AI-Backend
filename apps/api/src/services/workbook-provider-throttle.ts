import type { Env } from "../config/env.js";
import { createMemoryRateLimiter, createRedisRateLimiter, type PublicRateLimiter } from "../lib/public-rate-limit.js";
import { getRedis, isRedisAvailable } from "../lib/redis.js";
import type { WorkbookAdapter } from "./enrichment/provider-adapters.js";

/**
 * Keeps workbook runs within each provider's rate limit (WB2-050; PRD §10). Counted per minute and per credential:
 * Skout's key for a provider is shared by every workspace, a workspace's own key only by its runs. Shared through Redis,
 * so every worker counts together; per process without it.
 */
export const THROTTLE_MAX_WAIT_MS = 60_000;
const METHODS = ["findEmail", "verify", "fetchPhone", "fetchCompany", "fetchProfile", "findDomain"] as const;

export interface ProviderThrottle {
  wrap(adapters: WorkbookAdapter[], workspaceId: string): WorkbookAdapter[];
}

export function providerRatePerMinute(config: Env, provider: string): number {
  try {
    const set = (JSON.parse(config.WORKBOOK_PROVIDER_RATE_LIMITS ?? "{}") as Record<string, unknown>)[provider];
    if (typeof set === "number" && Number.isInteger(set) && set > 0) return set;
  } catch {
    // A malformed setting falls back to the default rather than stopping runs.
  }
  return config.WORKBOOK_PROVIDER_RATE_PER_MINUTE;
}

export async function createProviderThrottle(
  config: Env,
  options: { limiter?: PublicRateLimiter; sleep?: (ms: number) => Promise<unknown>; now?: () => Date; maxWaitMs?: number } = {}
): Promise<ProviderThrottle> {
  const redis = options.limiter ? null : (await isRedisAvailable(config)) ? getRedis(config) : null;
  const limiter = options.limiter ?? (redis ? createRedisRateLimiter(redis) : createMemoryRateLimiter());
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => new Date());
  const maxWait = options.maxWaitMs ?? THROTTLE_MAX_WAIT_MS;

  async function turn(key: string, perMinute: number) {
    let waited = 0;
    for (;;) {
      const decision = await limiter.hit(key, { batch: false, rule: { perSecond: 0, perMinute, batchPerMinute: perMinute } }, now());
      if (decision.ok) return;
      const wait = Math.max(1, decision.retryAfterSeconds) * 1000;
      // Worded as the providers' own refusal, so the row is tried again later rather than counted as a miss.
      if (waited + wait > maxWait) throw new Error("HTTP 429 rate limit wait exceeded");
      waited += wait;
      await sleep(wait);
    }
  }

  return {
    wrap(adapters, workspaceId) {
      return adapters.map((adapter) => {
        const key = `wbprovider:${adapter.credentialSource === "workspace" ? workspaceId : "skout"}:${adapter.name}`;
        const limited = Object.create(adapter) as Record<string, unknown>;
        Object.defineProperty(limited, "name", { value: adapter.name });
        Object.defineProperty(limited, "credentialSource", { value: adapter.credentialSource });
        for (const method of METHODS) {
          const call = (adapter as unknown as Record<string, unknown>)[method];
          if (typeof call !== "function") continue;
          limited[method] = async (...args: unknown[]) => {
            await turn(key, providerRatePerMinute(config, adapter.name));
            return (call as (...a: unknown[]) => unknown).apply(adapter, args);
          };
        }
        return limited as unknown as WorkbookAdapter;
      });
    },
  };
}
