/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: companies, enrichment_identities, and company_job_roles (owned by
 *     apps/crm), test setup only: inserts captured companies, LinkedIn identities and jobs for
 *     workspace A/B isolation assertions, deleted with the workspaces afterwards.
 *   - Owning service: apps/crm
 *   - Reason: PAPI-111 cross-workspace isolation suite; the public API reads these CRM captures
 *     through apps/api test fixtures and must prove tenant filters against the real read paths.
 *   - Review date: 2026-12-01
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createDb, postCreditTransaction, schema } from "@skout/db";
import type { EnrichmentEngine } from "@skout/pal";
import type {
  IcpConfig,
  ScoreInput,
  ScoreResult,
} from "../services/enrichment/ai-client.js";
import { loadEnv } from "../config/env.js";
import { registerPublicApiAuth } from "../plugins/public-api-auth.js";
import { createMemoryFailedAuthLimiter } from "../lib/failed-auth-limiter.js";
import { createMemoryQuotaStore } from "../lib/api-quota.js";
import { ApiPricingService } from "../services/api-pricing.service.js";
import { createPublicApiKey } from "../services/public-api-keys.service.js";
import { availableCredits } from "../services/api-credits.service.js";
import { recordChargedDatum } from "../services/api-datum-cache.service.js";
import type { EmailIntelVerifyResult } from "../services/email-intel.service.js";
import { publicApiPlugin } from "./plugin.js";
import { createPublicEndpoints } from "./index.js";
import { createPublicIdCodec } from "./ids.js";
import { PUBLIC_API_SCOPE_MAP, scopeKey } from "./scopes.js";
import {
  createEmailFindEndpoint,
  createPhoneFindEndpoint,
} from "./endpoints/contacts.js";
import {
  createVerifyEmailBatchEndpoint,
  createVerifyEmailEndpoint,
} from "./endpoints/emails.js";
import { createScoresEndpoint } from "./endpoints/scores.js";
import { TEST_IP_ALLOWLIST, signLiveRequests } from "../test/sign-live-requests.js";

const osGet = vi.fn();
const osSearch = vi.fn();
vi.mock("@skout/opensearch", async (orig) => ({
  ...(await orig<typeof import("@skout/opensearch")>()),
  getProspectById: (...args: unknown[]) => osGet(...args),
  searchProspects: (...args: unknown[]) => osSearch(...args),
}));

/** PAPI-111: every public endpoint has an explicit cross-workspace isolation case. */
const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
const PEPPER = randomBytes(32).toString("base64");
const codec = createPublicIdCodec(PEPPER);
const ALL_SCOPES = [
  "search:read",
  "people:read",
  "companies:read",
  "contacts:reveal",
  "email:verify",
  "jobs:read",
  "scores:write",
  "usage:read",
  "webhooks:manage",
] as const;

const ISOLATION_CASES = [
  { key: "POST /people/search", method: "POST", path: "/people/search" },
  { key: "GET /people/:id", method: "GET", path: "/people/:id" },
  { key: "POST /people/match", method: "POST", path: "/people/match" },
  { key: "POST /companies/match", method: "POST", path: "/companies/match" },
  { key: "GET /companies/:id", method: "GET", path: "/companies/:id" },
  {
    key: "GET /companies/:id/jobs",
    method: "GET",
    path: "/companies/:id/jobs",
  },
  {
    key: "POST /contacts/email/find",
    method: "POST",
    path: "/contacts/email/find",
  },
  {
    key: "POST /contacts/phone/find",
    method: "POST",
    path: "/contacts/phone/find",
  },
  { key: "POST /emails/verify", method: "POST", path: "/emails/verify" },
  {
    key: "POST /emails/verify/batch",
    method: "POST",
    path: "/emails/verify/batch",
  },
  { key: "POST /scores", method: "POST", path: "/scores" },
  { key: "GET /jobs/:id", method: "GET", path: "/jobs/:id" },
  { key: "GET /usage", method: "GET", path: "/usage" },
  { key: "GET /webhooks", method: "GET", path: "/webhooks" },
  { key: "POST /webhooks", method: "POST", path: "/webhooks" },
  { key: "DELETE /webhooks/:id", method: "DELETE", path: "/webhooks/:id" },
] as const;

maybe("PAPI-111 public API tenant isolation suite", () => {
  const { db, sql } = createDb(url as string);
  let app: FastifyInstance;
  let a = { ws: "", key: "", keyId: "" };
  let b = { ws: "", key: "", keyId: "" };
  const users: string[] = [];
  let bJobId = "";
  let bWebhookId = "";
  let bPersonId = "";
  let bCompanyWsId = "";
  let bProspectId = "";

  async function workspace(name: string) {
    const ws = randomUUID();
    await db
      .insert(schema.workspaces)
      .values({ id: ws, name, slug: `${name}-${ws}` });
    const [user] = await db
      .insert(schema.users)
      .values({ email: `${name}-${ws.slice(0, 8)}@test.com`, isActive: true })
      .returning();
    users.push(user!.id);
    await db
      .insert(schema.workspaceMembers)
      .values({ workspaceId: ws, userId: user!.id, role: "owner" });
    await db
      .insert(schema.workspaceApiSettings)
      .values({ workspaceId: ws, addonEnabled: true });
    await postCreditTransaction(db, {
      workspaceId: ws,
      amount: 100,
      kind: "purchase",
      action: "test",
    });
    const live = await createPublicApiKey(
      db,
      { pepper: PEPPER, maxActiveKeys: 10 },
      { workspaceId: ws, userId: user!.id },
      { ipAllowlist: TEST_IP_ALLOWLIST, name: name, type: "live", scopes: [...ALL_SCOPES] },
    );
    return { ws, key: live.key, keyId: live.id };
  }

  const inject = (
    method: "GET" | "POST" | "DELETE",
    key: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ) =>
    app.inject({
      method,
      url: `/api/public/v1${path}`,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method === "POST"
          ? { "idempotency-key": randomUUID(), ...extraHeaders }
          : extraHeaders),
      },
      payload: body !== undefined ? JSON.stringify(body) : undefined,
    });

  beforeAll(async () => {
    a = await workspace("papi111-a");
    b = await workspace("papi111-b");

    bPersonId = randomBytes(32).toString("hex");
    bProspectId = randomBytes(32).toString("hex");
    await recordChargedDatum(db, b.ws, `person:${bPersonId}`, "person", {
      id: codec.encode("person", bPersonId),
      full_name: "Workspace B Person",
      title: "B CTO",
      seniority: "c_level",
      department: null,
      headline: null,
      company: {
        id: codec.encode("company", "domain:b-secret.test"),
        name: "B Secret Co",
        domain: "b-secret.test",
        industry: null,
        employee_count: null,
      },
      location: { country: "IN", state: null, city: "Pune" },
      linkedin_url: "https://linkedin.com/in/b-secret",
    });

    const emailProspectId = bProspectId;
    await recordChargedDatum(db, b.ws, `person:${emailProspectId}`, "email", {
      person: {
        id: codec.encode("person", emailProspectId),
        full_name: "B Revealed Person",
        company_domain: "b-secret.test",
      },
      email: "revealed@b-secret.test",
      status: "valid",
      provenance: {
        source_class: "external",
        retrieved_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      },
    });
    await recordChargedDatum(db, b.ws, `person:${emailProspectId}`, "phone", {
      person: {
        id: codec.encode("person", emailProspectId),
        full_name: "B Revealed Person",
        company_domain: "b-secret.test",
      },
      phone: "+91 9999999999",
      type: "mobile",
      provenance: {
        source_class: "external",
        retrieved_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      },
    });

    const searchInput = { job_title: "B Search Secret", limit: 1 };
    const canonical = JSON.stringify(
      Object.keys(searchInput)
        .sort()
        .filter((k) => k !== "limit")
        .map((k) => [k, (searchInput as Record<string, unknown>)[k]]),
    );
    const searchHash = createHash("sha256")
      .update(`${canonical}|${searchInput.limit}`)
      .digest("hex")
      .slice(0, 24);
    await recordChargedDatum(
      db,
      b.ws,
      `search:${searchHash}:1`,
      "search_page",
      {
        people: [
          {
            id: codec.encode("person", bPersonId),
            full_name: "B Search Secret",
            title: "B CTO",
            seniority: null,
            company: {
              id: "com_b_secret",
              name: "B Secret",
              domain: "b-secret.test",
              industry: null,
              employee_count: null,
            },
            location: { country: "IN", city: "Pune" },
            linkedin_url: null,
            data_origin: "skout_index",
          },
        ],
        has_more: false,
        next_cursor: null,
      },
    );

    const [bCompany] = await db
      .insert(schema.companies)
      .values({ workspaceId: b.ws, name: "B Captured Co", domain: null })
      .returning();
    bCompanyWsId = bCompany!.id;
    await db.insert(schema.enrichmentIdentities).values({
      workspaceId: b.ws,
      entityType: "company",
      canonicalKey: "company:b-captured-co",
      entityId: bCompanyWsId,
    });
    await db.insert(schema.companyJobRoles).values({
      workspaceId: b.ws,
      companyId: bCompanyWsId,
      jobKey: `text:${randomUUID()}`,
      title: "B Only Role",
    });

    const [job] = await db
      .insert(schema.apiJobs)
      .values({
        workspaceId: b.ws,
        apiKeyId: b.keyId,
        requestId: randomUUID(),
        operation: "emails.verify",
        status: "completed",
        totalItems: 1,
        processedItems: 1,
        succeededItems: 1,
        failedItems: 0,
        results: [{ email: "b-secret@example.com", status: "valid" }],
        finishedAt: new Date(),
        resultsExpireAt: new Date(Date.now() + 7 * 86_400_000),
      })
      .returning();
    bJobId = job!.id;

    const [bWebhook] = await db
      .insert(schema.webhookEndpoints)
      .values({
        workspaceId: b.ws,
        url: "https://hooks.isolation.test/b-secret",
        secret: randomBytes(32).toString("hex"),
        eventTypes: ["credits.low"],
        source: "public_api",
      })
      .returning();
    bWebhookId = bWebhook!.id;

    app = Fastify({ genReqId: () => randomUUID() });
    app.decorate("config", {
      API_KEY_PEPPER: PEPPER,
      PUBLIC_API_MAX_ACTIVE_KEYS: 10,
    } as never);
    app.decorate("db", db);
    app.decorate("publicKeyCache", null);
    registerPublicApiAuth(app, {
      limiter: createMemoryFailedAuthLimiter({
        perMinute: 1000,
        blockMinutes: 15,
      }),
    });
    signLiveRequests(app);

    const envForEndpoints = {
      ...loadEnv(),
      OPENSEARCH_URL: "https://os.test",
    } as never;
    const registered = createPublicEndpoints({ env: envForEndpoints, db });
    const endpoints = registered.map((endpoint) => {
      if (
        scopeKey(endpoint.method, endpoint.path) === "POST /contacts/email/find"
      ) {
        return createEmailFindEndpoint({
          env: envForEndpoints,
          db,
          resolveEngine: async (ws) =>
            ({
              enrich: async () =>
                ws === b.ws
                  ? {
                      prospectId: bProspectId,
                      results: [
                        {
                          field: "email",
                          value: "revealed@b-secret.test",
                          valueJson: "revealed@b-secret.test",
                          isPrimary: true,
                        },
                        {
                          field: "email_status",
                          value: "valid",
                          valueJson: "valid",
                        },
                      ],
                      attempts: [],
                      creditsUsed: 1,
                    }
                  : {
                      prospectId: bProspectId,
                      results: [],
                      attempts: [
                        {
                          order: 1,
                          provider: "cognism",
                          operation: "fetchPhone",
                          status: "miss",
                          latencyMs: 1,
                          credentialSource: "platform",
                        },
                      ],
                      creditsUsed: 0,
                    },
            }) as unknown as EnrichmentEngine,
        }) as never;
      }
      if (
        scopeKey(endpoint.method, endpoint.path) === "POST /contacts/phone/find"
      ) {
        return createPhoneFindEndpoint({
          env: envForEndpoints,
          db,
          resolveEngine: async (ws) =>
            ({
              enrich: async () =>
                ws === b.ws
                  ? {
                      prospectId: bProspectId,
                      results: [
                        {
                          field: "phone",
                          value: "+91 9999999999",
                          valueJson: { mobile: "+91 9999999999" },
                          isPrimary: true,
                        },
                      ],
                      attempts: [],
                      creditsUsed: 10,
                    }
                  : {
                      prospectId: bProspectId,
                      results: [],
                      attempts: [
                        {
                          order: 1,
                          provider: "cognism",
                          operation: "fetchPhone",
                          status: "miss",
                          latencyMs: 1,
                          credentialSource: "platform",
                        },
                      ],
                      creditsUsed: 0,
                    },
            }) as unknown as EnrichmentEngine,
        }) as never;
      }
      if (scopeKey(endpoint.method, endpoint.path) === "POST /emails/verify") {
        return createVerifyEmailEndpoint({
          env: envForEndpoints,
          db,
          verify: async (email): Promise<EmailIntelVerifyResult> => ({
            success: true,
            email,
            domain: email.split("@")[1] ?? "",
            disposable: false,
            verificationStatus: { status: "VERIFIED" },
          }),
        }) as never;
      }
      if (
        scopeKey(endpoint.method, endpoint.path) === "POST /emails/verify/batch"
      ) {
        return createVerifyEmailBatchEndpoint({
          env: envForEndpoints,
          db,
          verify: async (email): Promise<EmailIntelVerifyResult> => ({
            success: true,
            email,
            domain: email.split("@")[1] ?? "",
            disposable: false,
            verificationStatus: { status: "VERIFIED" },
          }),
          enqueue: async () => undefined,
        }) as never;
      }
      if (scopeKey(endpoint.method, endpoint.path) === "POST /scores") {
        return createScoresEndpoint({
          env: envForEndpoints,
          db,
          loadIcp: async (): Promise<IcpConfig> => ({
            industries: ["Software"],
          }),
          score: async (input: ScoreInput): Promise<ScoreResult> => ({
            prospectId: input.prospectId,
            icpScore: 80,
            icpBand: "strong",
            intentScore: 60,
            painPoints: [],
            painPointsRationale: null,
            outreachReadiness: "warm",
            reasoning: "Mocked isolation score",
            source: "rules",
  coverage: 1,
  lowConfidence: false,
            dimensions: {},
          }),
        }) as never;
      }
      return endpoint;
    });

    await app.register(publicApiPlugin, {
      prefix: "/api/public/v1",
      deps: {
        db,
        pricing: new ApiPricingService(db, {
          INTERNAL_WORKSPACE_ID: randomUUID(),
          searchCreditCost: 1,
        }),
        quotas: createMemoryQuotaStore(),
        limitDefaults: { verifyDailyQuota: 5000, searchDailyQuota: 10000 },
        enabled: true,
        ids: codec,
      },
      endpoints,
    });
    await app.ready();
  }, 60000);

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ data: { total: 0, profiles: [] } }), {
            status: 200,
          }),
      ),
    );
    osGet.mockReset();
    osGet.mockImplementation(async (_config: unknown, id: string) =>
      id === bProspectId
        ? {
            prospectId: bProspectId,
            companyId: "b-company",
            fullName: "B Revealed Person",
            companyDomain: "b-secret.test",
            companyName: "B Secret Co",
            email: "revealed@b-secret.test",
          }
        : null,
    );
    osSearch.mockReset();
    osSearch.mockResolvedValue({
      hits: [
        {
          prospectId: randomUUID(),
          fullName: "A Indexed Person",
          title: "A Engineer",
          companyId: randomUUID(),
          companyName: "A Co",
          companyDomain: "a.test",
          industry: "Software",
          country: "US",
          city: "Austin",
          dataSource: "index",
        },
      ],
      total: 1,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await app?.close();
    for (const ws of [a.ws, b.ws])
      await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    for (const userId of users)
      await db.delete(schema.users).where(eq(schema.users.id, userId));
    await sql.end();
  });

  it("has exactly one isolation case for every registered public endpoint", () => {
    const registered = createPublicEndpoints({
      env: { ...loadEnv(), OPENSEARCH_URL: "https://os.test" } as never,
      db,
    })
      .map((endpoint) => scopeKey(endpoint.method, endpoint.path))
      .sort();
    const cases = ISOLATION_CASES.map((item) => item.key).sort();
    expect(registered).toEqual(cases);
    expect(Object.keys(PUBLIC_API_SCOPE_MAP).sort()).toEqual(cases);
  });

  it("A cannot read B data or B's cache, and balances remain exact", async () => {
    const bBefore = await availableCredits(db, b.ws);
    const bPersonPublicId = codec.encode("person", bPersonId);
    const bCompanyPublicId = codec.encode("company", `ws:${bCompanyWsId}`);
    const bJobPublicId = codec.encode("job", bJobId);

    const byKey = new Map<string, Awaited<ReturnType<typeof inject>>>();
    byKey.set(
      "POST /people/search",
      await inject("POST", a.key, "/people/search", {
        job_title: "B Search Secret",
        limit: 1,
      }),
    );
    byKey.set(
      "GET /people/:id",
      await inject(
        "GET",
        a.key,
        `/people/${encodeURIComponent(bPersonPublicId)}`,
      ),
    );
    byKey.set(
      "POST /people/match",
      await inject("POST", a.key, "/people/match", {
        full_name: "Workspace B Person",
        company_domain: "b-secret.test",
      }),
    );
    byKey.set(
      "POST /companies/match",
      await inject("POST", a.key, "/companies/match", {
        linkedin_url: "https://linkedin.com/company/b-captured-co",
      }),
    );
    byKey.set(
      "GET /companies/:id",
      await inject(
        "GET",
        a.key,
        `/companies/${encodeURIComponent(bCompanyPublicId)}`,
      ),
    );
    byKey.set(
      "GET /companies/:id/jobs",
      await inject(
        "GET",
        a.key,
        `/companies/${encodeURIComponent(bCompanyPublicId)}/jobs`,
      ),
    );
    byKey.set(
      "POST /contacts/email/find",
      await inject("POST", a.key, "/contacts/email/find", {
        person_id: codec.encode("person", bProspectId),
      }),
    );
    byKey.set(
      "POST /contacts/phone/find",
      await inject("POST", a.key, "/contacts/phone/find", {
        person_id: codec.encode("person", bProspectId),
      }),
    );
    byKey.set(
      "POST /emails/verify",
      await inject("POST", a.key, "/emails/verify", {
        email: "isolation@a.test",
      }),
    );
    byKey.set(
      "POST /emails/verify/batch",
      await inject("POST", a.key, "/emails/verify/batch", {
        emails: ["isolation@a.test"],
      }),
    );
    byKey.set(
      "POST /scores",
      await inject("POST", a.key, "/scores", {
        records: [{ ref: "a", title: "CTO", industry: "Software" }],
      }),
    );
    byKey.set(
      "GET /jobs/:id",
      await inject("GET", a.key, `/jobs/${encodeURIComponent(bJobPublicId)}`),
    );
    byKey.set("GET /usage", await inject("GET", a.key, "/usage"));
    byKey.set("GET /webhooks", await inject("GET", a.key, "/webhooks"));
    byKey.set(
      "POST /webhooks",
      await inject("POST", a.key, "/webhooks", {
        url: "https://hooks.isolation.test/a-only",
        events: ["credits.low"],
      }),
    );
    byKey.set(
      "DELETE /webhooks/:id",
      await inject(
        "DELETE",
        a.key,
        `/webhooks/${codec.encode("webhook", bWebhookId)}`,
      ),
    );

    expect([...byKey.keys()].sort()).toEqual(
      ISOLATION_CASES.map((item) => item.key).sort(),
    );
    expect(byKey.get("POST /people/search")!.statusCode).toBe(200);
    expect(
      byKey
        .get("POST /people/search")!
        .json()
        .data.people.map((p: { full_name: string }) => p.full_name),
    ).not.toContain("B Search Secret");
    expect(byKey.get("POST /people/search")!.headers["x-credits-charged"]).toBe(
      "1",
    );

    for (const key of [
      "GET /people/:id",
      "POST /people/match",
      "POST /companies/match",
      "GET /companies/:id",
      "GET /companies/:id/jobs",
      "POST /contacts/email/find",
      "POST /contacts/phone/find",
      "GET /jobs/:id",
      "DELETE /webhooks/:id",
    ]) {
      expect(byKey.get(key)!.statusCode, key).toBe(404);
    }

    expect(byKey.get("POST /emails/verify")!.statusCode).toBe(200);
    expect(byKey.get("POST /emails/verify/batch")!.statusCode).toBe(202);
    expect(byKey.get("POST /scores")!.statusCode).toBe(200);
    expect(byKey.get("GET /usage")!.statusCode).toBe(200);
    // Scoring charges only for a live AI call (none without an AI key), so take what /scores charged.
    const scoreCharged = Number(byKey.get("POST /scores")!.headers["x-credits-charged"] ?? 0);
    const expectedBalance = 99 - scoreCharged;
    expect(byKey.get("GET /usage")!.json().data.credits.balance).toBe(expectedBalance);
    expect(byKey.get("GET /webhooks")!.statusCode).toBe(200);
    expect(JSON.stringify(byKey.get("GET /webhooks")!.json())).not.toContain(
      "b-secret",
    );
    expect(byKey.get("POST /webhooks")!.statusCode).toBe(201);

    expect(await availableCredits(db, a.ws)).toMatchObject({
      balance: expectedBalance,
      held: 0,
      available: expectedBalance,
    });
    expect(await availableCredits(db, b.ws)).toMatchObject({
      balance: bBefore.balance,
      held: bBefore.held,
      available: bBefore.available,
    });
  });

  it("lets workspace B match and read its own seeded captured company", async () => {
    const matched = await inject("POST", b.key, "/companies/match", {
      linkedin_url: "https://www.linkedin.com/company/b-captured-co/about/",
    });
    expect(matched.statusCode).toBe(200);
    expect(matched.json().data.name).toBe("B Captured Co");

    const bCompanyPublicId = codec.encode("company", `ws:${bCompanyWsId}`);
    const read = await inject(
      "GET",
      b.key,
      `/companies/${encodeURIComponent(bCompanyPublicId)}`,
    );
    expect(read.statusCode).toBe(200);
    expect(read.json().data.name).toBe("B Captured Co");
  });

  it("shares no Idempotency-Key response or balance across workspaces", async () => {
    // Idempotency-Key only applies to billable POSTs (CONV-2), so this can't be a webhook call.
    const bBefore = await availableCredits(db, b.ws);
    const headers = { "idempotency-key": randomUUID() };
    const body = { emails: ["same-key@isolation.test"] };
    const send = (key: string) =>
      inject("POST", key, "/emails/verify/batch", body, headers);

    const forA = await send(a.key);
    expect(forA.statusCode).toBe(202);
    expect(await availableCredits(db, b.ws)).toEqual(bBefore);

    const aAfter = await availableCredits(db, a.ws);
    const forB = await send(b.key);
    expect(forB.statusCode).toBe(202);
    expect(forB.headers["idempotent-replayed"]).toBeUndefined();
    expect(forB.json().data.job_id).not.toBe(forA.json().data.job_id);
    expect(await availableCredits(db, a.ws)).toEqual(aAfter);

    // A retry replays the caller's own saved response, never the other workspace's, for free.
    const bAfter = await availableCredits(db, b.ws);
    for (const [key, first] of [
      [a.key, forA],
      [b.key, forB],
    ] as const) {
      const retry = await send(key);
      expect(retry.statusCode).toBe(202);
      expect(retry.headers["idempotent-replayed"]).toBe("true");
      expect(retry.json().data.job_id).toBe(first.json().data.job_id);
    }
    expect(await availableCredits(db, a.ws)).toEqual(aAfter);
    expect(await availableCredits(db, b.ws)).toEqual(bAfter);
  });

  it("rejects workspace_id and never includes it in public data", async () => {
    expect(
      (await inject("GET", b.key, `/usage?workspace_id=${a.ws}`)).statusCode,
    ).toBe(422);
    expect(
      (
        await inject("POST", b.key, "/people/match", {
          full_name: "Any Person",
          company_domain: "b-secret.test",
          workspace_id: a.ws,
        })
      ).statusCode,
    ).toBe(422);
  });
});
