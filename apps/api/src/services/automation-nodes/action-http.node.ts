import { resolveAutomationSecret } from "../automation-secrets.service.js";
import { guardedPost, mayHaveArrived } from "../guarded-post.js";
import { BlockedAddressError } from "../webhook-url-guard.js";
import { AmbiguousOutcomeError } from "./types.js";
import { HttpError } from "../../utils/http.js";
import type { NodeHandler } from "./types.js";

/**
 * Config: { url: string; method?: string; headers?: Record<string,string>; body?: unknown;
 * credentialId?: string; credentialHeaderName?: string }. When credentialId is set, the resolved
 * secret is attached as a header (default "Authorization") — never logged or included in output.
 */
const PRIVATE_HOST = [
  /^localhost$/i,
  /\.(local|localhost|internal|lan|home|corp)$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,
  /^0\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^\[?(::1?|f[cd][0-9a-f]{2}:|fe80:)/i,
];

/**
 * COPS-10: "call integration" (Bible p.68), not arbitrary networking. The URL must be https and
 * not name a loopback, private, link-local or internal host. Returns the problem, or null.
 * A public name that resolves to a private address is refused at connect time by guardedPost.
 */
export function publicHttpsUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "The URL is not valid";
  }
  if (url.protocol !== "https:") return "The URL must use https";
  if (url.username || url.password) return "The URL cannot carry a user name or password";
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || PRIVATE_HOST.some((re) => re.test(host))) return "The URL cannot point to a private or internal host";
  return null;
}

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const HTTP_TIMEOUT_MS = 15_000;
const HTTP_CONNECT_TIMEOUT_MS = 5_000;
const HTTP_MAX_RESPONSE_BYTES = 256 * 1024;

export const httpActionNodeHandler: NodeHandler = async (ctx) => {
  const { url, method = "GET", headers, body, credentialId, credentialHeaderName } = ctx.node.config as {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    credentialId?: string;
    credentialHeaderName?: string;
  };

  const problem = publicHttpsUrlProblem(url);
  if (problem) throw new HttpError(problem, 422);

  if (ctx.isSimulation) {
    return { output: { simulated: true, url, method } };
  }

  // The step's key lets an integration that honours Idempotency-Key drop a retried call.
  const resolvedHeaders: Record<string, string> = { ...(ctx.stepKey ? { "Idempotency-Key": ctx.stepKey } : {}), ...headers };
  if (credentialId) {
    const secretValue = await resolveAutomationSecret(ctx.db, ctx.config, ctx.workspaceId, credentialId);
    resolvedHeaders[credentialHeaderName ?? "Authorization"] = secretValue;
  }

  if (!ALLOWED_METHODS.has(method.toUpperCase())) throw new HttpError(`Method ${method} is not allowed`, 422);

  // R10 (F-12) — guardedPost checks every resolved address at connect time (no DNS rebinding to
  // a private host), does not follow redirects, and limits time and response size.
  let res: { statusCode: number; body: string };
  try {
    res = await guardedPost(
      new URL(url),
      body !== undefined ? JSON.stringify(body) : "",
      { "content-type": "application/json", ...resolvedHeaders },
      { method: method.toUpperCase(), timeoutMs: HTTP_TIMEOUT_MS, connectTimeoutMs: HTTP_CONNECT_TIMEOUT_MS, maxResponseBytes: HTTP_MAX_RESPONSE_BYTES }
    );
  } catch (err) {
    if (err instanceof BlockedAddressError) throw new HttpError("The URL cannot point to a private or internal host", 422);
    // Once connected, the other side may have received the request: an arbitrary endpoint has
    // no idempotency contract with us, so we cannot assume it was not processed.
    if (mayHaveArrived(err)) throw new AmbiguousOutcomeError(err instanceof Error ? err.message : "http request failed");
    throw err instanceof Error ? err : new Error("http request failed");
  }
  let responseBody: unknown = null;
  try {
    responseBody = res.body ? JSON.parse(res.body) : null;
  } catch {
    responseBody = null;
  }
  if (res.statusCode >= 500) {
    return { output: { status: res.statusCode, body: responseBody }, outcome: "ambiguous" };
  }
  return { output: { status: res.statusCode, body: responseBody } };
};
