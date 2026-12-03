import type { Redis } from "ioredis";

/**
 * Remembers the nonces of signed public API requests (security review F-6), so a captured request can't be
 * sent again while its timestamp is still inside the window.
 */
export interface SignatureNonceStore {
  /** True the first time a key uses this nonce within `ttlSeconds`; false for a replay. */
  claim(keyId: string, nonce: string, ttlSeconds: number): Promise<boolean>;
}

const PREFIX = "papi:nonce:";

/** Shared by every API instance, so a replay to another instance is refused too. */
export function createRedisNonceStore(redis: Redis): SignatureNonceStore {
  return {
    async claim(keyId, nonce, ttlSeconds) {
      return (await redis.set(`${PREFIX}${keyId}:${nonce}`, "1", "EX", ttlSeconds, "NX")) === "OK";
    },
  };
}

/** Per-process fallback when Redis isn't available (local dev, CI, a single instance). */
export function createMemoryNonceStore(clock: () => number = Date.now): SignatureNonceStore {
  const seen = new Map<string, number>();
  return {
    async claim(keyId, nonce, ttlSeconds) {
      const now = clock();
      const k = `${keyId}:${nonce}`;
      const until = seen.get(k);
      if (until !== undefined && until > now) return false;
      seen.set(k, now + ttlSeconds * 1000);
      if (seen.size > 100_000) for (const [key, exp] of seen) if (exp <= now) seen.delete(key);
      return true;
    },
  };
}
