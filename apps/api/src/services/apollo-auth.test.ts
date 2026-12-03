import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@skout/db";
import { importApolloSequence, listApolloSequences } from "./apollo-import.service.js";
import { probeProviderKey } from "./provider-key-probe.js";

/**
 * Apollo takes the API key in the X-Api-Key header only. A key in the body is refused (422), and the old
 * `/v1/auth/health` answers 404 to it, so no Apollo key could be saved. Checked against Apollo on 3 December 2026.
 */
const KEY = "apollo-test-key-value";

/** Answers like Apollo, and builds a real Request first, so that anything `fetch` would refuse is refused here too. */
function apollo(reply: (request: Request) => unknown) {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const request = new Request(url, init);
    requests.push(request.clone());
    if (request.headers.get("x-api-key") !== KEY && request.headers.get("x-api-key") !== "wrong") return new Response('"API key must be passed in the X-Api-Key header"', { status: 422 });
    return Response.json(reply(request));
  });
  return requests;
}
async function keyIsOnlyInTheHeader(request: Request) {
  expect(request.url).not.toContain(KEY);
  expect(await request.text()).not.toContain(KEY);
}

afterEach(() => vi.unstubAllGlobals());

describe("Apollo authentication", () => {
  it("accepts a key Apollo says is logged in, and rejects one it says is not", async () => {
    const requests = apollo((r) => ({ healthy: true, is_logged_in: r.headers.get("x-api-key") === KEY }));
    expect(await probeProviderKey("apollo", KEY, AbortSignal.timeout(1000))).toBe("valid");
    expect(await probeProviderKey("apollo", "wrong", AbortSignal.timeout(1000))).toBe("invalid");
    expect(requests[0]!.url).toBe("https://api.apollo.io/api/v1/auth/health");
    expect(requests[0]!.method).toBe("GET");
    await keyIsOnlyInTheHeader(requests[0]!);
  });

  it("concludes nothing from an answer that doesn't say whether the key is logged in", async () => {
    apollo(() => ({ healthy: true }));
    expect(await probeProviderKey("apollo", KEY, AbortSignal.timeout(1000))).toBe("unavailable");
  });

  it("lists sequences with the key in the header", async () => {
    const requests = apollo(() => ({ emailer_campaigns: [{ id: "c1", name: "Outbound", active: true, emailer_steps: [{ id: "s1" }] }] }));
    expect(await listApolloSequences(KEY)).toEqual([{ id: "c1", name: "Outbound", numSteps: 1, active: true }]);
    await keyIsOnlyInTheHeader(requests[0]!);
  });

  it("can ask for one sequence at all: a GET with a body never left the server", async () => {
    const requests = apollo(() => ({}));
    await expect(importApolloSequence({} as Db, "workspace", KEY, "c1")).rejects.toMatchObject({ message: "apollo_campaign_not_found" });
    expect(requests[0]!.method).toBe("GET");
    await keyIsOnlyInTheHeader(requests[0]!);
  });
});
