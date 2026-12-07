import { describe, expect, it } from "vitest";
import type { Db } from "@skout/db";
import { loadEnv } from "../config/env.js";
import { createPublicEndpoints } from "./index.js";
import {
  ENDPOINT_DOCS,
  OPENAPI_SERVER_URL,
  buildOpenApiSpec,
  openApiPath,
} from "./openapi.js";
import { PUBLIC_API_ERROR_CODES } from "./errors.js";

/** PAPI-100 (DOC-2): the generated OpenAPI 3.1 spec. */
const endpoints = createPublicEndpoints({ env: loadEnv(), db: {} as Db });
const spec = buildOpenApiSpec(endpoints, { searchCreditCost: 1 });
type Op = Record<string, unknown> & {
  parameters?: { name?: string; in?: string; $ref?: string }[];
  requestBody?: unknown;
  responses: Record<string, unknown>;
};
const op = (method: string, path: string) =>
  (spec.paths[path] as Record<string, Op> | undefined)?.[method.toLowerCase()];

describe("OpenAPI spec (PAPI-100)", () => {
  it("is OpenAPI 3.1 with the public server URL and the bearer key scheme", () => {
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.servers).toEqual([
      { url: OPENAPI_SERVER_URL, description: "Production" },
    ]);
    expect(OPENAPI_SERVER_URL).toBe("https://www.skoutai.io/api/public/v1");
    expect(spec.components.securitySchemes.apiKey).toMatchObject({
      type: "http",
      scheme: "bearer",
    });
    // F-6: test keys as Bearer, or any key signing the request.
    expect(spec.security).toEqual([{ apiKey: [] }, { signedRequest: [] }]);
    expect(spec.components.securitySchemes.signedRequest).toMatchObject({ type: "apiKey", in: "header", name: "Authorization" });
    expect(spec.components.securitySchemes.signedRequest.description).toContain("Skout-HMAC-SHA256");
  });

  it("documents every public endpoint, with its scope and default credit cost", () => {
    expect(endpoints.length).toBeGreaterThanOrEqual(16);
    for (const ep of endpoints) {
      const o = op(ep.method, openApiPath(ep.path));
      expect(o, `${ep.method} ${ep.path}`).toBeTruthy();
      expect(o!["x-scope"]).toBe(ep.scope);
      expect(typeof o!["x-credits-default"]).toBe("number");
      expect(o!.summary).toBeTruthy();
    }
  });

  it("has no docs entry for an endpoint that doesn't exist", () => {
    const real = new Set(
      endpoints.map((e) => `${e.method} ${openApiPath(e.path)}`),
    );
    expect(Object.keys(ENDPOINT_DOCS).filter((k) => !real.has(k))).toEqual([]);
  });

  it("uses path parameters, query parameters for GET and a body for POST", () => {
    const get = op("GET", "/people/{id}")!;
    expect(get.parameters).toContainEqual(
      expect.objectContaining({ name: "id", in: "path" }),
    );
    expect(get.requestBody).toBeUndefined();
    const search = op("POST", "/people/search")!;
    expect(search.requestBody).toBeTruthy();
    expect(search["x-credits-default"]).toBe(1);
    expect(search["x-credits-default-per-vendor-result"]).toBe(1);
    expect(op("POST", "/contacts/phone/find")!["x-credits-default"]).toBe(10);
    expect(op("GET", "/usage")!["x-credits-default"]).toBe(0);
  });

  it("asks for Idempotency-Key on billable POSTs only", () => {
    const has = (o: Op) =>
      (o.parameters ?? []).some(
        (p) => p.$ref === "#/components/parameters/IdempotencyKey",
      );
    expect(has(op("POST", "/contacts/email/find")!)).toBe(true);
    expect(has(op("GET", "/people/{id}")!)).toBe(false);
  });

  it("returns the async and create statuses, and the shared error shape with every code", () => {
    expect(op("POST", "/emails/verify/batch")!.responses["202"]).toBeTruthy();
    expect(op("POST", "/webhooks")!.responses["201"]).toBeTruthy();
    expect(op("POST", "/people/match")!.responses["402"]).toBeTruthy();
    expect(op("GET", "/usage")!.responses["402"]).toBeUndefined();
    const codes =
      spec.components.schemas.Error.properties.error.properties.code.enum;
    expect([...codes].sort()).toEqual(
      Object.keys(PUBLIC_API_ERROR_CODES).sort(),
    );
  });

  it("shows test-key sample data as the example, never a real-looking key", () => {
    const ex = (
      op("GET", "/people/{id}")!.responses["200"] as {
        content: { "application/json": { example?: { data: unknown } } };
      }
    ).content["application/json"].example;
    expect(ex?.data).toBeTruthy();
    expect(JSON.stringify(spec)).not.toMatch(
      /sk_(live|test)_[0-9a-f]{12}_[A-Za-z0-9]/,
    );
  });
});
