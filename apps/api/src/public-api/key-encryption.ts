import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * The encrypted copy of each public API key, kept so the API can check request signatures (security review
 * F-6). Its own key, never derived from anything else (decided in review, 2026-12-03): a leaked
 * API_KEY_PEPPER plus a database dump must not expose live keys.
 *
 *   API_KEY_ENCRYPTION_KEY           32 random bytes, base64 (`openssl rand -base64 32`). Not the pepper.
 *   API_KEY_ENCRYPTION_KEY_VERSION   its version, a whole number (default 1). Stored with every copy.
 *   API_KEY_ENCRYPTION_KEY_PREVIOUS  during a rotation only: "<version>:<base64 key>" of the key being retired.
 *
 * A stored copy is `k<version>:<iv>:<tag>:<ciphertext>` (AES-256-GCM, base64url). Rotation is in
 * docs/runbooks/public-api.md, runbook 7.
 */
export interface KeyEncryptionKey {
  version: number;
  key: Buffer;
}

export interface KeyEncryptionRing {
  current: KeyEncryptionKey;
  previous: KeyEncryptionKey | null;
}

export interface KeyEncryptionEnv {
  API_KEY_ENCRYPTION_KEY?: string;
  API_KEY_ENCRYPTION_KEY_VERSION?: string | number;
  API_KEY_ENCRYPTION_KEY_PREVIOUS?: string;
  API_KEY_PEPPER?: string;
}

/** The 32-byte key from its base64 form, or null when it isn't exactly 32 bytes. */
export function decodeEncryptionKey(value: string | undefined): Buffer | null {
  const v = value?.trim() ?? "";
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) return null;
  const buf = Buffer.from(v.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return buf.length === 32 ? buf : null;
}

function parseVersion(v: string | number | undefined): number | null {
  if (v === undefined || v === "") return 1;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 1_000_000 ? n : null;
}

/** Why the settings can't be used, or null when they can. Checked at startup (env.ts). */
export function keyEncryptionProblem(env: KeyEncryptionEnv): string | null {
  const raw = env.API_KEY_ENCRYPTION_KEY?.trim();
  if (!raw) return "API_KEY_ENCRYPTION_KEY is missing";
  if (!decodeEncryptionKey(raw)) return "API_KEY_ENCRYPTION_KEY must be 32 random bytes in base64 (`openssl rand -base64 32`)";
  if (env.API_KEY_PEPPER && raw === env.API_KEY_PEPPER.trim()) return "API_KEY_ENCRYPTION_KEY must not be the same as API_KEY_PEPPER";
  const version = parseVersion(env.API_KEY_ENCRYPTION_KEY_VERSION);
  if (version === null) return "API_KEY_ENCRYPTION_KEY_VERSION must be a whole number from 1";
  const prev = env.API_KEY_ENCRYPTION_KEY_PREVIOUS?.trim();
  if (prev) {
    const m = /^(\d+):(.+)$/.exec(prev);
    const pv = m ? parseVersion(m[1]) : null;
    if (!m || pv === null || !decodeEncryptionKey(m[2])) {
      return 'API_KEY_ENCRYPTION_KEY_PREVIOUS must be "<version>:<32 bytes in base64>"';
    }
    if (pv === version) return "API_KEY_ENCRYPTION_KEY_PREVIOUS must have another version than API_KEY_ENCRYPTION_KEY_VERSION";
    if (env.API_KEY_PEPPER && m[2].trim() === env.API_KEY_PEPPER.trim()) {
      return "API_KEY_ENCRYPTION_KEY_PREVIOUS must not be the same as API_KEY_PEPPER";
    }
  }
  return null;
}

/** The key ring, or null when the settings are missing or invalid (see keyEncryptionProblem). */
export function keyEncryptionRing(env: KeyEncryptionEnv): KeyEncryptionRing | null {
  if (keyEncryptionProblem(env)) return null;
  const current = { version: parseVersion(env.API_KEY_ENCRYPTION_KEY_VERSION)!, key: decodeEncryptionKey(env.API_KEY_ENCRYPTION_KEY)! };
  const prev = env.API_KEY_ENCRYPTION_KEY_PREVIOUS?.trim();
  const m = prev ? /^(\d+):(.+)$/.exec(prev) : null;
  return { current, previous: m ? { version: Number(m[1]), key: decodeEncryptionKey(m[2])! } : null };
}

let fromProcess: { source: string; ring: KeyEncryptionRing | null } | null = null;

/** The ring from process.env, read once per distinct setting. The API checked these at startup. */
export function processKeyEncryptionRing(): KeyEncryptionRing | null {
  const source = [
    process.env.API_KEY_ENCRYPTION_KEY,
    process.env.API_KEY_ENCRYPTION_KEY_VERSION,
    process.env.API_KEY_ENCRYPTION_KEY_PREVIOUS,
    process.env.API_KEY_PEPPER,
  ].join("\u0000");
  if (fromProcess?.source !== source) fromProcess = { source, ring: keyEncryptionRing(process.env) };
  return fromProcess.ring;
}

export function encryptApiKeyCopy(plaintext: string, ring: KeyEncryptionRing): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", ring.current.key, iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [`k${ring.current.version}`, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(":");
}

/** The version a stored copy was made with, or null when it isn't one. */
export function storedCopyVersion(stored: string | null | undefined): number | null {
  const m = /^k(\d+):/.exec(stored ?? "");
  return m ? Number(m[1]) : null;
}

/** The key, or null when the copy is missing or damaged, or its key version isn't in the ring. */
export function decryptApiKeyCopy(stored: string | null | undefined, ring: KeyEncryptionRing): string | null {
  const [v, iv, tag, data, extra] = (stored ?? "").split(":");
  const version = storedCopyVersion(stored);
  if (version === null || !iv || !tag || !data || extra !== undefined || v !== `k${version}`) return null;
  const k = ring.current.version === version ? ring.current : ring.previous?.version === version ? ring.previous : null;
  if (!k) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", k.key, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
