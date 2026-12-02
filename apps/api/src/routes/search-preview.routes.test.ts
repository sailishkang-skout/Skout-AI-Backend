import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ search: vi.fn(), fetch: vi.fn(), deduct: vi.fn() }));
vi.mock("@skout/opensearch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@skout/opensearch")>()),
  searchProspects: mocks.search,
}));
vi.mock("../services/enrichment/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/enrichment/index.js")>()),
  getStore: () => ({ deductCredits: mocks.deduct }),
}));

import { searchRoutes } from "./search.routes.js";

async function call(workspaceId: string | undefined = "ws") {
  const app = Fastify();
  app.decorate("config", {
    NODE_ENV: "test",
    OPENSEARCH_URL: "https://fake:9200",
    OPENSEARCH_INDEX: "prospects",
    CONTACTOUT_API_KEY: "live-key",
    REDIS_URL: "redis://127.0.0.1:1",
  } as never);
  app.decorate("db", null as never);
  app.decorateRequest("workspaceId", undefined as never);
  app.addHook("onRequest", async (request) => {
    (request as { workspaceId?: string }).workspaceId = workspaceId || undefined;
  });
  await app.register(searchRoutes);
  const res = await app.inject({ method: "GET", url: "/search/prospects/preview" });
  await app.close();
  return res;
}

describe("GET /search/prospects/preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", mocks.fetch);
    const hits = Array.from({ length: 30 }, (_, i) => ({ prospectId: `p${i}`, companyId: "c", fullName: `Person ${i}`, email: "secret@example.test", phone: "+1" }));
    mocks.search.mockResolvedValue({ hits, total: 7263 });
  });

  it("returns at most 20 people, with no total and no contact details", async () => {
    const res = await call();
    expect(res.json().results).toHaveLength(20);
    expect(Object.keys(res.json())).toEqual(["results"]);
    expect(res.body).not.toContain("secret@example.test");
    expect(res.body).not.toContain("7263");
  });

  it("never spends credits or calls a vendor, and leaves out workspace captures", async () => {
    await call();
    expect(mocks.deduct).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.search.mock.calls[0]![1]).toMatchObject({ dataSource: ["vendor"] });
  });

  it("returns an empty list when the index is down", async () => {
    mocks.search.mockRejectedValue(new Error("down"));
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ results: [] });
  });
});
