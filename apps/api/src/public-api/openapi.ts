import { zodToJsonSchema } from "zod-to-json-schema";
import { API_PRICE_OPERATIONS, type ApiPriceOperation } from "@skout/shared";
import { codeDefaultPrices } from "../services/api-pricing.service.js";
import { PUBLIC_API_SCOPES } from "../services/public-api-keys.service.js";
import {
  PUBLIC_API_DOCS_ERRORS_URL,
  PUBLIC_API_ERROR_CODES,
  type PublicApiErrorCode,
} from "./errors.js";
import type { PublicEndpoint } from "./pipeline.js";

/**
 * PAPI-100 (DOC-2): the OpenAPI 3.1 spec of the public API, generated from the same endpoint list the
 * server registers. The website renders its reference from this file only; hand-written reference
 * pages are not allowed. `pnpm --filter @skout/api openapi` writes openapi/v1.json.
 */

export const OPENAPI_SERVER_URL = "https://www.skoutai.io/api/public/v1";
export const OPENAPI_VERSION = "1.0.0";

type Tag =
  | "People"
  | "Companies"
  | "Contacts"
  | "Email verification"
  | "Scoring"
  | "Jobs"
  | "Usage"
  | "Webhooks";

interface EndpointDocs {
  tag: Tag;
  summary: string;
  description: string;
  /** Success status when it isn't 200. */
  status?: 201 | 202;
  /** For pricing that isn't one flat price per call. */
  pricing?: string;
}

/**
 * Words for every public endpoint, keyed "METHOD path". The spec test fails when an endpoint has no
 * entry here, so nothing ships undocumented.
 */
export const ENDPOINT_DOCS: Record<string, EndpointDocs> = {
  "POST /people/search": {
    tag: "People",
    summary: "Search people",
    description:
      "Find people by title, seniority, department, company, industry, keyword and location. Pages of up to 25; pass `cursor` from the previous page to continue.",
    pricing:
      "A page from Skout's index costs `search.index_page`. A page topped up from external sources also costs `search.vendor_result` per external person. An empty page, or the same search repeated within 24 hours, is free.",
  },
  "GET /people/{id}": {
    tag: "People",
    summary: "Get a person",
    description:
      "A person's profile by the `per_` id a search or match returned.",
  },
  "POST /people/match": {
    tag: "People",
    summary: "Match a person",
    description:
      "Find one person by LinkedIn profile URL, or by full name with company domain. Charged only when a person is found.",
  },
  "POST /companies/match": {
    tag: "Companies",
    summary: "Match a company",
    description:
      "Find a company by domain or name. Charged only when a company is found.",
  },
  "GET /companies/{id}": {
    tag: "Companies",
    summary: "Get a company",
    description: "A company's profile by the `com_` id a match returned.",
  },
  "GET /companies/{id}/jobs": {
    tag: "Companies",
    summary: "List a company's open jobs",
    description: "Open roles at a company, newest first.",
  },
  "POST /contacts/email/find": {
    tag: "Contacts",
    summary: "Find a work email",
    description:
      "Find a person's work email. Charged only when an email is found.",
  },
  "POST /contacts/phone/find": {
    tag: "Contacts",
    summary: "Find a phone number",
    description:
      "Find a person's phone number. Charged only when a number is found.",
  },
  "POST /emails/verify": {
    tag: "Email verification",
    summary: "Verify an email",
    description:
      "Check whether an address can receive mail. Limited by a daily quota.",
  },
  "POST /emails/verify/batch": {
    tag: "Email verification",
    summary: "Verify emails in bulk",
    description:
      "Verify up to 1,000 addresses as a background job. Returns `202` with a `job_id`; poll `GET /jobs/{id}` or subscribe to the `api.job.completed` webhook.",
    status: 202,
  },
  "POST /scores": {
    tag: "Scoring",
    summary: "Score leads",
    description:
      "Score people against your workspace's ideal customer profile.",
  },
  "GET /jobs/{id}": {
    tag: "Jobs",
    summary: "Get a job",
    description:
      "Status and results of a background job, such as a batch verification. Free.",
  },
  "GET /usage": {
    tag: "Usage",
    summary: "Get usage and balance",
    description:
      "Your credit balance, usage against quotas and caps, and the prices your workspace pays per operation. Free.",
  },
  "GET /webhooks": {
    tag: "Webhooks",
    summary: "List webhooks",
    description: "The webhook endpoints created with API keys. Free.",
  },
  "POST /webhooks": {
    tag: "Webhooks",
    summary: "Create a webhook",
    description:
      "Register an HTTPS endpoint for events. The signing secret is returned once, in this response. Free.",
    status: 201,
  },
  "DELETE /webhooks/{id}": {
    tag: "Webhooks",
    summary: "Delete a webhook",
    description: "Stop sending events to an endpoint. Free.",
  },
};

const TAG_DESCRIPTIONS: Record<Tag, string> = {
  People: "Search and look up people.",
  Companies: "Look up companies and their open jobs.",
  Contacts: "Find work emails and phone numbers.",
  "Email verification": "Check whether email addresses can receive mail.",
  Scoring: "Score leads against your ideal customer profile.",
  Jobs: "Background jobs started by batch endpoints.",
  Usage: "Your balance, quotas and prices.",
  Webhooks: "Endpoints that receive events.",
};

/** Fastify's /people/:id → OpenAPI's /people/{id}. */
export const openApiPath = (path: string) =>
  path.replace(/:([A-Za-z_]+)/g, "{$1}");
const pathParams = (path: string) =>
  [...path.matchAll(/:([A-Za-z_]+)/g)].map((m) => m[1]!);

type JsonSchema = Record<string, unknown> & {
  properties?: Record<string, JsonSchema>;
  required?: string[];
  type?: unknown;
  enum?: unknown[];
};

function toJsonSchema(schema: PublicEndpoint["input"]): JsonSchema {
  const json = zodToJsonSchema(schema, {
    target: "jsonSchema7",
    $refStrategy: "none",
    effectStrategy: "input",
  }) as JsonSchema;
  delete json.$schema;
  return json;
}

/** A plausible value for a schema, so each endpoint's fixture can be called for its example. */
function sample(s: JsonSchema | undefined): unknown {
  if (!s) return null;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  switch (type) {
    case "string":
      return s.format === "email"
        ? "ada@example.com"
        : s.format === "uri"
          ? "https://example.com/hook"
          : "example";
    case "integer":
    case "number":
      return typeof s.minimum === "number" ? s.minimum : 1;
    case "boolean":
      return true;
    case "array":
      return [sample(s.items as JsonSchema)];
    case "object":
      return Object.fromEntries(
        Object.entries(s.properties ?? {}).map(([k, v]) => [k, sample(v)]),
      );
    default:
      return null;
  }
}

function defaultCredits(
  ep: PublicEndpoint,
  prices: Record<ApiPriceOperation, number>,
): number {
  return ep.operation ? prices[ep.operation] : 0;
}

function errorResponses(
  ep: PublicEndpoint,
  hasPathParams: boolean,
  idempotent: boolean,
) {
  const codesBy = (status: number) =>
    (
      Object.entries(PUBLIC_API_ERROR_CODES) as [
        PublicApiErrorCode,
        { status: number },
      ][]
    )
      .filter(([, d]) => d.status === status)
      .map(([c]) => c);
  const statuses = [401, 403, 422, 429, 500, 503];
  if (ep.operation) statuses.push(402);
  if (hasPathParams) statuses.push(404);
  if (idempotent) statuses.push(409);
  const text: Record<number, string> = {
    401: "The API key is missing, wrong, revoked or expired.",
    402: "Not enough credits.",
    403: "The key can't do this (scope, IP allowlist, suspended key, add-on off).",
    404: "Nothing with that id.",
    409: "The Idempotency-Key was used with a different request.",
    422: "The request isn't valid.",
    429: "Rate limit, daily quota or credit cap reached. See `Retry-After`.",
    500: "Something went wrong on our side. Nothing was charged.",
    503: "A data source is temporarily unavailable. Nothing was charged.",
  };
  return Object.fromEntries(
    statuses
      .sort((a, b) => a - b)
      .map((s) => [
        String(s),
        {
          description: `${text[s]} Possible codes: ${codesBy(s)
            .map((c) => `\`${c}\``)
            .join(", ")}.`,
          headers: {
            "X-Request-Id": { $ref: "#/components/headers/X-Request-Id" },
          },
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/Error" },
            },
          },
        },
      ]),
  );
}

export interface BuildSpecOptions {
  /** SEARCH_CREDIT_COST, today's in-app search price; the default for search.index_page. */
  searchCreditCost: number;
}

/** Builds the OpenAPI 3.1 document. Throws when an endpoint has no entry in ENDPOINT_DOCS. */
export function buildOpenApiSpec(
  endpoints: PublicEndpoint[],
  opts: BuildSpecOptions,
) {
  const prices = codeDefaultPrices({ searchCreditCost: opts.searchCreditCost });
  const paths: Record<string, Record<string, unknown>> = {};

  for (const ep of endpoints) {
    const path = openApiPath(ep.path);
    const key = `${ep.method} ${path}`;
    const docs = ENDPOINT_DOCS[key];
    if (!docs)
      throw new Error(
        `No ENDPOINT_DOCS entry for ${key}; add one in openapi.ts`,
      );
    const input = toJsonSchema(ep.input);
    const params = pathParams(ep.path);
    const props = input.properties ?? {};
    const required = new Set(input.required ?? []);
    const idempotent =
      ep.idempotent ?? (ep.method === "POST" && ep.operation !== null);

    const parameters: Record<string, unknown>[] = params.map((p) => ({
      name: p,
      in: "path",
      required: true,
      schema: props[p] ?? { type: "string" },
    }));
    let requestBody: Record<string, unknown> | undefined;
    const bodyProps = Object.fromEntries(
      Object.entries(props).filter(([k]) => !params.includes(k)),
    );
    if (ep.method === "POST") {
      const body: JsonSchema = {
        ...input,
        properties: bodyProps,
        required: [...required].filter((r) => !params.includes(r)),
      };
      if (!body.required?.length) delete body.required;
      requestBody = {
        required: true,
        content: {
          "application/json": { schema: body, example: sample(body) },
        },
      };
    } else {
      for (const [name, schema] of Object.entries(bodyProps)) {
        parameters.push({
          name,
          in: "query",
          required: required.has(name),
          schema,
        });
      }
    }
    if (idempotent)
      parameters.push({ $ref: "#/components/parameters/IdempotencyKey" });

    let example: unknown;
    try {
      example = { data: ep.fixture(sample(input) as never) };
    } catch {
      example = undefined;
    }
    const credits = defaultCredits(ep, prices);
    const status = String(docs.status ?? 200);
    const priceNote =
      docs.pricing ??
      (ep.operation
        ? `Costs ${credits} credit${credits === 1 ? "" : "s"} by default (\`${ep.operation}\`).`
        : "Free.");

    paths[path] ??= {};
    paths[path]![ep.method.toLowerCase()] = {
      operationId: key
        .replace(/[^A-Za-z0-9]+(.)?/g, (_m, c: string | undefined) =>
          c ? c.toUpperCase() : "",
        )
        .replace(/^./, (c) => c.toLowerCase()),
      tags: [docs.tag],
      summary: docs.summary,
      description: [
        docs.description,
        `**Scope:** \`${ep.scope === "any" ? "any key" : ep.scope}\`.`,
        `**Credits:** ${priceNote} Your workspace's actual prices are in Settings → Developers and \`GET /usage\`. Test keys return sample data and never spend credits.`,
      ].join("\n\n"),
      "x-scope": ep.scope,
      "x-credits-default": credits,
      ...(ep.operation ? { "x-credits-operation": ep.operation } : {}),
      ...(ep.operation === "search.index_page"
        ? {
            "x-credits-default-per-vendor-result":
              prices["search.vendor_result"],
          }
        : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(requestBody ? { requestBody } : {}),
      responses: {
        [status]: {
          description:
            status === "202"
              ? "Accepted: the job is queued."
              : status === "201"
                ? "Created."
                : "OK.",
          headers: {
            "X-Request-Id": { $ref: "#/components/headers/X-Request-Id" },
            "X-Credits-Charged": {
              $ref: "#/components/headers/X-Credits-Charged",
            },
            "RateLimit-Limit": { $ref: "#/components/headers/RateLimit-Limit" },
            "RateLimit-Remaining": {
              $ref: "#/components/headers/RateLimit-Remaining",
            },
            "RateLimit-Reset": { $ref: "#/components/headers/RateLimit-Reset" },
          },
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["data"],
                properties: { data: {} },
              },
              ...(example ? { example } : {}),
            },
          },
        },
        ...errorResponses(ep, params.length > 0, idempotent),
      },
    };
  }

  const usedTags = new Set(
    Object.values(paths).flatMap((ops) =>
      Object.values(ops).map((o) => (o as { tags: Tag[] }).tags[0]!),
    ),
  );
  const integerHeader = (description: string) => ({
    description,
    schema: { type: "integer" },
  });

  return {
    openapi: "3.1.0",
    info: {
      title: "Skout API",
      version: OPENAPI_VERSION,
      description:
        "Use Skout's people and company data from your own systems. Every call is authenticated with an API key and paid for with your workspace's Data Credits. Create keys in Settings → Developers.",
      contact: { name: "Skout support", email: "Info@skoutai.io" },
      termsOfService: "https://www.skoutai.io/legal/api-terms",
    },
    servers: [{ url: OPENAPI_SERVER_URL, description: "Production" }],
    // Either: a signed request (live and test keys), or a test key as Bearer (the docs' "Try it").
    security: [{ apiKey: [] }, { signedRequest: [] }],
    tags: (Object.keys(TAG_DESCRIPTIONS) as Tag[])
      .filter((t) => usedTags.has(t))
      .map((name) => ({ name, description: TAG_DESCRIPTIONS[name] })),
    paths,
    components: {
      securitySchemes: {
        apiKey: {
          type: "http",
          scheme: "bearer",
          description:
            "Test keys only: `Authorization: Bearer sk_test_…` (sample data, free). Live keys are never sent; they sign each request (signedRequest).",
        },
        signedRequest: {
          type: "apiKey",
          in: "header",
          name: "Authorization",
          description: [
            "Live keys (and, if you like, test keys) sign each request instead of sending the key, so a captured request is useless to anyone else.",
            "",
            "`Authorization: Skout-HMAC-SHA256 key=sk_live_<prefix>, ts=<unix seconds>, nonce=<16-64 letters, digits, - or _>, sig=<hex>`",
            "`X-Skout-Content-SHA256: <hex SHA-256 of the body; of an empty string when there is none>`",
            "",
            "`sig` is the hex HMAC-SHA256, keyed with the full API key, of these six lines joined by a newline (`\\n`):",
            "`SKOUT-HMAC-SHA256`, the method in capitals, the path and query exactly as sent, `ts`, `nonce` and the body hash.",
            "`ts` must be within 5 minutes of Skout's clock, and each nonce works once.",
          ].join("\n"),
        },
      },
      parameters: {
        IdempotencyKey: {
          name: "Idempotency-Key",
          in: "header",
          required: true,
          description:
            "A unique value per operation (e.g. a UUID). Retrying with the same key returns the first response and never charges twice. Kept for 24 hours.",
          schema: { type: "string", minLength: 1, maxLength: 255 },
        },
      },
      headers: {
        "X-Request-Id": {
          description: "Quote this to support.",
          schema: { type: "string" },
        },
        "X-Credits-Charged": integerHeader("Credits this request spent."),
        "RateLimit-Limit": integerHeader(
          "Requests allowed in the current window.",
        ),
        "RateLimit-Remaining": integerHeader(
          "Requests left in the current window.",
        ),
        "RateLimit-Reset": integerHeader("Seconds until the window resets."),
      },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["type", "code", "message", "request_id", "doc_url"],
              properties: {
                type: {
                  type: "string",
                  enum: [
                    ...new Set(
                      Object.values(PUBLIC_API_ERROR_CODES).map((d) => d.type),
                    ),
                  ],
                },
                code: {
                  type: "string",
                  enum: Object.keys(PUBLIC_API_ERROR_CODES),
                },
                message: { type: "string" },
                request_id: {
                  type: "string",
                  example: "req_0f8fad5bd9cb469fa16570867728950e",
                },
                doc_url: {
                  type: "string",
                  format: "uri",
                  example: `${PUBLIC_API_DOCS_ERRORS_URL}#insufficient_credits`,
                },
              },
            },
          },
        },
      },
    },
    "x-scopes": [...PUBLIC_API_SCOPES],
    /** Every error code with its HTTP status and type, for the docs' Errors page (one anchor per code). */
    "x-error-codes": PUBLIC_API_ERROR_CODES,
    "x-price-operations": Object.fromEntries(
      API_PRICE_OPERATIONS.map((op) => [op, prices[op]]),
    ),
  };
}
