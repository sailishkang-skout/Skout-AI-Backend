import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { assertPublicAddress, guardedLookup, type LookupAllFn } from "./webhook-url-guard.js";

/**
 * One POST to an address someone else chose, shared by Skout's webhooks (PAPI-071) and workbook "Send to webhook"
 * columns (WB2-065). The SSRF rules are `webhook-url-guard.ts`'s:
 *
 *  - an IP literal is checked before anything, and a name is resolved inside the socket's own DNS lookup with every
 *    address checked, so the address checked is the address connected to (no DNS rebinding);
 *  - every request opens its own connection, so none is reused from somewhere the check did not run;
 *  - redirects are not followed;
 *  - connecting and answering each have a time limit, and only a limited part of the answer is read.
 */
export interface GuardedPostOptions {
  /** HTTP method; POST by default. GET/HEAD/DELETE send no body. */
  method?: string;
  /** DNS resolver (all addresses). For tests. */
  resolve?: LookupAllFn;
  /** Which addresses are refused; defaults to `isPrivateAddress`. For tests. */
  isBlocked?: (address: string) => boolean;
  /** For the whole exchange. */
  timeoutMs?: number;
  /** For reaching the other side (name lookup, TCP and TLS). */
  connectTimeoutMs?: number;
  /** How much of the answer is kept. */
  maxResponseBytes?: number;
  /** Hang up once that much has arrived, instead of reading the rest away. */
  stopAtLimit?: boolean;
  /** Extra certificate authority to trust. For tests. */
  ca?: string;
}

export interface GuardedPostResult {
  statusCode: number;
  body: string;
  /** The answer was longer than was kept. */
  truncated: boolean;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RESPONSE_BYTES = 64 * 1024;

/** Whether a failed `guardedPost` got far enough that the other side may have received the request. */
export const mayHaveArrived = (error: unknown): boolean => (error as { requestSent?: boolean } | null)?.requestSent === true;

export function guardedPost(url: URL, body: string, headers: Record<string, string>, options: GuardedPostOptions = {}): Promise<GuardedPostResult> {
  if (url.protocol !== "https:" && url.protocol !== "http:") return Promise.reject(new Error(`Unsupported webhook URL scheme: ${url.protocol}`));
  try {
    assertPublicAddress(url.hostname, options.isBlocked);
  } catch (error) {
    return Promise.reject(error);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const limit = options.maxResponseBytes ?? DEFAULT_RESPONSE_BYTES;
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const bodyless = ["GET", "HEAD", "DELETE"].includes((options.method ?? "POST").toUpperCase());

  return new Promise<GuardedPostResult>((resolve, reject) => {
    // Set once the connection is up: from then on the request may have reached the other side.
    let sent = false;
    const req = send(
      url,
      {
        method: options.method ?? "POST",
        agent: false,
        lookup: guardedLookup(options.resolve, options.isBlocked) as never,
        headers: bodyless ? headers : { ...headers, "content-length": String(Buffer.byteLength(body)) },
        ...(options.ca ? { ca: options.ca } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const answer = () => {
          done();
          resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).subarray(0, limit).toString("utf8"), truncated: size > limit });
        };
        res.on("data", (chunk: Buffer) => {
          if (size < limit) chunks.push(chunk);
          size += chunk.length;
          if (options.stopAtLimit && size > limit) {
            answer();
            req.destroy();
          }
        });
        res.on("end", answer);
        res.on("error", fail);
      }
    );
    const tooSlow = (message: string) => () => {
      const error = new Error(message);
      error.name = "AbortError"; // the test-send route reports this as a timeout
      req.destroy(error);
    };
    const whole = setTimeout(tooSlow(`No answer within ${timeoutMs / 1000} seconds`), timeoutMs);
    const connecting = options.connectTimeoutMs ? setTimeout(tooSlow(`No connection within ${options.connectTimeoutMs / 1000} seconds`), options.connectTimeoutMs) : undefined;
    const done = () => {
      clearTimeout(whole);
      clearTimeout(connecting);
    };
    function fail(error: Error) {
      done();
      reject(Object.assign(error, { requestSent: sent }));
    }
    req.on("socket", (socket) => {
      socket.once(url.protocol === "https:" ? "secureConnect" : "connect", () => {
        sent = true;
        clearTimeout(connecting);
      });
    });
    req.on("error", fail);
    if (bodyless) req.end();
    else req.end(body);
  });
}
