import type { FastifyInstance, InjectOptions } from "fastify";
import { signedRequestHeaders } from "../public-api/signing.js";

/** For test keys: loopback (app.inject's default client) and the documentation ranges tests use as client IPs. */
export const TEST_IP_ALLOWLIST = ["127.0.0.0/8", "::1", "192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24"];

/**
 * Live keys can't use Bearer since security review F-6. Tests that send `authorization: Bearer sk_live_...`
 * keep working through this: it wraps app.inject so those requests are signed the way a client signs them.
 * Every other request goes through unchanged.
 */
export function signLiveRequests(app: FastifyInstance): FastifyInstance {
  const inject = app.inject.bind(app) as (opts: InjectOptions | string) => ReturnType<FastifyInstance["inject"]>;
  const wrapped = (opts?: InjectOptions | string) => {
    if (!opts || typeof opts === "string") return inject(opts as string);
    const headers = { ...((opts.headers ?? {}) as Record<string, string>) };
    const name = Object.keys(headers).find((h) => h.toLowerCase() === "authorization");
    const m = name ? /^Bearer (sk_live_\S+)$/.exec(String(headers[name])) : null;
    if (!m) return inject(opts);
    delete headers[name!];

    let url = String(opts.url ?? (opts as { path?: string }).path ?? "/");
    if (opts.query && typeof opts.query === "object") {
      const qs = new URLSearchParams(opts.query as Record<string, string>).toString();
      if (qs) url += (url.includes("?") ? "&" : "?") + qs;
    }
    const raw = (opts as { payload?: unknown }).payload ?? (opts as { body?: unknown }).body;
    let body = "";
    if (raw !== undefined) {
      body = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : JSON.stringify(raw);
      if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
    }
    Object.assign(headers, signedRequestHeaders(m[1]!, opts.method ?? "GET", url, body));
    const { query: _q, body: _b, payload: _p, ...rest } = opts as InjectOptions & { body?: unknown };
    return inject({ ...rest, url, headers, ...(raw !== undefined ? { payload: body } : {}) });
  };
  (app as unknown as { inject: typeof wrapped }).inject = wrapped;
  return app;
}
