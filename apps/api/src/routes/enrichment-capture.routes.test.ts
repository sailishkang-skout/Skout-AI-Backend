/**
 * §5.2 / §7.1 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) — see
 * docs/adr/0003-read-model-exceptions.md. ENR-02 test fixtures assert capture → CRM state.
 *   - Tables touched directly: contacts, companies (both owned by apps/crm)
 *     - read only
 *   - Owning service: apps/crm (test fixtures require direct access for assertions)
 *   - Reason: integration tests validate that a capture resolves to one CRM record per
 *     canonical LinkedIn identity, end to end.
 *   - Review date: revisit once apps/crm's internal API surface fully shipped (Wave 2)
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Records which captured people each capture sends to Search & Discover, without a search index.
const indexed = vi.hoisted(() => ({ calls: [] as Array<{ workspaceId: string; prospectIds: string[] }> }));
vi.mock("../services/enrichment/capture-search-index.js", async (orig) => ({
  ...(await orig<typeof import("../services/enrichment/capture-search-index.js")>()),
  indexCapturesForSearch: async (_db: unknown, _env: unknown, workspaceId: string, prospectIds: string[]) => {
    indexed.calls.push({ workspaceId, prospectIds });
  },
}));
const indexedSince = (from: number) => indexed.calls.slice(from).flatMap((call) => call.prospectIds);

import { runAutoCapturePass, startAutoCapture } from "../services/enrichment/capture-auto.service.js";
import { recoverStaleCaptureJobs } from "../services/enrichment/capture-queue.service.js";
import { schema } from "@skout/db";
import { and, eq, isNull, like } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";
import { buildTestAuth, buildTestAuthEnv, grantSystemMemberRole } from "@skout/auth";
import type { FastifyInstance } from "fastify";

const WORKSPACE = randomUUID();
const OTHER_WORKSPACE = randomUUID();
const OWNER_ID = randomUUID();
const MEMBER_ID = randomUUID();
const OUTSIDER_ID = randomUUID();

let app: FastifyInstance;
let owner: Record<string, string>;
let member: Record<string, string>;
let outsider: Record<string, string>;

async function provisionUser(workspaceId: string, userId: string, role: "owner" | "member") {
  const db = app.db!;
  const email = `capture-test-${userId}@example.com`;
  await db.insert(schema.users).values({ id: userId, email, fullName: "Capture Test User", status: "active" }).onConflictDoNothing();
  await db.insert(schema.workspaceMembers).values({ workspaceId, userId, role }).onConflictDoNothing();
  if (!(await grantSystemMemberRole(db, workspaceId, userId, role))) {
    throw new Error("System roles are not seeded; run the RBAC backfill before tests");
  }
  const auth = buildTestAuth({ workspaceId, userId, email, role });
  return { "x-workspace-id": workspaceId, "content-type": "application/json", Authorization: auth.bearer };
}

beforeAll(async () => {
  app = await buildApp({ ...loadEnv(), LOG_LEVEL: "fatal" as const, ...buildTestAuthEnv() });
  const db = app.db;
  if (!db) throw new Error("database_unavailable");
  for (const id of [WORKSPACE, OTHER_WORKSPACE]) {
    await db.insert(schema.workspaces).values({ id, name: "Capture test", slug: `capture-test-${id}` });
  }
  // Keep the seeded owner role aligned with the enrichment verbs, as the RBAC backfill does.
  const [ownerRole] = await db
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(and(eq(schema.roles.key, "owner"), isNull(schema.roles.workspaceId)))
    .limit(1);
  const permissions = await db
    .select({ key: schema.permissions.key })
    .from(schema.permissions)
    .where(like(schema.permissions.key, "enrichment:%"));
  for (const permission of permissions) {
    await db.insert(schema.rolePermissions).values({ roleId: ownerRole!.id, permissionKey: permission.key }).onConflictDoNothing();
  }
  owner = await provisionUser(WORKSPACE, OWNER_ID, "owner");
  member = await provisionUser(WORKSPACE, MEMBER_ID, "member");
  outsider = await provisionUser(OTHER_WORKSPACE, OUTSIDER_ID, "owner");
}, 60000);

afterAll(async () => {
  if (app?.db) {
    await app.db.delete(schema.workspaces).where(eq(schema.workspaces.id, WORKSPACE)).catch(() => undefined);
    await app.db.delete(schema.workspaces).where(eq(schema.workspaces.id, OTHER_WORKSPACE)).catch(() => undefined);
  }
  await app?.close();
});

const post = (url: string, payload: unknown, headers = owner) =>
  app.inject({ method: "POST", url: `/api/v1${url}`, headers, payload: payload as object });
const get = (url: string, headers = owner) => app.inject({ method: "GET", url: `/api/v1${url}`, headers });
const setCapture = (payload: unknown, headers = owner) =>
  app.inject({ method: "PUT", url: "/api/v1/enrichment/capture/settings", headers, payload: payload as object });

const SALES_URL = "https://www.linkedin.com/sales/search/people?query=(filters:List())";

function salesLead(index: number, overrides: Record<string, unknown> = {}) {
  const leadUrl = `https://www.linkedin.com/sales/lead/lead${index},NAME_SEARCH,x`;
  return {
    publicId: `sales-lead:lead${index}`,
    sourceUrl: leadUrl,
    fullName: `Visible lead ${index}`,
    headline: "HR associate at Blinkit",
    currentCompanies: [{ name: "Blinkit", title: "HR associate", companyPublicId: "80918929" }],
    relationshipContext: { salesNavigatorLeadUrl: leadUrl },
    ...overrides,
  };
}

const salesPayload = (count: number, extra: Record<string, unknown> = {}) => ({
  sourceUrl: SALES_URL,
  pagesRead: 8,
  filters: ["current company: Blinkit (included)", "function: Human Resources (included)"],
  peopleProfiles: Array.from({ length: count }, (_, index) => salesLead(index)),
  ...extra,
});

async function contactCount(workspaceId = WORKSPACE) {
  const rows = await app.db!
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(and(eq(schema.contacts.workspaceId, workspaceId), isNull(schema.contacts.deletedAt)));
  return rows.length;
}

describe("ENR-02 capture ingest", () => {
  it("requires authentication and the capture permission", async () => {
    const anonymous = await app.inject({ method: "POST", url: "/api/v1/enrichment/ingest/sales-search", payload: salesPayload(1) });
    expect(anonymous.statusCode).toBe(401);
    const settings = await setCapture({ enabled: false }, member);
    expect(settings.statusCode).toBe(403);
  });

  it("accepts the eight-page, 183-lead Sales search and records a terminal run", async () => {
    const indexedBefore = indexed.calls.length;
    const res = await post("/enrichment/ingest/sales-search", salesPayload(183));
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.run).toMatchObject({ kind: "sales_search", status: "completed", terminal: true, pagesRead: 8, leadsReceived: 183, leadsCreated: 183 });
    expect(body.run.completedAt).toBeTruthy();
    expect(body).not.toHaveProperty("prospectIds");
    expect(await contactCount()).toBe(183);
    // Every saved lead is offered to Search & Discover.
    expect(new Set(indexedSince(indexedBefore)).size).toBe(183);
  });

  it("merges a repeated department search by identity instead of adding duplicate people", async () => {
    const res = await post("/enrichment/ingest/sales-search", salesPayload(183));
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ created: 0, merged: 183 });
    expect(await contactCount()).toBe(183);
  });

  it("enforces the 25-page and 250-lead caps", async () => {
    expect((await post("/enrichment/ingest/sales-search", salesPayload(251))).statusCode).toBe(422);
    expect((await post("/enrichment/ingest/sales-search", salesPayload(1, { pagesRead: 26 }))).statusCode).toBe(422);

    const started = await post("/enrichment/capture/runs", { kind: "sales_search", sourceUrl: SALES_URL, clientRunId: `caps-${randomUUID()}` });
    expect(started.statusCode).toBe(201);
    const runId = started.json().run.id as string;
    const batch = (count: number, pagesRead: number) =>
      post("/enrichment/ingest/sales-search", { ...salesPayload(count, { pagesRead }), runId });
    expect((await batch(150, 21)).statusCode).toBe(201);
    const overLeads = await batch(101, 1);
    expect(overLeads.statusCode).toBe(422);
    expect(overLeads.json().code).toBe("lead_cap_exceeded");
    const overPages = await batch(10, 5);  // 21 + 5 > 25
    expect(overPages.statusCode).toBe(422);
    expect(overPages.json().code).toBe("page_cap_exceeded");
    const finished = await post(`/enrichment/capture/runs/${runId}/finish`, { status: "completed" });
    expect(finished.json().run).toMatchObject({ status: "completed", leadsReceived: 150, pagesRead: 21 });
    // A finished run accepts nothing more and reports the state already recorded.
    expect((await batch(1, 1)).statusCode).toBe(409);
    expect((await post(`/enrichment/capture/runs/${runId}/finish`, { status: "failed" })).json().run.status).toBe("completed");
  });

  it("never stores a public profile URL that the capture did not show", async () => {
    const fabricated = await post("/enrichment/ingest/sales-search", {
      ...salesPayload(0),
      peopleProfiles: [salesLead(900, { publicId: "lead900", sourceUrl: "https://www.linkedin.com/sales/lead/lead900,NAME_SEARCH,x" })],
    });
    expect(fabricated.statusCode).toBe(422);
    const mismatched = await post("/enrichment/ingest/sales-search", {
      ...salesPayload(0),
      peopleProfiles: [salesLead(901, { publicId: "someone-else", sourceUrl: "https://www.linkedin.com/in/real-person/" })],
    });
    expect(mismatched.statusCode).toBe(422);

    const [identity] = await app.db!
      .select()
      .from(schema.enrichmentIdentities)
      .where(and(eq(schema.enrichmentIdentities.workspaceId, WORKSPACE), eq(schema.enrichmentIdentities.canonicalKey, "sales-lead:lead0")));
    const [contact] = await app.db!.select().from(schema.contacts).where(eq(schema.contacts.id, identity!.entityId));
    expect(contact!.linkedinUrl).toBeNull();
    expect(contact!.employmentStatus).toBe("discovery_candidate");
  });

  it("attaches a real public link to the same Sales lead once one is visible", async () => {
    const before = await contactCount();
    const res = await post("/enrichment/ingest/sales-search", {
      ...salesPayload(0, { pagesRead: 1 }),
      peopleProfiles: [salesLead(0, { publicId: "visible-lead-zero", sourceUrl: "https://www.linkedin.com/in/visible-lead-zero/" })],
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ created: 0, merged: 1 });
    expect(await contactCount()).toBe(before);
    const identities = await app.db!
      .select()
      .from(schema.enrichmentIdentities)
      .where(and(eq(schema.enrichmentIdentities.workspaceId, WORKSPACE), eq(schema.enrichmentIdentities.entityType, "person")));
    const lead = identities.find((row) => row.canonicalKey === "sales-lead:lead0")!;
    const publicIdentity = identities.find((row) => row.canonicalKey === "in:visible-lead-zero")!;
    expect(publicIdentity.entityId).toBe(lead.entityId);
    const [contact] = await app.db!.select().from(schema.contacts).where(eq(schema.contacts.id, lead.entityId));
    expect(contact!.linkedinUrl).toBe("https://www.linkedin.com/in/visible-lead-zero/");
  });

  const person = (overrides: Record<string, unknown> = {}) => ({
    publicId: "jane-doe-3b2a1",
    sourceUrl: "https://www.linkedin.com/in/jane-doe-3b2a1/",
    fullName: "Jane Doe",
    headline: "VP Sales at Acme Robotics",
    summary: "Builds revenue teams.",
    locationName: "Austin, Texas, United States",
    currentCompanyPublicId: "acme-robotics",
    currentCompanies: [{ name: "Acme Robotics", title: "VP Sales", dates: "Jan 2023 - Present", companyPublicId: "acme-robotics" }],
    previousCompanies: [
      { name: "Globex", title: "Sales Director", dates: "2019 - 2022" },
      { name: "Ad Options", title: "Why am I seeing this ad?" },
    ],
    educations: [{ school: "University of Texas", degree: "BBA" }],
    skills: [{ name: "Enterprise Sales", endorsements: 12 }, { name: "Endorsed by 3 colleagues at Globex" }, "People you may know"],
    ...overrides,
  });

  it("stores a public profile with experience, education and skills, minus page chrome", async () => {
    const res = await post("/enrichment/ingest/person", person());
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.run).toMatchObject({ kind: "person", status: "completed", leadsCreated: 1 });
    expect(body.rejectedFields).toEqual(expect.arrayContaining(["skills[1]", "skills[2]", "previousCompanies[1]"]));

    const [contact] = await app.db!.select().from(schema.contacts).where(eq(schema.contacts.id, body.person.contactId));
    expect(contact).toMatchObject({
      firstName: "Jane",
      lastName: "Doe",
      title: "VP Sales",
      linkedinUrl: "https://www.linkedin.com/in/jane-doe-3b2a1/",
      employmentStatus: "verified_employment",
    });
    const [activation] = await app.db!
      .select()
      .from(schema.prospectActivations)
      .where(and(eq(schema.prospectActivations.workspaceId, WORKSPACE), eq(schema.prospectActivations.prospectId, body.person.prospectId)));
    const snapshot = activation!.snapshot as Record<string, unknown>;
    expect(snapshot.skills).toEqual([{ name: "Enterprise Sales", endorsements: 12 }]);
    expect(snapshot.previousCompanies).toHaveLength(1);
    expect(snapshot.educations).toHaveLength(1);
    expect(snapshot.sourceUrl).toBe("https://www.linkedin.com/in/jane-doe-3b2a1/");
    expect(snapshot.capturedAt).toBeTruthy();

    const evidence = await app.db!
      .select()
      .from(schema.evidenceLedger)
      .where(and(eq(schema.evidenceLedger.workspaceId, WORKSPACE), eq(schema.evidenceLedger.entityId, body.person.prospectId)));
    expect(evidence.map((fact) => fact.attribute)).toEqual(expect.arrayContaining(["educations", "skills"]));
  });

  it("saves reviewed Contact Info values with LinkedIn provenance but without claiming verification", async () => {
    const publicId = `contact-capture-${randomUUID()}`;
    const res = await post("/enrichment/ingest/person", person({
      publicId,
      sourceUrl: `https://www.linkedin.com/in/${publicId}/`,
      currentCompanyPublicId: undefined,
      currentCompanies: [],
      email: "jane.contact@example.com",
      phone: "+1 (555) 010-1234",
    }));
    expect(res.statusCode).toBe(201);
    const { prospectId, contactId } = res.json().person;
    const [contact] = await app.db!
      .select()
      .from(schema.contacts)
      .where(and(eq(schema.contacts.workspaceId, WORKSPACE), eq(schema.contacts.id, contactId)));
    expect(contact).toMatchObject({
      email: "jane.contact@example.com",
      phone: "+1 (555) 010-1234",
      fieldSources: {
        email: { source: "linkedin_contact_info", confidence: 0.9 },
        phone: { source: "linkedin_contact_info", confidence: 0.9 },
      },
    });

    const contactData = await get(`/enrichment/people/${prospectId}/contact-data`);
    expect(contactData.json().contactData).toMatchObject({
      email: {
        value: "jane.contact@example.com",
        provenance: { kind: "linkedin_profile", provider: "linkedin_contact_info" },
        verification: { status: "unverified", provider: null },
      },
      phone: {
        value: "+1 (555) 010-1234",
        provenance: { kind: "linkedin_profile", provider: "linkedin_contact_info" },
        verification: { status: "unverified", provider: null },
      },
    });
  });

  it("rejects a capture whose name is page chrome or whose URL does not match", async () => {
    const chrome = await post("/enrichment/ingest/person", person({ fullName: "People you may know" }));
    expect(chrome.statusCode).toBe(422);
    expect(chrome.json().code).toBe("profile_not_readable");
    const mismatch = await post("/enrichment/ingest/person", person({ publicId: "someone-else" }));
    expect(mismatch.statusCode).toBe(422);
    const invalidEmail = await post("/enrichment/ingest/person", person({ email: "not-an-email" }));
    expect(invalidEmail.statusCode).toBe(422);
    const invalidPhone = await post("/enrichment/ingest/person", person({ phone: "123" }));
    expect(invalidPhone.statusCode).toBe(422);
  });

  it("is idempotent on the canonical profile key and records a job change", async () => {
    const before = await contactCount();
    const same = await post("/enrichment/ingest/person", person());
    expect(same.json()).toMatchObject({ created: 0, merged: 1 });
    const moved = await post(
      "/enrichment/ingest/person",
      person({ headline: "CRO at Acme Robotics", currentCompanies: [{ name: "Acme Robotics", title: "CRO", dates: "Jun 2026 - Present", companyPublicId: "acme-robotics" }] })
    );
    expect(moved.statusCode).toBe(201);
    expect(await contactCount()).toBe(before);
    const changes = await app.db!
      .select()
      .from(schema.enrichmentChangeEvents)
      .where(and(eq(schema.enrichmentChangeEvents.workspaceId, WORKSPACE), eq(schema.enrichmentChangeEvents.entityId, moved.json().person.prospectId)));
    expect(changes.some((change) => change.field === "currentCompanies" && change.isJobChange)).toBe(true);
    // The unchanged re-capture did not add history of its own.
    expect(changes.every((change) => change.field !== "educations")).toBe(true);
  });

  it("captures a company into the placeholder its employee created and keeps people as candidates", async () => {
    const indexedBefore = indexed.calls.length;
    const res = await post("/enrichment/ingest/company", {
      publicId: "acme-robotics",
      memberId: "424242",
      sourceUrl: "https://www.linkedin.com/company/acme-robotics/about/",
      name: "Acme Robotics",
      website: "https://www.acmerobotics.example/",
      industry: "Robotics",
      headquarter: "Austin, Texas",
      employeesOnLi: 1141,
      pagesRead: 2,
      sectionCaptures: {
        about: { text: "Acme builds robots.", sourceUrl: "https://www.linkedin.com/company/acme-robotics/about/", capturedAt: new Date().toISOString(), method: "rendered-dom" },
      },
      peopleProfiles: [
        { publicId: "jane-doe-3b2a1", sourceUrl: "https://www.linkedin.com/in/jane-doe-3b2a1/", fullName: "Jane Doe", headline: "Thinner card headline", associationSource: "company-people-page" },
        { publicId: "sam-lee", sourceUrl: "https://www.linkedin.com/in/sam-lee/", fullName: "Sam Lee", headline: "Engineer", associationSource: "company-search-result" },
        { publicId: "ad-card", sourceUrl: "https://www.linkedin.com/in/ad-card/", fullName: "Suggested for you" },
      ],
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.company.created).toBe(false);
    expect(body).toMatchObject({ received: 3, created: 1, merged: 1, rejected: 1 });
    expect(body.run).toMatchObject({ status: "completed", pagesRead: 2 });

    const named = await app.db!
      .select()
      .from(schema.companies)
      .where(and(eq(schema.companies.workspaceId, WORKSPACE), eq(schema.companies.name, "Acme Robotics")));
    expect(named).toHaveLength(1);
    expect(named[0]).toMatchObject({ domain: "acmerobotics.example", industry: "Robotics", employeeCount: 1141 });

    const contactsAtCompany = await app.db!
      .select()
      .from(schema.contacts)
      .where(and(eq(schema.contacts.workspaceId, WORKSPACE), eq(schema.contacts.companyId, named[0]!.id)));
    const jane = contactsAtCompany.find((row) => row.firstName === "Jane")!;
    const sam = contactsAtCompany.find((row) => row.firstName === "Sam")!;
    // A thinner card never replaces what the full profile recorded.
    expect(jane.title).toBe("CRO");
    expect(jane.employmentStatus).toBe("verified_employment");
    expect(sam.employmentStatus).toBe("discovery_candidate");
    expect(body).not.toHaveProperty("prospectIds");

    // Both people are sent to Search & Discover, not only saved as CRM contacts.
    expect(indexed.calls.slice(indexedBefore).every((call) => call.workspaceId === WORKSPACE)).toBe(true);
    const prospects = await app.db!
      .select({ prospectId: schema.prospectActivations.prospectId, snapshot: schema.prospectActivations.snapshot })
      .from(schema.prospectActivations)
      .where(eq(schema.prospectActivations.workspaceId, WORKSPACE));
    const prospectOf = (publicId: string) =>
      prospects.find((row) => (row.snapshot as { linkedinPublicId?: string } | null)?.linkedinPublicId === publicId)?.prospectId;
    expect(indexedSince(indexedBefore).sort()).toEqual([prospectOf("jane-doe-3b2a1"), prospectOf("sam-lee")].sort());

    const ids = await get("/enrichment/ingest/company/acme-robotics/captured-profile-ids");
    expect(ids.json().publicIds.sort()).toEqual(["jane-doe-3b2a1", "sam-lee"]);
  });

  it("lists captured companies with capture progress for the extension queue, per workspace", async () => {
    const put = (id: string, payload: unknown, headers = owner) =>
      app.inject({ method: "PUT", url: `/api/v1/enrichment/capture/queue/${id}`, headers, payload: payload as object });
    const acme = async (headers = owner, query = "") =>
      ((await get(`/enrichment/capture/companies${query}`, headers)).json().companies as Array<Record<string, unknown>>).find(
        (company) => company.companyPublicId === "acme-robotics"
      );

    // A captured company is listed by name with its LinkedIn id, before any people are read.
    expect(await acme()).toMatchObject({ name: "Acme Robotics", peopleFound: 0, batches: 0, complete: null });

    // First batch stops at the 250-person limit: progress is recorded.
    const first = await put("Acme-Robotics", { companyName: "Acme Robotics", pagesRead: 8, peopleFound: 240, expectedPeople: 1141, complete: false, stopReason: "more pages available" });
    expect(first.statusCode).toBe(200);
    expect(first.json().item).toMatchObject({ companyPublicId: "acme-robotics", remainingPeople: 901, batches: 1, complete: false });
    expect(await acme()).toMatchObject({ peopleFound: 240, expectedPeople: 1141, batches: 1, complete: false });

    // Counts never go backwards when two batches race; a member can report too.
    await put("acme-robotics", { pagesRead: 16, peopleFound: 480, complete: false }, member);
    const stale = await put("acme-robotics", { pagesRead: 8, peopleFound: 240, complete: false });
    expect(stale.json().item).toMatchObject({ pagesRead: 16, peopleFound: 480, batches: 3 });

    // Finished.
    await put("acme-robotics", { pagesRead: 46, peopleFound: 1141, complete: true, stopReason: "last visible page reached" });
    expect(await acme()).toMatchObject({ peopleFound: 1141, complete: true });

    // Search by name, and nothing leaks across workspaces.
    expect(await acme(owner, "?q=acme")).toBeTruthy();
    expect(await acme(owner, "?q=zzz-none")).toBeUndefined();
    expect(await acme(outsider)).toBeUndefined();
    expect((await get("/enrichment/capture/companies", outsider)).json().companies).toEqual([]);

    // Bad input is rejected.
    expect((await put("bad%2Fid", { pagesRead: 1, peopleFound: 1, complete: false })).statusCode).toBe(422);
    expect((await put("acme-robotics", { pagesRead: -1, peopleFound: 1, complete: false })).statusCode).toBe(422);
    expect((await put("acme-robotics", { pagesRead: 1, peopleFound: 1, complete: false, extra: true })).statusCode).toBe(422);
  });

  it("tracks capture jobs for the dashboard: sync, progress, failure, interruption, resume and remove", async () => {
    const queue = (headers = owner) => get("/enrichment/capture/queue", headers);
    const job = async (id: string, headers = owner) =>
      ((await queue(headers)).json().items as Array<Record<string, unknown>>).find((item) => item.companyPublicId === id);
    const sync = (items: unknown, headers = owner) =>
      app.inject({ method: "POST", url: "/api/v1/enrichment/capture/queue/sync", headers, payload: { items } as object });
    const put = (id: string, payload: unknown, headers = owner) =>
      app.inject({ method: "PUT", url: `/api/v1/enrichment/capture/queue/${id}`, headers, payload: payload as object });
    const resume = (id: string, headers = owner) =>
      app.inject({ method: "POST", url: `/api/v1/enrichment/capture/queue/${id}/resume`, headers });

    // The extension reports its run queue; the dashboard sees every job.
    expect((await sync([
      { companyPublicId: "job-alpha", companyName: "Alpha Co", status: "running" },
      { companyPublicId: "job-beta", companyName: "Beta Co", status: "queued" },
      { companyPublicId: "job-gamma", companyName: "Gamma Co", status: "failed", error: "Company content did not load." },
    ])).json()).toEqual({ updated: 3, cancelled: [] });
    expect(await job("job-alpha")).toMatchObject({ companyName: "Alpha Co", status: "running", state: "running", peopleFound: 0 });
    expect(await job("job-gamma")).toMatchObject({ status: "failed", state: "failed", error: "Company content did not load." });

    // A saved batch adds progress; the job is paused with people left, completed when finished.
    await put("job-alpha", { pagesRead: 8, peopleFound: 240, expectedPeople: 900, complete: false });
    expect(await job("job-alpha")).toMatchObject({ status: "paused", peopleFound: 240, expectedPeople: 900, batches: 1, remainingPeople: 660 });
    await sync([{ companyPublicId: "job-alpha", status: "running" }]);
    expect(await job("job-alpha")).toMatchObject({ status: "running", peopleFound: 240, batches: 1, companyName: "Alpha Co" });
    await put("job-alpha", { pagesRead: 30, peopleFound: 900, complete: true });
    expect(await job("job-alpha")).toMatchObject({ status: "completed", complete: true });

    // A job that says it is running but stopped reporting shows as interrupted.
    await sync([{ companyPublicId: "job-beta", status: "running" }]);
    await app.db!.update(schema.enrichmentCaptureQueue)
      .set({ updatedAt: new Date(Date.now() - 30 * 60 * 1000) })
      .where(and(eq(schema.enrichmentCaptureQueue.workspaceId, WORKSPACE), eq(schema.enrichmentCaptureQueue.companyPublicId, "job-beta")));
    expect(await job("job-beta")).toMatchObject({ status: "running", state: "interrupted" });

    // Interrupted and failed jobs can be resumed; a job actively running cannot.
    expect((await resume("job-beta")).json().item).toMatchObject({ status: "queued", state: "queued", error: null });
    expect((await resume("job-gamma")).json().item).toMatchObject({ status: "queued", error: null });
    await sync([{ companyPublicId: "job-beta", status: "running" }]);
    expect((await resume("job-beta")).statusCode).toBe(409);
    expect((await resume("job-missing")).statusCode).toBe(409);

    // Filter by status, isolation between workspaces, validation and removal.
    expect(((await get("/enrichment/capture/queue?status=queued")).json().items as Array<{ companyPublicId: string }>).map((item) => item.companyPublicId)).toEqual(["job-gamma"]);
    expect(await job("job-alpha", outsider)).toBeUndefined();
    expect((await resume("job-gamma", outsider)).statusCode).toBe(409);
    expect((await sync([{ companyPublicId: "../x", status: "running" }])).statusCode).toBe(422);
    expect((await sync([{ companyPublicId: "job-alpha", status: "exploded" }])).statusCode).toBe(422);
    expect((await sync([])).statusCode).toBe(422);
    expect((await put("job-alpha", {})).statusCode).toBe(422);
    const del = (id: string, headers = owner) => app.inject({ method: "DELETE", url: `/api/v1/enrichment/capture/queue/${id}`, headers });
    expect((await del("job-gamma", outsider)).statusCode).toBe(404);
    expect((await del("job-gamma")).statusCode).toBe(204);
    expect((await del("job-gamma")).statusCode).toBe(404);
    expect(await job("job-gamma")).toBeUndefined();
  });

  it("keeps capture runs and records inside the workspace", async () => {
    const runs = await get("/enrichment/capture/runs");
    expect(runs.statusCode).toBe(200);
    const runId = runs.json().runs[0].id as string;
    expect(runs.json().runs.every((run: { terminal: boolean }) => run.terminal)).toBe(true);
    expect((await get(`/enrichment/capture/runs/${runId}`, outsider)).statusCode).toBe(404);
    expect((await get("/enrichment/capture/runs", outsider)).json().total).toBe(0);
    expect(await contactCount(OTHER_WORKSPACE)).toBe(0);
    // Another member cannot write into someone else's run.
    const started = await post("/enrichment/capture/runs", { kind: "person" });
    const foreign = await post("/enrichment/ingest/person", { ...person(), runId: started.json().run.id }, member);
    expect(foreign.statusCode).toBe(404);
    await post(`/enrichment/capture/runs/${started.json().run.id}/finish`, { status: "stopped", reason: "test" });
  });

  it("halts capture within one request when the kill switch is turned on", async () => {
    const started = await post("/enrichment/capture/runs", { kind: "sales_search", sourceUrl: SALES_URL });
    const runId = started.json().run.id as string;
    const lead = (index: number) => ({ ...salesPayload(0, { pagesRead: 1 }), runId, peopleProfiles: [salesLead(index)] });
    expect((await post("/enrichment/ingest/sales-search", lead(500))).statusCode).toBe(201);

    const disabled = await setCapture({ enabled: false, reason: "LinkedIn warning under review" });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().enabled).toBe(false);

    const before = await contactCount();
    const next = await post("/enrichment/ingest/sales-search", lead(501));
    expect(next.statusCode).toBe(403);
    expect(next.json()).toMatchObject({ code: "capture_disabled", error: "LinkedIn warning under review", run: { status: "halted", terminal: true } });
    expect(await contactCount()).toBe(before);

    expect((await post("/enrichment/capture/runs", { kind: "person" })).json().code).toBe("capture_disabled");
    expect((await post("/enrichment/ingest/person", person({ publicId: "new-person", sourceUrl: "https://www.linkedin.com/in/new-person/" }))).statusCode).toBe(403);
    const legacy = await post("/prospects/activate", { prospects: [{ fullName: "Legacy Path", companyDomain: "legacy.linkedin", linkedinUrl: "https://www.linkedin.com/in/legacy-path" }] });
    expect(legacy.statusCode).toBe(403);
    expect((await get("/enrichment/capture/status")).json()).toMatchObject({ enabled: false, disabledReason: "LinkedIn warning under review" });

    expect((await setCapture({ enabled: true })).json().enabled).toBe(true);
    // The halted run stays halted; a new capture works again.
    expect((await post("/enrichment/ingest/sales-search", lead(502))).statusCode).toBe(409);
    expect((await post("/enrichment/ingest/sales-search", { ...lead(502), runId: undefined })).statusCode).toBe(201);
  });

  it("enforces the per-user daily volume limit", async () => {
    const status = (await get("/enrichment/capture/status")).json();
    expect(status.caps).toMatchObject({ maxPagesPerRun: 25, maxLeadsPerRun: 250, dailyLeadLimit: 1000 });
    const used = status.usage.leadsToday as number;
    expect(used).toBeGreaterThan(366);

    await setCapture({ dailyLeadLimit: used + 2 });
    const overflow = await post("/enrichment/ingest/sales-search", { ...salesPayload(0, { pagesRead: 1 }), peopleProfiles: [salesLead(600), salesLead(601), salesLead(602)] });
    expect(overflow.statusCode).toBe(429);
    expect(overflow.json()).toMatchObject({ code: "daily_limit_reached", run: { status: "rejected" } });
    const fits = await post("/enrichment/ingest/sales-search", { ...salesPayload(0, { pagesRead: 1 }), peopleProfiles: [salesLead(600), salesLead(601)] });
    expect(fits.statusCode).toBe(201);
    expect((await post("/enrichment/capture/runs", { kind: "person" })).statusCode).toBe(429);
    // The limit is per user: another member of the workspace is unaffected.
    expect((await get("/enrichment/capture/status", member)).json().usage.leadsToday).toBe(0);
    await setCapture({ dailyLeadLimit: 1000 });
  });
});

describe("ENR-02 automatic people capture (Unipile)", () => {
  const unipile = { UNIPILE_DSN: "https://unipile.test", UNIPILE_API_KEY: "test-key" };
  const config = () => ({ ...app.config, ...unipile });
  const actor = () => ({ workspaceId: WORKSPACE, userId: OWNER_ID });
  const job = async (id: string) =>
    ((await get("/enrichment/capture/queue")).json().items as Array<Record<string, unknown>>).find((item) => item.companyPublicId === id);
  const person = (n: number) => ({ id: `u${n}`, name: `Auto Person ${n}`, headline: "Engineer at Acme", public_identifier: `auto-person-${n}` });
  /** A fake Unipile: answers search pages from `pages` in order, records every request. */
  function fakeUnipile(pages: Array<{ items: unknown[]; cursor: string | null } | { status: number }>) {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const next = pages.shift() ?? { items: [], cursor: null };
      if ("status" in next) return new Response(JSON.stringify({ message: "forbidden" }), { status: next.status });
      return new Response(JSON.stringify(next), { status: 200, headers: { "content-type": "application/json" } });
    }));
    return calls;
  }
  afterEach(() => vi.unstubAllGlobals());

  it("reports that automatic capture needs Unipile and a LinkedIn account", async () => {
    const res = await get("/enrichment/capture/auto");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ available: false });
    expect((await post("/enrichment/capture/auto", { companyPublicIds: ["acme-robotics"] })).statusCode).toBe(409);
    expect((await startAutoCapture(app.db!, config(), actor(), ["acme-robotics"])).ok).toBe(false);
  });

  it("reads a company's people in batches, saves them as candidates, and finishes", async () => {
    await app.db!.insert(schema.linkedinAccounts).values({ workspaceId: WORKSPACE, unipileAccountId: "acc-auto", channel: "linkedin", displayName: "Owner LinkedIn", status: "active", isDefault: true });
    const started = await startAutoCapture(app.db!, config(), actor(), ["acme-robotics", "never-captured"]);
    expect(started).toMatchObject({ ok: true, queued: ["acme-robotics"], skipped: [{ companyPublicId: "never-captured" }] });
    expect(await job("acme-robotics")).toMatchObject({ mode: "unipile", status: "queued", startedBy: expect.stringMatching(/Test User/) });

    // Batch 1: five pages of 50 -> 250 people, more remain.
    const calls = fakeUnipile([1, 2, 3, 4, 5].map((page) => ({ items: Array.from({ length: 50 }, (_, i) => person(page * 100 + i)), cursor: `c${page}` })));
    const now = new Date();
    const indexedBefore = indexed.calls.length;
    expect(await runAutoCapturePass(app.db!, config(), now)).toBe(1);
    // The automatic queue makes its people searchable too, not only the extension's captures.
    expect(new Set(indexedSince(indexedBefore)).size).toBe(250);
    // The company id comes from the capture (member id 424242), and every search is filtered to it.
    expect(calls.every((call) => (call.body as { company: string[] }).company[0] === "424242")).toBe(true);
    expect(calls[1]!.url).toContain("cursor=c1");
    let state = await job("acme-robotics");
    expect(state).toMatchObject({ status: "queued", batches: 1, peopleFound: 250, mode: "unipile" });
    const saved = await app.db!.select().from(schema.contacts).where(and(eq(schema.contacts.workspaceId, WORKSPACE), like(schema.contacts.linkedinUrl, "%auto-person-%")));
    expect(saved).toHaveLength(250);
    expect(saved.every((row) => row.employmentStatus === "discovery_candidate")).toBe(true);

    // Not due yet: the next batch waits for the gap.
    expect(await runAutoCapturePass(app.db!, config(), new Date(now.getTime() + 60_000))).toBe(0);

    // Batch 2: the last page -> completed.
    fakeUnipile([{ items: [person(900), person(901), { id: "x", name: "No public profile" }], cursor: null }]);
    expect(await runAutoCapturePass(app.db!, config(), new Date(now.getTime() + 4 * 60_000))).toBe(1);
    state = await job("acme-robotics");
    expect(state).toMatchObject({ status: "completed", state: "completed", batches: 2, peopleFound: 252, complete: true });
  });

  it("retries an empty company once, then fails it with the reason", async () => {
    await startAutoCapture(app.db!, config(), actor(), ["acme-robotics"]);
    fakeUnipile([{ items: [], cursor: null }, { items: [], cursor: null }]);
    const now = new Date();
    await runAutoCapturePass(app.db!, config(), now);
    expect(await job("acme-robotics")).toMatchObject({ status: "queued", attempts: 1 });
    await runAutoCapturePass(app.db!, config(), new Date(now.getTime() + 3 * 60_000));
    expect(await job("acme-robotics")).toMatchObject({ status: "failed", error: "LinkedIn returned no people for this company." });
  });

  it("fails on a LinkedIn refusal, and can be paused and resumed", async () => {
    await startAutoCapture(app.db!, config(), actor(), ["acme-robotics"]);
    const pause = (headers = owner) => app.inject({ method: "POST", url: "/api/v1/enrichment/capture/queue/acme-robotics/pause", headers });
    expect((await pause()).json().item).toMatchObject({ status: "paused", mode: "unipile" });
    expect((await pause()).statusCode).toBe(409);
    // Paused jobs are not read.
    expect(await runAutoCapturePass(app.db!, config(), new Date())).toBe(0);
    const resumed = await app.inject({ method: "POST", url: "/api/v1/enrichment/capture/queue/acme-robotics/resume", headers: owner });
    expect(resumed.json().item).toMatchObject({ status: "queued" });
    fakeUnipile([{ status: 403 }]);
    expect(await runAutoCapturePass(app.db!, config(), new Date(Date.now() + 1000))).toBe(1);
    expect(await job("acme-robotics")).toMatchObject({ status: "failed" });
    expect(String((await job("acme-robotics"))!.error)).toMatch(/LinkedIn refused/);
    // Another workspace cannot pause it.
    expect((await pause(outsider)).statusCode).toBe(409);
  });

  it("shows how many people each captured company already has in the workspace", async () => {
    const companies = (await get("/enrichment/capture/companies")).json().companies as Array<Record<string, unknown>>;
    const acme = companies.find((company) => company.companyPublicId === "acme-robotics")!;
    expect(Number(acme.peopleSaved)).toBeGreaterThanOrEqual(252);
    expect(acme.mode).toBe("unipile");
  });
});

describe("ENR-02 capture jobs dashboard", () => {
  const sync = (items: unknown, headers = owner) =>
    app.inject({ method: "POST", url: "/api/v1/enrichment/capture/queue/sync", headers, payload: { items } as object });
  const put = (id: string, payload: unknown, headers = owner) =>
    app.inject({ method: "PUT", url: `/api/v1/enrichment/capture/queue/${id}`, headers, payload: payload as object });
  const list = async (query = "") => (await get(`/enrichment/capture/queue${query}`)).json();

  it("filters, pages and totals the jobs, and reads partial and cancelled states", async () => {
    await sync([{ companyPublicId: "dash-partial", companyName: "Dash Partial", status: "running" }]);
    await put("dash-partial", { pagesRead: 5, peopleFound: 40, created: 30, merged: 8, rejected: 2, complete: false });
    await sync([{ companyPublicId: "dash-partial", status: "failed", error: "LinkedIn stopped showing results" }]);
    const partial = (await list("?state=partial")).items.find((item: { companyPublicId: string }) => item.companyPublicId === "dash-partial");
    expect(partial).toMatchObject({ state: "partial", status: "failed", peopleCreated: 30, peopleMerged: 8, peopleRejected: 2, mode: "extension" });

    const byName = await list("?q=Dash%20Part&mode=extension");
    expect(byName.items.map((item: { companyPublicId: string }) => item.companyPublicId)).toEqual(["dash-partial"]);
    expect((await list("?mode=unipile&q=Dash")).items).toEqual([]);
    const paged = await list("?pageSize=1&page=1");
    expect(paged.items).toHaveLength(1);
    expect(paged.total).toBeGreaterThan(1);
    expect(paged.stats).toMatchObject({ total: paged.total });
    expect(paged.stats.daily.length).toBeGreaterThanOrEqual(1);
    expect((await list("?from=2999-01-01")).items).toEqual([]);
    expect((await get("/enrichment/capture/queue?state=exploded")).statusCode).toBe(422);
  });

  it("cancels a job; the extension is told and cannot bring it back unless the company is started again", async () => {
    await sync([{ companyPublicId: "dash-cancel", companyName: "Dash Cancel", status: "running" }]);
    const cancel = (headers = owner) => app.inject({ method: "POST", url: "/api/v1/enrichment/capture/queue/dash-cancel/cancel", headers });
    expect((await cancel()).json().item).toMatchObject({ status: "cancelled", state: "cancelled" });
    expect((await cancel()).statusCode).toBe(409);
    expect((await cancel(outsider)).statusCode).toBe(409);
    // The extension still reports it running: the server keeps it cancelled and says so.
    expect((await sync([{ companyPublicId: "dash-cancel", status: "running" }])).json()).toEqual({ updated: 0, cancelled: ["dash-cancel"] });
    expect((await list("?state=cancelled")).items.map((item: { companyPublicId: string }) => item.companyPublicId)).toContain("dash-cancel");
    // Starting it again (queued) is a new job.
    expect((await sync([{ companyPublicId: "dash-cancel", status: "queued" }])).json()).toEqual({ updated: 1, cancelled: [] });
  });

  it("shows a job's batches and the people saved for its company", async () => {
    await put("acme-robotics", { pagesRead: 2, peopleFound: 2, created: 1, merged: 1, complete: false });
    const res = await get("/enrichment/capture/queue/acme-robotics");
    expect(res.statusCode).toBe(200);
    const details = res.json();
    expect(details.item).toMatchObject({ companyPublicId: "acme-robotics" });
    expect(details.batches.length).toBeGreaterThanOrEqual(1);
    expect(details.batches[0]).toMatchObject({ status: expect.any(String), created: expect.any(Number), merged: expect.any(Number) });
    // The newest 50 of everyone saved for the company (two from the company capture, 252 read automatically).
    expect(details.peopleTotal).toBeGreaterThanOrEqual(254);
    expect(details.people).toHaveLength(50);
    const times = details.people.map((person: { savedAt: string }) => person.savedAt);
    expect([...times].sort().reverse()).toEqual(times);
    expect(new Set(details.people.map((person: { id: string }) => person.id)).size).toBe(50);
    expect((await get("/enrichment/capture/queue/acme-robotics", outsider)).statusCode).toBe(404);
    expect((await get("/enrichment/capture/queue/no-such-job")).statusCode).toBe(404);
  });
});

describe("ENR-02 retried captures are saved once", () => {
  const company = (extra: Record<string, unknown> = {}) => ({
    publicId: "retry-co",
    sourceUrl: "https://www.linkedin.com/company/retry-co/",
    name: "Retry Co",
    peopleProfiles: [
      { publicId: "retry-p1", sourceUrl: "https://www.linkedin.com/in/retry-p1/", fullName: "Retry One", associationSource: "company-search-result" },
      { publicId: "retry-p2", sourceUrl: "https://www.linkedin.com/in/retry-p2/", fullName: "Retry Two", associationSource: "company-search-result" },
    ],
    pagesRead: 2,
    ...extra,
  });

  it("replays the recorded result when the same capture is sent again", async () => {
    const clientRunId = `retry-${randomUUID()}`;
    const first = await post("/enrichment/ingest/company", company({ clientRunId }));
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ created: 2, run: { status: "completed", leadsReceived: 2 } });
    // The first response was "lost": the extension sends it again.
    const again = await post("/enrichment/ingest/company", company({ clientRunId }));
    expect(again.statusCode).toBe(201);
    expect(again.json().run.id).toBe(first.json().run.id);
    expect(again.json()).toMatchObject({ received: 2, created: 2, merged: 0, run: { status: "completed", leadsReceived: 2, pagesRead: 2 } });
    // No second run, and the people exist once.
    const runs = (await get("/enrichment/capture/runs")).json().runs as Array<{ id: string }>;
    expect(runs.filter((run) => run.id === first.json().run.id)).toHaveLength(1);
    const contacts = await app.db!.select().from(schema.contacts).where(and(eq(schema.contacts.workspaceId, WORKSPACE), like(schema.contacts.linkedinUrl, "%retry-p%")));
    expect(contacts).toHaveLength(2);
  });

  it("does not replay across members or for a different key", async () => {
    const clientRunId = `retry-${randomUUID()}`;
    const mine = await post("/enrichment/ingest/company", company({ clientRunId }));
    const other = await post("/enrichment/ingest/company", company({ clientRunId: `retry-${randomUUID()}` }));
    expect(other.json().run.id).not.toBe(mine.json().run.id);
    expect((await post("/enrichment/ingest/company", company({ clientRunId: "short" }))).statusCode).toBe(422);
  });

  it("puts a failed run back to running so the retry can finish it", async () => {
    const clientRunId = `retry-${randomUUID()}`;
    const first = await post("/enrichment/ingest/company", company({ clientRunId }));
    await app.db!.update(schema.enrichmentCaptureRuns).set({ status: "failed", errorCode: "ingest_failed", errorMessage: "boom" }).where(eq(schema.enrichmentCaptureRuns.id, first.json().run.id));
    const again = await post("/enrichment/ingest/company", company({ clientRunId }));
    expect(again.statusCode).toBe(201);
    expect(again.json().run).toMatchObject({ id: first.json().run.id, status: "completed", errorMessage: null });
  });
});

describe("ENR-02 Latest Job Roles", () => {
  // One fixed moment: a posting date must be the same every time a job is read.
  const base = Date.now();
  const ago = (days: number) => new Date(base - days * 86_400_000).toISOString();
  const pass = (n: number, found: number, complete = true, method = n === 1 ? "company-jobs-tab" : "job-search") => ({ pass: n, method, found, complete });
  const job = (n: number, extra: Record<string, unknown> = {}) => ({
    jobId: `40000000${n}`,
    jobUrl: `https://www.linkedin.com/jobs/view/40000000${n}/`,
    title: `Role ${n}`,
    location: "Austin, TX",
    postedAt: ago(n),
    ...extra,
  });
  const scan = (id: string, jobs: unknown[], extra: Record<string, unknown> = {}) => ({
    clientScanId: id,
    status: "completed",
    passes: [pass(1, jobs.length), pass(2, jobs.length)],
    jobs,
    notes: [],
    ...extra,
  });
  const companyBody = (jobScan?: unknown) => ({
    publicId: "jobs-co",
    sourceUrl: "https://www.linkedin.com/company/jobs-co/jobs/",
    name: "Jobs Co",
    ...(jobScan ? { jobScan } : {}),
  });
  const scanPath = "/enrichment/companies/jobs-co/jobs/scan";
  /** Sends a scan and insists it was accepted: a 429 or 422 here would otherwise look like missing data. */
  const send = async (body: unknown, path = scanPath, headers = owner) => {
    const res = await post(path, body, headers);
    expect([200, 201], `${path} answered ${res.statusCode}: ${res.body.slice(0, 200)}`).toContain(res.statusCode);
    return res;
  };
  const roles = async (companyId: string, query = "", headers = owner) => (await get(`/enrichment/companies/${companyId}/jobs${query}`, headers)).json();
  let companyId = "";

  it("refuses a scan for a company that was never captured, and bad job data", async () => {
    const missing = await post(scanPath, scan("scan-before-company", [job(1)]));
    expect(missing.statusCode).toBe(409);
    expect(missing.json().error).toBe("company_not_captured");
    const created = await post("/enrichment/ingest/company", companyBody());
    companyId = created.json().company.id;
    expect(created.statusCode).toBe(201);
    expect((await post(scanPath, scan("scan-bad-job-url-0000", [{ title: "X", jobUrl: "https://evil.example/jobs/1" }]))).statusCode).toBe(422);
    expect((await post(scanPath, scan("scan-bad-workplace-0000", [job(1, { workplaceType: "anywhere" })]))).statusCode).toBe(422);
    expect((await post(scanPath, { clientScanId: "x", status: "completed" })).statusCode).toBe(422);
  });

  it("saves the jobs that come with a company capture, newest first, with a verified scan", async () => {
    const res = await post("/enrichment/ingest/company", companyBody(scan("with-company-capture", [job(3), job(1), job(2, { workplaceType: "remote", employmentType: "Full-time", department: "Engineering" })])));
    expect(res.json().jobScan).toMatchObject({ status: "completed_verified", verified: true, jobsFound: 3, jobsNew: 3, passes: 2 });
    const body = await roles(companyId);
    expect(body.total).toBe(3);
    expect(body.jobs.map((entry: { title: string }) => entry.title)).toEqual(["Role 1", "Role 2", "Role 3"]);
    expect(body.jobs[1]).toMatchObject({ workplaceType: "remote", employmentType: "Full-time", department: "Engineering", status: "open", isNew: true });
    expect(body.lastScan).toMatchObject({ status: "completed_verified" });
    // The scan is not stored inside the company snapshot.
    const snapshot = (await get(`/enrichment/companies/${companyId}`)).json();
    expect(JSON.stringify(snapshot)).not.toContain("with-company-capture");
  });

  it("records the same scan once, however often it is sent", async () => {
    const again = await post(scanPath, scan("with-company-capture", [job(1), job(2), job(3)]));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ replay: true, created: 0 });
    const body = await roles(companyId);
    expect(body.total).toBe(3);
    expect(body.scans.filter((entry: { status: string }) => entry.status === "completed_verified")).toHaveLength(1);
  });

  it("merges a later scan: fills details, keeps the longer description, flags what changed", async () => {
    const res = await send(scan("scan-details-1-0000", [job(1, { description: "Build and run the billing platform for enterprise customers.", requirements: "5+ years of TypeScript" }), job(2), job(3)]));
    expect(res.json()).toMatchObject({ created: 0, updated: 1 });
    await send(scan("scan-details-2-0000", [job(1, { description: "Short card snippet." }), job(2), job(3)]));
    const first = (await roles(companyId)).jobs.find((entry: { title: string }) => entry.title === "Role 1");
    expect(first).toMatchObject({ description: "Build and run the billing platform for enterprise customers.", requirements: "5+ years of TypeScript", detailsComplete: true, isUpdated: true });
  });

  it("treats a role read first without an id and then with one as the same role", async () => {
    await send(scan("scan-no-id-0000", [job(1), job(2), job(3), { title: "Platform Engineer", location: "Remote" }]));
    let body = await roles(companyId);
    expect(body.total).toBe(4);
    await send(scan("scan-now-with-id-0000", [job(1), job(2), job(3), { jobId: "500000001", jobUrl: "https://www.linkedin.com/jobs/view/500000001/", title: "Platform Engineer", location: "Remote" }]));
    body = await roles(companyId);
    expect(body.total).toBe(4);
    expect(body.jobs.filter((entry: { title: string }) => entry.title === "Platform Engineer")).toHaveLength(1);
    expect(body.jobs.find((entry: { title: string }) => entry.title === "Platform Engineer").jobId).toBe("500000001");
  });

  it("never reports a failed, restricted or single-pass scan as an empty result", async () => {
    const before = await roles(companyId);
    const failed = await post(scanPath, { clientScanId: "scan-failed-scan-0000", status: "failed", passes: [pass(1, 0, false)], jobs: [], notes: [], error: "LinkedIn did not load the jobs page" });
    expect(failed.json().scan).toMatchObject({ status: "failed", verified: false, error: "LinkedIn did not load the jobs page" });
    const restricted = await post(scanPath, { clientScanId: "scan-restricted-scan-0000", status: "restricted", passes: [pass(1, 0, false)], jobs: [], notes: [] });
    expect(restricted.json().scan.status).toBe("restricted");
    const single = await post(scanPath, { clientScanId: "scan-single-pass-0000", status: "completed", passes: [pass(1, 0)], jobs: [], notes: [] });
    expect(single.json().scan).toMatchObject({ status: "verification_required", verified: false });
    // None of these touched the saved roles.
    const after = await roles(companyId);
    expect(after.total).toBe(before.total);
    expect(after.notSeen).toBe(0);
  });

  it("does not close a job because it is missing: two verified scans mark it not seen, never closed", async () => {
    const keep = [job(1), job(2), job(3)];
    await send(scan("scan-miss-1-0000", keep));
    let body = await roles(companyId, "?includeNotSeen=true");
    const missing = () => body.jobs.find((entry: { title: string }) => entry.title === "Platform Engineer");
    expect(missing()).toMatchObject({ status: "open" });
    await send(scan("scan-miss-2-0000", keep));
    body = await roles(companyId, "?includeNotSeen=true");
    expect(missing()).toMatchObject({ status: "not_seen" });
    // Listed only on request; the open count excludes it; nothing is ever "closed".
    expect((await roles(companyId)).total).toBe(3);
    expect((await roles(companyId)).notSeen).toBe(1);
    // Seen again: it is open again.
    await send(scan("scan-miss-3-0000", [...keep, { jobId: "500000001", title: "Platform Engineer", location: "Remote" }]));
    body = await roles(companyId, "?includeNotSeen=true");
    expect(missing()).toMatchObject({ status: "open" });
    const stored = await app.db!.select().from(schema.companyJobRoles).where(eq(schema.companyJobRoles.companyId, companyId));
    expect(stored.every((row) => ["open", "not_seen"].includes(row.status))).toBe(true);
  });

  it("confirms there are no jobs only after two complete passes", async () => {
    await post("/enrichment/ingest/company", { publicId: "empty-co", sourceUrl: "https://www.linkedin.com/company/empty-co/", name: "Empty Co" });
    const emptyScan = (id: string, passes: unknown[]) => send({ clientScanId: id, status: "completed", passes, jobs: [], notes: [] }, "/enrichment/companies/empty-co/jobs/scan");
    expect((await emptyScan("scan-empty-1-0000", [pass(1, 0)])).json().scan.status).toBe("verification_required");
    expect((await emptyScan("scan-empty-2-0000", [pass(1, 0), pass(2, 0, false)])).json().scan.status).toBe("verification_required");
    expect((await emptyScan("scan-empty-3-0000", [pass(1, 0), pass(2, 0)])).json().scan).toMatchObject({ status: "not_found", verified: true });
  });

  it("reports a job list that could not be confirmed complete as partial", async () => {
    const res = await post(scanPath, { clientScanId: "scan-cut-short-0000", status: "completed", passes: [pass(1, 3), pass(2, 3, false)], jobs: [job(1), job(2), job(3)], notes: ["Second pass stopped at page 2"] });
    expect(res.json().scan).toMatchObject({ status: "partial", verified: false });
  });

  it("shows a rescan request once, to the extension, and answers it with the next scan", async () => {
    const request = () => post(`/enrichment/companies/${companyId}/jobs/rescan`, {});
    expect((await request()).json()).toMatchObject({ alreadyRequested: false, scan: { status: "requested" } });
    expect((await request()).json()).toMatchObject({ alreadyRequested: true });
    const requested = (await get("/enrichment/capture/job-scans/requested")).json().scans as Array<{ companyPublicId: string; name: string }>;
    expect(requested).toEqual([expect.objectContaining({ companyPublicId: "jobs-co", name: "Jobs Co" })]);
    // The extension starts it, then finishes it: one row, not three.
    const started = await post(`${scanPath}/start`, { clientScanId: "from-request-1" });
    expect(started.json().scan.status).toBe("in_progress");
    expect((await roles(companyId)).activeScan).toMatchObject({ status: "in_progress" });
    await post(scanPath, scan("from-request-1", [job(1), job(2), job(3)]));
    const body = await roles(companyId);
    expect(body.activeScan).toBeNull();
    expect(body.scans.filter((entry: { source: string | null; status: string }) => entry.status === "completed_verified").length).toBeGreaterThanOrEqual(1);
    expect((await get("/enrichment/capture/job-scans/requested")).json().scans).toEqual([]);
    const rows = await app.db!.select().from(schema.companyJobScans).where(and(eq(schema.companyJobScans.workspaceId, WORKSPACE), eq(schema.companyJobScans.clientScanId, "from-request-1")));
    expect(rows).toHaveLength(1);
  });

  it("shows each company's open role count in the Companies list", async () => {
    const list = (await get("/enrichment/companies?q=Jobs%20Co")).json().companies as Array<{ id: string; openRoles: number }>;
    const total = (await roles(companyId)).total;
    expect(total).toBeGreaterThan(0);
    expect(list.find((company) => company.id === companyId)?.openRoles).toBe(total);
  });

  it("tells the extension which jobs already have their details", async () => {
    const known = (await get("/enrichment/companies/jobs-co/jobs/known")).json().jobs as Array<{ jobId: string; detailsComplete: boolean }>;
    expect(known.find((entry) => entry.jobId === "400000001")).toMatchObject({ detailsComplete: true });
    expect(known.find((entry) => entry.jobId === "400000002")).toMatchObject({ detailsComplete: false });
    expect((await get("/enrichment/companies/never-heard-of/jobs/known")).json().jobs).toEqual([]);
  });

  it("keeps jobs inside the workspace", async () => {
    expect((await get(`/enrichment/companies/${companyId}/jobs`, outsider)).statusCode).toBe(404);
    expect((await post(`/enrichment/companies/${companyId}/jobs/rescan`, {}, outsider)).statusCode).toBe(404);
    expect((await post(scanPath, scan("scan-outsider-scan-0000", [job(1)]), outsider)).statusCode).toBe(409);
    expect((await get("/enrichment/capture/job-scans/requested", outsider)).json().scans).toEqual([]);
  });
});

describe("ENR-02 capture verification is stored and shown", () => {
  const verification = (overrides: Record<string, unknown> = {}) => ({
    status: "partial",
    passes: 2,
    sections: { skills: { found: 12, expected: 27, state: "incomplete" }, education: { found: 1, state: "complete" } },
    missing: ["Phone"],
    notes: ["Skills: captured 12 of 30."],
    verifiedAt: new Date().toISOString(),
    ...overrides,
  });

  it("keeps a company's verification with the capture and returns it with the company", async () => {
    const res = await post("/enrichment/ingest/company", {
      publicId: "verified-co",
      sourceUrl: "https://www.linkedin.com/company/verified-co/",
      name: "Verified Co",
      verification: verification({ status: "verified", sections: { people: { found: 3, state: "complete" }, jobs: { found: 2, state: "none" } }, missing: undefined }),
    });
    expect(res.statusCode).toBe(201);
    const detail = (await get(`/enrichment/companies/${res.json().company.id}`)).json().company;
    expect(detail.verification).toMatchObject({ status: "verified", passes: 2, sections: { people: { found: 3, state: "complete" } } });
  });

  it("rejects a verification with a made-up status or section state", async () => {
    const body = { publicId: "bad-verified-co", sourceUrl: "https://www.linkedin.com/company/bad-verified-co/", name: "Bad Verified Co" };
    expect((await post("/enrichment/ingest/company", { ...body, verification: verification({ status: "great" }) })).statusCode).toBe(422);
    expect((await post("/enrichment/ingest/company", { ...body, verification: verification({ sections: { skills: { found: 1, state: "maybe" } } }) })).statusCode).toBe(422);
    expect((await post("/enrichment/ingest/company", { ...body, verification: verification({ passes: 0 }) })).statusCode).toBe(422);
  });

  it("stores a person's verification and returns it with the person", async () => {
    const res = await post("/enrichment/ingest/person", {
      publicId: "verified-person",
      sourceUrl: "https://www.linkedin.com/in/verified-person/",
      fullName: "Verified Person",
      headline: "Engineer",
      verification: verification(),
    });
    expect(res.statusCode).toBe(201);
    const detail = (await get(`/enrichment/people/${res.json().person.prospectId}`)).json().person;
    expect(detail.verification).toMatchObject({ status: "partial", missing: ["Phone"], sections: { skills: { found: 12, expected: 27, state: "incomplete" } } });
  });
});

describe("ENR-02 company country", () => {
  const ingest = (publicId: string, extra: Record<string, unknown>) =>
    post("/enrichment/ingest/company", { publicId, sourceUrl: `https://www.linkedin.com/company/${publicId}/`, name: publicId, ...extra });
  const detailOf = async (res: { json(): { company: { id: string } } }) => (await get(`/enrichment/companies/${res.json().company.id}`)).json().company.capture;

  it("fills the country from the headquarters when the page gave none, and says so", async () => {
    const capture = await detailOf(await ingest("country-hq-co", { headquarter: "Menlo Park, CA" }));
    expect(capture).toMatchObject({ headquarter: "Menlo Park, CA", country: "United States", countrySource: "headquarters" });
  });

  it("keeps the country the page gave, with its source", async () => {
    const capture = await detailOf(await ingest("country-page-co", { headquarter: "Dublin", locationCountry: "Ireland", locationCountrySource: "linkedin_page" }));
    expect(capture).toMatchObject({ country: "Ireland", countrySource: "linkedin_page" });
  });

  it("leaves the country empty for an ambiguous headquarters instead of guessing", async () => {
    const capture = await detailOf(await ingest("country-ambiguous-co", { headquarter: "Cambridge" }));
    expect(capture).toMatchObject({ country: null, countrySource: null });
  });

  it("rejects a made-up country source", async () => {
    expect((await ingest("country-bad-co", { locationCountry: "Ireland", locationCountrySource: "guess" })).statusCode).toBe(422);
  });
});

describe("ENR-02 capture queue lifecycle", () => {
  const sync = (items: unknown, headers = owner) =>
    app.inject({ method: "POST", url: "/api/v1/enrichment/capture/queue/sync", headers, payload: { items } as object });
  const put = (id: string, payload: unknown, headers = owner) =>
    app.inject({ method: "PUT", url: `/api/v1/enrichment/capture/queue/${id}`, headers, payload: payload as object });
  const post = (url: string, headers = owner) => app.inject({ method: "POST", url: `/api/v1/enrichment/capture/queue/${url}`, headers });
  const job = async (id: string) =>
    ((await get("/enrichment/capture/queue")).json().items as Array<Record<string, unknown>>).find((item) => item.companyPublicId === id);
  const age = (id: string, minutes: number) =>
    app.db!
      .update(schema.enrichmentCaptureQueue)
      .set({ updatedAt: new Date(Date.now() - minutes * 60_000) })
      .where(and(eq(schema.enrichmentCaptureQueue.workspaceId, WORKSPACE), eq(schema.enrichmentCaptureQueue.companyPublicId, id)));

  it("walks a job through queued, running, review, a saved batch and completion, keeping the counts", async () => {
    await sync([{ companyPublicId: "life-walk", companyName: "Life Walk", status: "queued" }]);
    expect(await job("life-walk")).toMatchObject({ state: "queued", peopleFound: 0 });
    await sync([{ companyPublicId: "life-walk", status: "running" }]);
    expect(await job("life-walk")).toMatchObject({ state: "running" });
    await sync([{ companyPublicId: "life-walk", status: "review" }]);
    expect(await job("life-walk")).toMatchObject({ state: "review" });
    await put("life-walk", { pagesRead: 10, peopleFound: 250, expectedPeople: 400, created: 240, merged: 10 });
    expect(await job("life-walk")).toMatchObject({ state: "paused", peopleFound: 250, remainingPeople: 150, batches: 1, peopleCreated: 240, peopleMerged: 10 });
    await put("life-walk", { pagesRead: 16, peopleFound: 400, created: 150, complete: true });
    expect(await job("life-walk")).toMatchObject({ state: "completed", complete: true, peopleFound: 400, peopleCreated: 390, batches: 2 });
    // The counts never go backwards if a slow earlier report arrives after a later one.
    await put("life-walk", { pagesRead: 2, peopleFound: 20 });
    expect(Number((await job("life-walk"))!.peopleFound)).toBeGreaterThanOrEqual(20);
  });

  it("does not let a late report from the extension bring a cancelled job back", async () => {
    await sync([{ companyPublicId: "life-cancel", status: "running" }]);
    await put("life-cancel", { pagesRead: 3, peopleFound: 60, created: 60 });
    expect((await post("life-cancel/cancel")).statusCode).toBe(200);
    // The batch the extension was still saving arrives after the cancel: its people are counted, the job stays cancelled.
    expect((await put("life-cancel", { pagesRead: 6, peopleFound: 120, created: 60 })).statusCode).toBe(200);
    expect((await put("life-cancel", { status: "running" })).statusCode).toBe(200);
    expect(await job("life-cancel")).toMatchObject({ status: "cancelled", state: "partial", peopleFound: 120, peopleCreated: 120 });
    // Starting the company again is a new job.
    await put("life-cancel", { status: "queued" });
    expect(await job("life-cancel")).toMatchObject({ status: "queued", state: "queued" });
  });

  it("shows a job the extension is retrying as retrying, and as running again once it reads", async () => {
    await sync([{ companyPublicId: "life-retry", status: "queued", attempts: 1 }]);
    expect(await job("life-retry")).toMatchObject({ state: "retrying", attempts: 1 });
    expect(((await get("/enrichment/capture/queue?state=retrying")).json().items as Array<{ companyPublicId: string }>).map((item) => item.companyPublicId)).toContain("life-retry");
    expect(((await get("/enrichment/capture/queue?state=queued")).json().items as Array<{ companyPublicId: string }>).map((item) => item.companyPublicId)).not.toContain("life-retry");
    const retryingRunning = (await get("/enrichment/capture/queue")).json().stats.running;
    await sync([{ companyPublicId: "life-retry", status: "running", attempts: 1 }]);
    expect(await job("life-retry")).toMatchObject({ state: "running" });
    expect((await get("/enrichment/capture/queue")).json().stats.running).toBe(retryingRunning);
  });

  it("retries a failed job from the workspace: queued again, error cleared, counts kept", async () => {
    await sync([{ companyPublicId: "life-fail", status: "running" }]);
    await put("life-fail", { pagesRead: 4, peopleFound: 80, created: 80 });
    await sync([{ companyPublicId: "life-fail", status: "failed", error: "LinkedIn rate limit exceeded" }]);
    expect(await job("life-fail")).toMatchObject({ status: "failed", state: "partial", error: "LinkedIn rate limit exceeded" });
    const retried = await post("life-fail/resume");
    expect(retried.statusCode).toBe(200);
    expect(await job("life-fail")).toMatchObject({ status: "queued", error: null, peopleFound: 80 });
    // A second retry while it is waiting is harmless and does not create a second job.
    expect((await post("life-fail/resume")).statusCode).toBe(200);
    const all = (await get("/enrichment/capture/queue")).json().items as Array<{ companyPublicId: string }>;
    expect(all.filter((item) => item.companyPublicId === "life-fail")).toHaveLength(1);
  });

  it("does not restart a job that is actively reading, but does restart one that went silent", async () => {
    await sync([{ companyPublicId: "life-active", status: "running" }]);
    expect((await post("life-active/resume")).statusCode).toBe(409);
    await age("life-active", 30);
    expect(await job("life-active")).toMatchObject({ state: "interrupted" });
    expect((await post("life-active/resume")).statusCode).toBe(200);
    expect(await job("life-active")).toMatchObject({ status: "queued" });
  });

  it("finds stuck jobs and pauses them with the reason, leaving healthy jobs alone", async () => {
    await sync([
      { companyPublicId: "stuck-running", status: "running" },
      { companyPublicId: "healthy-running", status: "running" },
      { companyPublicId: "stuck-review", status: "review" },
      { companyPublicId: "waiting-review", status: "review" },
      { companyPublicId: "queued-old", status: "queued" },
    ]);
    await put("stuck-running", { pagesRead: 2, peopleFound: 30, created: 30 });
    await sync([{ companyPublicId: "stuck-running", status: "running" }]);
    await age("stuck-running", 45);
    await age("stuck-review", 3 * 60);
    await age("waiting-review", 45);
    await age("queued-old", 600);
    expect(await recoverStaleCaptureJobs(app.db!)).toBeGreaterThanOrEqual(2);
    expect(await job("stuck-running")).toMatchObject({ status: "paused", state: "paused", peopleFound: 30 });
    expect(String((await job("stuck-running"))!.stopReason)).toMatch(/stopped reporting while this job was running/);
    expect(await job("stuck-review")).toMatchObject({ status: "paused" });
    expect(await job("healthy-running")).toMatchObject({ status: "running" });
    expect(await job("waiting-review")).toMatchObject({ status: "review" });
    expect(await job("queued-old")).toMatchObject({ status: "queued" });
    // Running it again finds nothing more, and a recovered job can be resumed.
    expect(await recoverStaleCaptureJobs(app.db!)).toBe(0);
    expect((await post("stuck-running/resume")).statusCode).toBe(200);
    expect(await job("stuck-running")).toMatchObject({ status: "queued" });
  });

  it("keeps one job per company however the extension and the workspace ask", async () => {
    await sync([{ companyPublicId: "dup-co", status: "queued" }, { companyPublicId: "DUP-CO", status: "queued" }, { companyPublicId: "dup-co", status: "queued" }]);
    await put("dup-co", { status: "queued" });
    await put("Dup-Co", { companyName: "Dup Co" });
    const rows = ((await get("/enrichment/capture/queue?q=dup-co")).json().items as Array<{ companyPublicId: string }>).filter((item) => item.companyPublicId.toLowerCase() === "dup-co");
    expect(rows).toHaveLength(1);
  });
});

describe("ENR-02 job scan counts", () => {
  it("returns captured, new, updated, unchanged, skipped, failed and remaining counts", async () => {
    const company = await post("/enrichment/ingest/company", { publicId: "count-co", sourceUrl: "https://www.linkedin.com/company/count-co/", name: "Count Co" });
    const jobs = Array.from({ length: 4 }, (_, i) => ({ title: `Counted ${i}`, jobId: `90010${i}`, location: "Austin, TX" }));
    const sent = await post("/enrichment/companies/count-co/jobs/scan", {
      clientScanId: "count-scan-0001",
      status: "completed",
      passes: [{ pass: 1, found: 4, complete: true }, { pass: 2, found: 4, complete: false }],
      jobs,
      counts: { found: 4, expected: 10, skipped: 2, failed: 1, remaining: 1, resumed: true },
    });
    expect(sent.statusCode).toBe(201);
    expect(sent.json().scan.counts).toEqual({ captured: 4, new: 4, updated: 0, unchanged: 0, expected: 10, skipped: 2, failed: 1, remaining: 6, resumed: true });
    expect(sent.json().scan.status).toBe("partial");
    const listed = (await get(`/enrichment/companies/${company.json().company.id}/jobs`)).json();
    expect(listed.lastScan.counts).toMatchObject({ captured: 4, skipped: 2, remaining: 6 });
  });

  it("rejects counts it cannot trust", async () => {
    const body = { clientScanId: "count-scan-bad1", status: "completed", passes: [], jobs: [] };
    expect((await post("/enrichment/companies/count-co/jobs/scan", { ...body, counts: { found: -1 } })).statusCode).toBe(422);
    expect((await post("/enrichment/companies/count-co/jobs/scan", { ...body, counts: { found: 1, invented: 5 } })).statusCode).toBe(422);
  });
});

describe("ENR-02 company workflow steps", () => {
  const sync = (items: unknown, headers = owner) =>
    app.inject({ method: "POST", url: "/api/v1/enrichment/capture/queue/sync", headers, payload: { items } as object });
  const job = async (id: string) =>
    ((await get("/enrichment/capture/queue")).json().items as Array<Record<string, unknown>>).find((item) => item.companyPublicId === id);
  const done = (extra: Record<string, unknown> = {}) => ({ status: "done", ...extra });

  it("stores the step a company job is on and what each step produced, and returns them", async () => {
    await sync([{ companyPublicId: "wf-steps", companyName: "WF Steps", status: "running", step: "jobs", stepDetail: { company: done(), jobs: { status: "running" } } }]);
    expect(await job("wf-steps")).toMatchObject({ step: "jobs", stepDetail: { company: { status: "done" }, jobs: { status: "running" } } });
    // A report that names no step (a people-only report) leaves the workflow's steps alone.
    await sync([{ companyPublicId: "wf-steps", status: "running" }]);
    expect(await job("wf-steps")).toMatchObject({ step: "jobs", stepDetail: { company: { status: "done" } } });
    await sync([{ companyPublicId: "wf-steps", status: "running", step: "people", stepDetail: { company: done(), jobs: done({ found: 12, captured: 12 }), people: { status: "running" } } }]);
    expect(await job("wf-steps")).toMatchObject({ step: "people", stepDetail: { jobs: { status: "done", found: 12 } } });
  });

  it("is completed only when every step finished; a failed or partial step makes it partial", async () => {
    await sync([{ companyPublicId: "wf-clean", status: "completed", step: "verify", stepDetail: { company: done(), jobs: done({ found: 3 }), people: done({ captured: 40 }), verify: done() } }]);
    expect(await job("wf-clean")).toMatchObject({ status: "completed", state: "completed" });
    await sync([{ companyPublicId: "wf-jobs-failed", status: "completed", step: "verify", stepDetail: { company: done(), jobs: { status: "failed", error: "LinkedIn jobs page did not load" }, people: done({ captured: 40 }), verify: done() } }]);
    expect(await job("wf-jobs-failed")).toMatchObject({ status: "completed", state: "partial", stepDetail: { jobs: { status: "failed" } } });
    await sync([{ companyPublicId: "wf-people-partial", status: "completed", step: "verify", stepDetail: { company: done(), jobs: done(), people: { status: "partial", captured: 250, note: "More people remain" }, verify: done() } }]);
    expect(await job("wf-people-partial")).toMatchObject({ state: "partial" });
    const partial = ((await get("/enrichment/capture/queue?state=partial")).json().items as Array<{ companyPublicId: string }>).map((item) => item.companyPublicId);
    expect(partial).toEqual(expect.arrayContaining(["wf-jobs-failed", "wf-people-partial"]));
    expect(partial).not.toContain("wf-clean");
    const completed = ((await get("/enrichment/capture/queue?state=completed")).json().items as Array<{ companyPublicId: string }>).map((item) => item.companyPublicId);
    expect(completed).toContain("wf-clean");
    expect(completed).not.toContain("wf-jobs-failed");
  });

  it("rejects a step or detail it does not know", async () => {
    expect((await sync([{ companyPublicId: "wf-bad", status: "running", step: "teleport" }])).statusCode).toBe(422);
    expect((await sync([{ companyPublicId: "wf-bad", status: "running", stepDetail: { jobs: { status: "great" } } }])).statusCode).toBe(422);
    expect((await sync([{ companyPublicId: "wf-bad", status: "running", stepDetail: { magic: { status: "done" } } }])).statusCode).toBe(422);
  });

  it("verifies what the workspace actually holds, not what the extension reported", async () => {
    const verify = (id: string, headers = owner) => app.inject({ method: "GET", url: `/api/v1/enrichment/capture/queue/${id}/verify`, headers });
    expect((await verify("wf-verify-none")).json()).toMatchObject({ companyCaptured: false, jobs: 0, people: 0 });
    await post("/enrichment/ingest/company", { publicId: "wf-verify-co", sourceUrl: "https://www.linkedin.com/company/wf-verify-co/", name: "WF Verify Co" });
    expect((await verify("wf-verify-co")).json()).toMatchObject({ companyCaptured: true, jobs: 0, lastJobScan: null, people: 0 });
    await post("/enrichment/companies/wf-verify-co/jobs/scan", {
      clientScanId: "wf-verify-scan-1",
      status: "completed",
      passes: [{ pass: 1, found: 2, complete: true }, { pass: 2, found: 2, complete: true }],
      jobs: [{ title: "Engineer", jobId: "810001" }, { title: "Designer", jobId: "810002" }],
    });
    await post("/enrichment/ingest/company", {
      publicId: "wf-verify-co",
      sourceUrl: "https://www.linkedin.com/company/wf-verify-co/",
      name: "WF Verify Co",
      peopleProfiles: [{ publicId: "wf-person-1", sourceUrl: "https://www.linkedin.com/in/wf-person-1/", fullName: "WF Person One" }],
    });
    expect((await verify("wf-verify-co")).json()).toMatchObject({ companyCaptured: true, jobs: 2, lastJobScan: "completed_verified", people: 1 });
    // Another workspace sees nothing of it.
    expect((await verify("wf-verify-co", outsider)).json()).toMatchObject({ companyCaptured: false, jobs: 0, people: 0 });
  });
});
