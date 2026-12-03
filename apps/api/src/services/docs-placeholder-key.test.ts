import { describe, expect, it } from "vitest";
import type { Db } from "@skout/db";
import {
  parsePublicApiKey,
  verifyPublicApiKey,
} from "./public-api-keys.service.js";

/**
 * PAPI-105 (DOC-7): the placeholder key in every docs example (website: src/lib/api-docs.ts,
 * PLACEHOLDER_TEST_KEY) must never work, so an example copied as-is fails instead of reaching data.
 * Keep this string in step with the website's constant.
 */
const DOCS_PLACEHOLDER_KEY = "sk_test_xxxxxxxxxxxx_your_test_key";

describe("docs placeholder key (PAPI-105)", () => {
  it("is not a well-formed key", () => {
    expect(parsePublicApiKey(DOCS_PLACEHOLDER_KEY)).toBeNull();
  });

  it("is refused as authentication_failed without touching the database", async () => {
    const db = new Proxy(
      {},
      {
        get: () => {
          throw new Error("must not query");
        },
      },
    ) as unknown as Db;
    const result = await verifyPublicApiKey(
      db,
      { pepper: "x".repeat(44), maxActiveKeys: 10 },
      DOCS_PLACEHOLDER_KEY,
    );
    expect(result).toEqual({ ok: false, error: "authentication_failed", keyFound: false });
  });

  it("stays refused with a live prefix too", () => {
    expect(
      parsePublicApiKey(DOCS_PLACEHOLDER_KEY.replace("sk_test_", "sk_live_")),
    ).toBeNull();
  });
});
