// cSpell:ignore wiza contactout
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSearchService } from "./search.service.js";

// No search index and no Redis: the search goes straight to the vendors.
const env = {
  WIZA_API_KEY: "w-key",
  CONTACTOUT_API_KEY: "c-key",
  WIZA_BASE_URL: "https://wiza.test",
  CONTACTOUT_BASE_URL: "https://co.test",
} as never;
const service = () => createSearchService(env, {} as never);
const search = (city: string) =>
  service().searchProspects({ filters: { jobTitle: "Software Engineer", companyName: "TCS", country: "India", city } } as never);

const sampleOnlyContactOut = () =>
  new Response(JSON.stringify({ message: "This is a sample response", profiles: {} }), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe("prospect search when every vendor fails", () => {
  it("answers with no results, not 'try again', when the vendors rejected the search itself", async () => {
    // What production showed: Wiza 400 on the filters, ContactOut on a sample-only key.
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("wiza.test") ? new Response("bad", { status: 400 }) : sampleOnlyContactOut())));
    const res = await search("Bengaluru-unique-1");
    expect(res.results).toEqual([]);
    expect(res.total).toBe(0);
  });

  it("still asks the user to try again when a vendor is down", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("wiza.test") ? new Response("down", { status: 503 }) : sampleOnlyContactOut())));
    await expect(search("Bengaluru-unique-2")).rejects.toMatchObject({ statusCode: 502, message: "vendor_search_unavailable" });
  });
});
