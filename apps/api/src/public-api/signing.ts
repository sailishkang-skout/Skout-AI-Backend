import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { digestsEqual } from "../lib/api-key-crypto.js";

/**
 * Signed requests (security review F-6). A live key never goes over the wire: the client sends the key id
 * (`sk_live_<prefix>`) and an HMAC of the request made with the full key. A request captured on plain HTTP
 * therefore holds nothing reusable: the signature covers the method, path, body and a timestamp, and its
 * nonce is accepted once.
 *
 *   Authorization: Skout-HMAC-SHA256 key=sk_live_<prefix>, ts=<unix seconds>, nonce=<16-64 chars>, sig=<hex>
 *   X-Skout-Content-SHA256: <hex SHA-256 of the body bytes; of the empty string when there is no body>
 *
 *   sig = hex(HMAC-SHA256(full key, "SKOUT-HMAC-SHA256\n" + METHOD + "\n" + path and query as sent + "\n"
 *                                    + ts + "\n" + nonce + "\n" + body SHA-256))
 *
 * Test keys can sign too, and can still use `Authorization: Bearer sk_test_...` for the docs' "Try it".
 */
export const SIGNATURE_SCHEME = "Skout-HMAC-SHA256";
export const CONTENT_SHA256_HEADER = "x-skout-content-sha256";
/** How far a request's timestamp may be from the server's clock, either way. */
export const SIGNATURE_WINDOW_SECONDS = 300;
/** Nonces are remembered for longer than the window, so a replay is refused for as long as its timestamp is accepted. */
export const NONCE_TTL_SECONDS = 2 * SIGNATURE_WINDOW_SECONDS;

export interface SignedAuthorization {
  type: "live" | "test";
  prefix: string;
  timestamp: number;
  nonce: string;
  signature: string;
}

const PARAM_RE = /^([a-z]+)=(.*)$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const KEY_ID_RE = /^sk_(live|test)_([0-9a-f]{12})$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export function isSignedAuthorization(header: unknown): header is string {
  return typeof header === "string" && header.startsWith(`${SIGNATURE_SCHEME} `);
}

/** Parses the Authorization header of a signed request, or returns null when anything is missing or malformed. */
export function parseSignedAuthorization(header: string): SignedAuthorization | null {
  if (!isSignedAuthorization(header)) return null;
  const params = new Map<string, string>();
  for (const part of header.slice(SIGNATURE_SCHEME.length + 1).split(",")) {
    const m = PARAM_RE.exec(part.trim());
    if (!m || params.has(m[1]!)) return null;
    params.set(m[1]!, m[2]!);
  }
  const key = KEY_ID_RE.exec(params.get("key") ?? "");
  const ts = params.get("ts") ?? "";
  const nonce = params.get("nonce") ?? "";
  const sig = (params.get("sig") ?? "").toLowerCase();
  if (!key || !/^\d{1,12}$/.test(ts) || !NONCE_RE.test(nonce) || !HEX64_RE.test(sig) || params.size !== 4) return null;
  return { type: key[1] as "live" | "test", prefix: key[2]!, timestamp: Number(ts), nonce, signature: sig };
}

export function isContentSha256(value: unknown): value is string {
  return typeof value === "string" && HEX64_RE.test(value);
}

export function sha256Hex(body: string | Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}

export function canonicalRequest(method: string, pathAndQuery: string, timestamp: number, nonce: string, contentSha256: string): string {
  return [SIGNATURE_SCHEME.toUpperCase(), method.toUpperCase(), pathAndQuery, String(timestamp), nonce, contentSha256].join("\n");
}

export function signCanonical(key: string, canonical: string): string {
  return createHmac("sha256", key).update(canonical).digest("hex");
}

export function signatureMatches(key: string, canonical: string, signature: string): boolean {
  return digestsEqual(signCanonical(key, canonical), signature);
}

/** Headers for a signed request; what a client library does. Used by tests and the docs' examples. */
export function signedRequestHeaders(
  key: string,
  method: string,
  pathAndQuery: string,
  body: string | Buffer = "",
  now = Date.now(),
  nonce = randomBytes(16).toString("base64url")
): Record<string, string> {
  const m = /^sk_(live|test)_([0-9a-f]{12})_/.exec(key);
  if (!m) throw new Error("Not a public API key");
  const ts = Math.floor(now / 1000);
  const contentSha256 = sha256Hex(body);
  const sig = signCanonical(key, canonicalRequest(method, pathAndQuery, ts, nonce, contentSha256));
  return {
    authorization: `${SIGNATURE_SCHEME} key=sk_${m[1]}_${m[2]}, ts=${ts}, nonce=${nonce}, sig=${sig}`,
    [CONTENT_SHA256_HEADER]: contentSha256,
  };
}

// --- The stored copy of the key ---------------------------------------------------------------------------------

/** A key for the stored copies only, separate from the pepper's use in key digests. */
function storageKey(pepper: string): Buffer {
  return createHash("sha256").update(`skout-public-api-signing-key-v1:${pepper}`).digest();
}

/** AES-256-GCM; `v1:iv:tag:ciphertext` in base64url. */
export function encryptSigningKey(key: string, pepper: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", storageKey(pepper), iv);
  const data = Buffer.concat([cipher.update(key, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(":");
}

/** The key, or null when the copy is missing, damaged or was made with another pepper. */
export function decryptSigningKey(stored: string | null | undefined, pepper: string): string | null {
  const [v, iv, tag, data] = (stored ?? "").split(":");
  if (v !== "v1" || !iv || !tag || !data) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", storageKey(pepper), Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
