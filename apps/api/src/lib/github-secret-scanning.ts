import { createPublicKey, verify } from "node:crypto";

/**
 * PAPI-110 (KEY-13): checks that a secret scanning partner report really comes from GitHub.
 * GitHub signs the exact request body (ECDSA P-256, SHA-256, base64 DER) and names the key it used.
 * https://docs.github.com/en/code-security/secret-scanning/secret-scanning-partnership-program/secret-scanning-partner-program
 */
export const GITHUB_SECRET_SCANNING_KEYS_URL =
  "https://api.github.com/meta/public_keys/secret_scanning";
const CACHE_MS = 60 * 60_000;
/** GitHub's keys are read at most this often, so made-up key ids can't make us flood GitHub. */
const REFRESH_MS = 60_000;

export type SignatureCheck = "valid" | "invalid" | "unavailable";
export interface GithubKeySource {
  /** PEM for the key id, null when GitHub doesn't list it. Throws when GitHub can't be reached. */
  get(keyId: string): Promise<string | null>;
}

export function createGithubKeySource(
  fetchImpl: typeof fetch = fetch,
  clock: () => number = Date.now,
): GithubKeySource {
  let keys = new Map<string, string>();
  let loadedAt = -Infinity;
  let triedAt = -Infinity;
  let failed = false;
  let loading: Promise<void> | null = null;

  const load = async () => {
    triedAt = clock();
    failed = true;
    const res = await fetchImpl(GITHUB_SECRET_SCANNING_KEYS_URL, {
      headers: { accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`GitHub keys request failed: ${res.status}`);
    const body = (await res.json()) as {
      public_keys?: { key_identifier?: unknown; key?: unknown }[];
    };
    const next = new Map<string, string>();
    for (const k of body.public_keys ?? []) {
      if (typeof k.key_identifier === "string" && typeof k.key === "string")
        next.set(k.key_identifier, k.key);
    }
    if (next.size === 0) throw new Error("GitHub returned no signing keys");
    keys = next;
    loadedAt = clock();
    failed = false;
  };

  return {
    async get(keyId) {
      const known = keys.get(keyId);
      if (known && clock() - loadedAt < CACHE_MS) return known;
      if (loading || clock() - triedAt >= REFRESH_MS) {
        loading ??= load().finally(() => {
          loading = null;
        });
        await loading;
      } else if (failed) {
        throw new Error("GitHub keys are unavailable");
      }
      return keys.get(keyId) ?? null;
    },
  };
}

export async function checkGithubSignature(
  source: GithubKeySource,
  rawBody: string,
  keyId: string | undefined,
  signature: string | undefined,
): Promise<SignatureCheck> {
  if (!keyId || !signature) return "invalid";
  if (!/^[0-9a-f]{16,128}$/i.test(keyId) || signature.length > 512)
    return "invalid";
  let pem: string | null;
  try {
    pem = await source.get(keyId);
  } catch {
    return "unavailable";
  }
  if (!pem) return "invalid";
  try {
    const ok = verify(
      "sha256",
      Buffer.from(rawBody, "utf8"),
      createPublicKey(pem),
      Buffer.from(signature, "base64"),
    );
    return ok ? "valid" : "invalid";
  } catch {
    return "invalid";
  }
}
