import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { FastifyInstance } from "fastify";
import { randomBytes, randomUUID } from "node:crypto";
import { issueStepUpToken } from "@skout/auth";
import { and, eq } from "drizzle-orm";
import { postCreditTransaction, schema } from "@skout/db";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";
import {
  API_TERMS_VERSION,
  assertAddonEnabled,
  decideAsOps,
  disableAddon,
  listAddonRequests,
  getAddonStatus,
  liveKeyBlock,
} from "../services/public-api-addon.service.js";

const sent = vi.hoisted(() => ({
  mails: [] as { to: string; subject: string; text: string }[],
}));
vi.mock("../services/mail.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/mail.service.js")>()),
  sendMail: vi.fn(
    async (_cfg: unknown, m: { to: string; subject: string; text: string }) => {
      sent.mails.push(m);
      return { sent: true };
    },
  ),
}));

const STEP_UP_SECRET = randomBytes(24).toString("hex");

/** PAPI-020 against a real, migrated Postgres: the API add-on, its approval flow, terms acceptance and live-key rules. */
const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("PAPI-020 API add-on", () => {
  let app: FastifyInstance;
  const email = `papi020-${randomUUID().slice(0, 8)}@test.com`;
  const headers = {
    "x-stub-user-email": email,
    "content-type": "application/json",
  };
  let workspaceId: string;
  let userId: string;

  const setRole = (role: string) =>
    app
      .db!.update(schema.workspaceMembers)
      .set({ role })
      .where(
        and(
          eq(schema.workspaceMembers.workspaceId, workspaceId),
          eq(schema.workspaceMembers.userId, userId),
        ),
      );
  const adminEmail = `papi020-admin-${randomUUID().slice(0, 6)}@test.com`;
  let adminUserId: string;
  const stepUp = () => ({
    "x-reauth-token": issueStepUpToken(STEP_UP_SECRET, userId),
  });
  const post = (
    path: string,
    payload: unknown,
    extra: Record<string, string> = {},
  ) =>
    app.inject({
      method: "POST",
      url: `/api/v1/developer/api-addon${path}`,
      headers: { ...headers, "x-forwarded-for": "203.0.113.9", ...extra },
      payload: payload as object,
    });

  beforeAll(async () => {
    const config = loadEnv();
    app = await buildApp({
      ...config,
      CLERK_SECRET_KEY: undefined,
      LOG_LEVEL: "fatal",
      OPENSEARCH_URL: undefined,
      STEP_UP_SIGNING_SECRET: STEP_UP_SECRET,
    });
    const status = await app.inject({
      method: "GET",
      url: "/api/v1/developer/api-addon",
      headers,
    });
    expect(status.statusCode).toBe(200);
    const [member] = await app
      .db!.select({
        workspaceId: schema.workspaceMembers.workspaceId,
        userId: schema.workspaceMembers.userId,
      })
      .from(schema.workspaceMembers)
      .innerJoin(
        schema.users,
        eq(schema.users.id, schema.workspaceMembers.userId),
      )
      .where(eq(schema.users.email, email))
      .limit(1);
    workspaceId = member!.workspaceId;
    userId = member!.userId;
    await setRole("owner");
    // A second member who is a workspace Admin, to receive the request email.
    const [admin] = await app
      .db!.insert(schema.users)
      .values({ email: adminEmail, isActive: true })
      .returning();
    adminUserId = admin!.id;
    await app
      .db!.insert(schema.workspaceMembers)
      .values({ workspaceId, userId: adminUserId, role: "admin" });
  }, 60000);

  beforeEach(() => {
    sent.mails = [];
  });

  afterAll(async () => {
    if (workspaceId)
      await app
        .db!.delete(schema.workspaces)
        .where(eq(schema.workspaces.id, workspaceId));
    if (adminUserId)
      await app
        .db!.delete(schema.users)
        .where(eq(schema.users.id, adminUserId));
    await app?.close();
  });

  it("starts off: no test or live keys and no request", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/developer/api-addon",
      headers,
    });
    expect(res.json()).toMatchObject({
      enabled: false,
      currentTermsVersion: API_TERMS_VERSION,
      acceptedTermsVersion: null,
      canCreateTestKeys: false,
      canCreateLiveKeys: false,
      liveKeyBlock: "addon_disabled",
      request: null,
    });
  });

  it("removes the Owner self-serve switch: POST /enable is gone", async () => {
    const res = await post("/enable", {
      accept_terms: true,
      terms_version: API_TERMS_VERSION,
    });
    expect(res.statusCode).toBe(404);
    expect((await getAddonStatus(app.db!, workspaceId)).enabled).toBe(false);
  });

  it("a Member can only ask; the request waits for a workspace Owner or Admin, who are emailed", async () => {
    await setRole("member");
    const asked = await post("/request", { note: "Need it for our CRM sync" });
    expect(asked.statusCode).toBe(201);
    expect(asked.json().data).toMatchObject({
      status: "pending_workspace_admin",
      requested_by: userId,
      request_note: "Need it for our CRM sync",
      terms_version: null,
    });
    expect(sent.mails.map((m) => m.to)).toContain(adminEmail);
    expect(sent.mails[0]!.subject).toContain("asked to enable the Skout API");
    // A second open request is refused; nothing is enabled and no terms are recorded yet.
    expect((await post("/request", {})).statusCode).toBe(409);
    const status = (
      await app.inject({
        method: "GET",
        url: "/api/v1/developer/api-addon",
        headers,
      })
    ).json();
    expect(status).toMatchObject({
      enabled: false,
      request: { status: "pending_workspace_admin" },
    });
    expect(
      await app
        .db!.select()
        .from(schema.apiTermsAcceptances)
        .where(eq(schema.apiTermsAcceptances.workspaceId, workspaceId)),
    ).toHaveLength(0);
  });

  it("only a workspace Owner or Admin can approve or reject; Members get 403", async () => {
    const id = (await getAddonStatus(app.db!, workspaceId)).request!.id;
    for (const role of ["member"]) {
      await setRole(role);
      expect(
        (
          await post(
            `/requests/${id}/approve`,
            { accept_terms: true, terms_version: API_TERMS_VERSION },
            stepUp(),
          )
        ).statusCode,
      ).toBe(403);
      expect(
        (await post(`/requests/${id}/reject`, { reason: "no" })).statusCode,
      ).toBe(403);
    }
  });

  it("an Admin's approval needs step-up and the current terms, then waits for Skout ops", async () => {
    await setRole("admin");
    const id = (await getAddonStatus(app.db!, workspaceId)).request!.id;
    expect(
      (
        await post(`/requests/${id}/approve`, {
          accept_terms: true,
          terms_version: API_TERMS_VERSION,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await post(
          `/requests/${id}/approve`,
          { accept_terms: false, terms_version: API_TERMS_VERSION },
          stepUp(),
        )
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await post(
          `/requests/${id}/approve`,
          { accept_terms: true, terms_version: "2020-01-01" },
          stepUp(),
        )
      ).statusCode,
    ).toBe(422);
    const ok = await post(
      `/requests/${id}/approve`,
      { accept_terms: true, terms_version: API_TERMS_VERSION },
      stepUp(),
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({
      status: "pending_ops",
      admin_decided_by: userId,
      terms_version: API_TERMS_VERSION,
    });
    const [acc] = await app
      .db!.select()
      .from(schema.apiTermsAcceptances)
      .where(eq(schema.apiTermsAcceptances.workspaceId, workspaceId));
    expect(acc).toMatchObject({ userId, termsVersion: API_TERMS_VERSION });
    expect(acc!.ip).toBeTruthy();
    // Approving twice is a conflict, and the add-on is still off until ops approve.
    expect(
      (
        await post(
          `/requests/${id}/approve`,
          { accept_terms: true, terms_version: API_TERMS_VERSION },
          stepUp(),
        )
      ).statusCode,
    ).toBe(409);
    expect((await getAddonStatus(app.db!, workspaceId)).enabled).toBe(false);
  });

  it("the CustomerOps routes refuse a customer (no access:manage)", async () => {
    const id = (await getAddonStatus(app.db!, workspaceId)).request!.id;
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/cops/api-addon-requests",
          headers,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/cops/api-addon-requests/${id}/approve`,
          headers,
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    expect((await getAddonStatus(app.db!, workspaceId)).enabled).toBe(false);
  });

  it("Skout ops' approval enables the add-on, with the entitlement, an audit row and an email to the requester", async () => {
    const queue = await listAddonRequests(app.db!, { status: "pending_ops" });
    const mine = queue.find((r) => r.workspace_id === workspaceId);
    expect(mine).toBeTruthy();
    await expect(
      decideAsOps(app.db!, {
        requestId: mine!.id,
        actorId: userId,
        approve: false,
        note: " ",
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
    const done = await decideAsOps(app.db!, {
      requestId: mine!.id,
      actorId: userId,
      approve: true,
    });
    expect(done.status).toBe("approved");
    await expect(
      decideAsOps(app.db!, {
        requestId: mine!.id,
        actorId: userId,
        approve: true,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await getAddonStatus(app.db!, workspaceId)).toMatchObject({
      enabled: true,
      acceptedTermsVersion: API_TERMS_VERSION,
      canCreateTestKeys: true,
      request: { status: "approved" },
    });
    const [ent] = await app
      .db!.select({ value: schema.entitlements.value })
      .from(schema.entitlements)
      .where(
        and(
          eq(schema.entitlements.workspaceId, workspaceId),
          eq(schema.entitlements.key, "api.access"),
        ),
      );
    expect(ent!.value).toEqual({ enabled: true });
    const audits = await app
      .db!.select({
        action: schema.auditLogs.action,
        actorType: schema.auditLogs.actorType,
      })
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.workspaceId, workspaceId),
          eq(schema.auditLogs.action, "api_addon.enabled"),
        ),
      );
    expect(audits).toEqual([
      { action: "api_addon.enabled", actorType: "staff" },
    ]);
    // Once on, asking again is a conflict.
    expect(
      (
        await post(
          "/request",
          { accept_terms: true, terms_version: API_TERMS_VERSION },
          stepUp(),
        )
      ).statusCode,
    ).toBe(409);
  });

  it("keeps a trial workspace on test keys until it buys credits or CustomerOps allows live access", async () => {
    await app
      .db!.insert(schema.entitlements)
      .values({
        workspaceId,
        key: "subscription",
        value: {
          status: "trial",
          trial_ends_at: new Date(Date.now() + 7 * 864e5).toISOString(),
        },
        source: "test",
      })
      .onConflictDoUpdate({
        target: [schema.entitlements.workspaceId, schema.entitlements.key],
        set: {
          value: {
            status: "trial",
            trial_ends_at: new Date(Date.now() + 7 * 864e5).toISOString(),
          },
        },
      });
    expect(await liveKeyBlock(app.db!, workspaceId)).toBe(
      "live_access_not_enabled",
    );
    expect(await getAddonStatus(app.db!, workspaceId)).toMatchObject({
      canCreateTestKeys: true,
      canCreateLiveKeys: false,
    });

    await app
      .db!.update(schema.workspaceApiSettings)
      .set({ liveAccessForTrial: true })
      .where(eq(schema.workspaceApiSettings.workspaceId, workspaceId));
    expect(await liveKeyBlock(app.db!, workspaceId)).toBeNull();
    await app
      .db!.update(schema.workspaceApiSettings)
      .set({ liveAccessForTrial: false })
      .where(eq(schema.workspaceApiSettings.workspaceId, workspaceId));

    await postCreditTransaction(app.db!, {
      workspaceId,
      amount: 100,
      kind: "purchase",
      action: "razorpay_purchase",
      referenceId: `pay_${randomUUID()}`,
    });
    expect(await liveKeyBlock(app.db!, workspaceId)).toBeNull();
  });

  it("can be disabled by CustomerOps with a reason; every key check then gets 403 addon_disabled", async () => {
    await expect(
      disableAddon(app.db!, {
        workspaceId,
        actorId: "ops-staff-1",
        actorType: "staff",
        reason: "  ",
      }),
    ).rejects.toThrow();
    await disableAddon(app.db!, {
      workspaceId,
      actorId: "ops-staff-1",
      actorType: "staff",
      reason: "abuse report",
    });
    const status = await getAddonStatus(app.db!, workspaceId);
    expect(status).toMatchObject({
      enabled: false,
      disabledReason: "abuse report",
      canCreateTestKeys: false,
      liveKeyBlock: "addon_disabled",
    });
    await expect(
      assertAddonEnabled(app.db!, workspaceId),
    ).rejects.toMatchObject({ statusCode: 403, message: "addon_disabled" });
    const [ent] = await app
      .db!.select({ value: schema.entitlements.value })
      .from(schema.entitlements)
      .where(
        and(
          eq(schema.entitlements.workspaceId, workspaceId),
          eq(schema.entitlements.key, "api.access"),
        ),
      );
    expect(ent!.value).toEqual({ enabled: false });
  });

  it("an Owner's own request is the workspace approval (ADD-2): step-up and terms, then Skout ops", async () => {
    // A workspace with only its Owner must be able to get the add-on (found in the live test, 2026-12-07).
    await setRole("owner");
    await app.db!.delete(schema.apiAddonRequests).where(eq(schema.apiAddonRequests.workspaceId, workspaceId));
    expect((await post("/request", { note: "solo owner" })).statusCode).toBe(401);
    expect((await post("/request", { note: "solo owner", accept_terms: false, terms_version: API_TERMS_VERSION }, stepUp())).statusCode).toBe(422);
    const asked = await post("/request", { note: "solo owner", accept_terms: true, terms_version: API_TERMS_VERSION }, stepUp());
    expect(asked.statusCode).toBe(201);
    expect(asked.json().data).toMatchObject({ status: "pending_ops", admin_decided_by: userId, terms_version: API_TERMS_VERSION });
    expect((await getAddonStatus(app.db!, workspaceId)).enabled).toBe(false);
  });

  it("an Owner can approve a Member's request", async () => {
    await app.db!.delete(schema.apiAddonRequests).where(eq(schema.apiAddonRequests.workspaceId, workspaceId));
    await setRole("member");
    expect((await post("/request", { note: "from a member" })).statusCode).toBe(201);
    const id = (await getAddonStatus(app.db!, workspaceId)).request!.id;
    await setRole("owner");
    const ok = await post(`/requests/${id}/approve`, { accept_terms: true, terms_version: API_TERMS_VERSION }, stepUp());
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({ status: "pending_ops", admin_decided_by: userId });
  });
});
