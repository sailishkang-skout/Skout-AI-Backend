import { describe, expect, it, vi, beforeEach } from "vitest";

const guardedPost = vi.hoisted(() => vi.fn());
vi.mock("../guarded-post.js", async () => {
  const actual = await vi.importActual<typeof import("../guarded-post.js")>("../guarded-post.js");
  return { ...actual, guardedPost: (...a: unknown[]) => guardedPost(...a) };
});

import { httpActionNodeHandler, publicHttpsUrlProblem } from "./action-http.node.js";
import { BlockedAddressError } from "../webhook-url-guard.js";

const baseCtx = { db: {} as never, config: {} as never, workspaceId: "ws-1", runId: "run-1", isSimulation: false, priorOutputs: {} };
const node = (config: Record<string, unknown>) => ({ id: "n1", type: "action_http", config });

beforeEach(() => {
  guardedPost.mockReset();
  guardedPost.mockResolvedValue({ statusCode: 200, body: JSON.stringify({ hello: "world" }), truncated: false });
});

describe("httpActionNodeHandler", () => {
  it("makes the configured request through the guarded client and returns status + body", async () => {
    const result = await httpActionNodeHandler({
      ...baseCtx,
      node: node({ url: "https://example.com/hook", method: "POST", body: { a: 1 } }),
    } as never);
    expect(result.output.status).toBe(200);
    expect(result.output.body).toEqual({ hello: "world" });
    const [url, body, , options] = guardedPost.mock.calls[0]!;
    expect(String(url)).toBe("https://example.com/hook");
    expect(body).toBe(JSON.stringify({ a: 1 }));
    expect(options).toMatchObject({ method: "POST", timeoutMs: expect.any(Number), maxResponseBytes: expect.any(Number) });
  });

  it("does not send anything when isSimulation is true", async () => {
    const result = await httpActionNodeHandler({
      ...baseCtx,
      isSimulation: true,
      node: node({ url: "https://example.com/hook", method: "POST" }),
    } as never);
    expect(guardedPost).not.toHaveBeenCalled();
    expect(result.output.simulated).toBe(true);
  });
});

describe("httpActionNodeHandler — SSRF (R10 / F-12)", () => {
  it.each([
    "http://example.com",
    "https://localhost/x",
    "https://127.0.0.1/x",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.5/x",
    "https://[::1]/x",
    "https://metadata.internal/x",
    "https://user:pass@example.com/x",
  ])("refuses %s before any request", async (url) => {
    await expect(httpActionNodeHandler({ ...baseCtx, node: node({ url }) } as never)).rejects.toMatchObject({ statusCode: 422 });
    expect(guardedPost).not.toHaveBeenCalled();
    expect(publicHttpsUrlProblem(url)).not.toBeNull();
  });

  it("refuses a public name that resolves to a private address at connect time", async () => {
    guardedPost.mockRejectedValue(new BlockedAddressError("rebind.example.com", "10.0.0.1"));
    await expect(
      httpActionNodeHandler({ ...baseCtx, node: node({ url: "https://rebind.example.com/x" }) } as never)
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it("refuses methods outside the allowlist", async () => {
    await expect(
      httpActionNodeHandler({ ...baseCtx, node: node({ url: "https://example.com", method: "CONNECT" }) } as never)
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(guardedPost).not.toHaveBeenCalled();
  });
});

describe("httpActionNodeHandler — ambiguous outcomes", () => {
  it("marks a 5xx response as ambiguous rather than a clean failure", async () => {
    guardedPost.mockResolvedValue({ statusCode: 502, body: JSON.stringify({ error: "bad gateway" }), truncated: false });
    const result = await httpActionNodeHandler({ ...baseCtx, node: node({ url: "https://example.com" }) } as never);
    expect(result.outcome).toBe("ambiguous");
  });

  it("marks an error after the request may have arrived as ambiguous", async () => {
    guardedPost.mockRejectedValue(Object.assign(new Error("No answer within 15 seconds"), { requestSent: true }));
    await expect(
      httpActionNodeHandler({ ...baseCtx, node: node({ url: "https://example.com" }) } as never)
    ).rejects.toMatchObject({ outcome: "ambiguous" });
  });

  it("treats a failure before connecting as a clean, retryable failure", async () => {
    guardedPost.mockRejectedValue(Object.assign(new Error("getaddrinfo ENOTFOUND"), { requestSent: false }));
    const err = await httpActionNodeHandler({ ...baseCtx, node: node({ url: "https://example.com" }) } as never).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { outcome?: string }).outcome).toBeUndefined();
  });

  it("does not mark a clean 2xx response as ambiguous", async () => {
    const result = await httpActionNodeHandler({ ...baseCtx, node: node({ url: "https://example.com" }) } as never);
    expect(result.outcome).toBeUndefined();
  });

  it("does not mark a clean 4xx response as ambiguous — that's a real, non-retryable client error", async () => {
    guardedPost.mockResolvedValue({ statusCode: 404, body: "not json", truncated: false });
    const result = await httpActionNodeHandler({ ...baseCtx, node: node({ url: "https://example.com" }) } as never);
    expect(result.outcome).toBeUndefined();
    expect(result.output.body).toBeNull();
  });
});
