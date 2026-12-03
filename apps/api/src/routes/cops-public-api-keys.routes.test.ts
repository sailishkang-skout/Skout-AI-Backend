import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { schema } from "@skout/db";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";
import {
  createPublicApiKey,
  rotatePublicApiKey,
  verifyPublicApiKey,
} from "../services/public-api-keys.service.js";
import { TEST_IP_ALLOWLIST } from "../test/sign-live-requests.js";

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

/** PAPI-092 (OPS-3) against a real, migrated Postgres: key oversight in CustomerOps. */
const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
const PEPPER = randomBytes(32).toString("base64");

maybe("PAPI-092 CustomerOps key oversight", () => {
  const suffix = randomUUID().slice(0, 8);
  const STAFF = `keys-ops-${suffix}@test.com`;
  const OWNER = `keys-owner-${suffix}@test.com`;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let staffWs = "";
  let customerWs = "";
  let ownerId = "";
  let liveKey = "";
  let liveId = "";
  let testId = "";
  const cfg = { pepper: PEPPER, maxActiveKeys: 10 };

  const call = (
    email: string,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: {
        "x-stub-user-email": email,
        "content-type": "application/json",
      },
      ...(body !== undefined ? { payload: body as object } : {}),
    });

  async function membership(email: string) {
    const [m] = await app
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
    return m!;
  }
  async function grant(workspaceId: string, userId: string, roleKey: string) {
    const [role] = await app
      .db!.select({ id: schema.roles.id })
      .from(schema.roles)
      .where(
        and(eq(schema.roles.key, roleKey), isNull(schema.roles.workspaceId)),
      );
    await app
      .db!.insert(schema.workspaceMemberRoles)
      .values({ workspaceId, userId, roleId: role!.id })
      .onConflictDoNothing();
  }
  const list = async (qs: string) =>
    (
      await call(
        STAFF,
        "GET",
        `/cops/public-api-keys?workspace_id=${customerWs}&${qs}`,
      )
    ).json().data as {
      id: string;
      status: string;
      usage: { requests: number; credits: number; errors: number };
    }[];

  beforeAll(async () => {
    const base = {
      ...loadEnv(),
      CLERK_SECRET_KEY: undefined,
      LOG_LEVEL: "fatal" as const,
      OPENSEARCH_URL: undefined,
      API_KEY_PEPPER: PEPPER,
    };
    app = await buildApp(base);
    await call(STAFF, "GET", "/me");
    await call(OWNER, "GET", "/me");
    const staff = await membership(STAFF);
    const owner = await membership(OWNER);
    staffWs = staff.workspaceId;
    customerWs = owner.workspaceId;
    ownerId = owner.userId;
    await grant(staffWs, staff.userId, "owner");
    await grant(staffWs, staff.userId, "ops_access");
    await grant(customerWs, ownerId, "owner");
    await app
      .db!.update(schema.workspaceMembers)
      .set({ role: "owner" })
      .where(eq(schema.workspaceMembers.userId, ownerId));
    await app
      .db!.update(schema.users)
      .set({ isActive: true })
      .where(eq(schema.users.id, ownerId));
    await app
      .db!.insert(schema.workspaceApiSettings)
      .values({
        workspaceId: customerWs,
        addonEnabled: true,
        liveAccessForTrial: true,
      })
      .onConflictDoUpdate({
        target: schema.workspaceApiSettings.workspaceId,
        set: { addonEnabled: true, liveAccessForTrial: true },
      });
    const live = await createPublicApiKey(
      app.db!,
      cfg,
      { workspaceId: customerWs, userId: ownerId },
      { ipAllowlist: TEST_IP_ALLOWLIST, name: "Prod", type: "live", scopes: ["people:read"] },
    );
    const test = await createPublicApiKey(
      app.db!,
      cfg,
      { workspaceId: customerWs, userId: ownerId },
      { ipAllowlist: TEST_IP_ALLOWLIST, name: "Sandbox", type: "test", scopes: ["people:read"] },
    );
    liveKey = live.key;
    liveId = live.id;
    testId = test.id;
    await app.db!.execute(
      sql`select api_request_log_ensure_partitions(now(), 1)`,
    );
    await app.db!.insert(schema.apiRequestLog).values([
      {
        requestId: `req_${randomUUID()}`,
        workspaceId: customerWs,
        apiKeyId: liveId,
        method: "POST",
        endpoint: "/people/match",
        statusCode: 200,
        creditsCharged: 3,
      },
      {
        requestId: `req_${randomUUID()}`,
        workspaceId: customerWs,
        apiKeyId: liveId,
        method: "POST",
        endpoint: "/people/match",
        statusCode: 402,
        errorCode: "insufficient_credits",
      },
    ]);
    await app.close();
    app = await buildApp({ ...base, INTERNAL_WORKSPACE_ID: staffWs });
  }, 90000);

  afterAll(async () => {
    if (customerWs)
      await app
        .db!.delete(schema.apiRequestLog)
        .where(eq(schema.apiRequestLog.workspaceId, customerWs));
    for (const ws of [customerWs, staffWs])
      if (ws)
        await app
          .db!.delete(schema.workspaces)
          .where(eq(schema.workspaces.id, ws));
    await app?.close();
  });

  beforeEach(() => {
    sent.mails = [];
  });

  it("refuses the customer itself", async () => {
    expect((await call(OWNER, "GET", "/cops/public-api-keys")).statusCode).toBe(
      403,
    );
    expect(
      (
        await call(OWNER, "POST", `/cops/public-api-keys/${liveId}/unsuspend`, {
          reason: "x",
        })
      ).statusCode,
    ).toBe(403);
  });

  it("lists masked keys with 30-day usage, never a secret, and filters", async () => {
    const res = await call(
      STAFF,
      "GET",
      `/cops/public-api-keys?workspace_id=${customerWs}`,
    );
    expect(res.statusCode).toBe(200);
    const body = JSON.stringify(res.json());
    expect(body).not.toContain(liveKey);
    expect(body).not.toMatch(/key_hmac|keyHmac/);
    const rows = res.json().data;
    expect(rows).toHaveLength(2);
    expect(rows.find((k: { id: string }) => k.id === liveId)).toMatchObject({
      name: "Prod",
      type: "live",
      status: "active",
      created_by_email: OWNER,
      usage: { requests: 2, credits: 3, errors: 1 },
    });
    expect((await list("type=test")).map((k) => k.id)).toEqual([testId]);
    expect(
      (
        await call(
          STAFF,
          "GET",
          `/cops/public-api-keys?q=${encodeURIComponent(liveKey.split("_").slice(0, 3).join("_"))}`,
        )
      )
        .json()
        .data.map((k: { id: string }) => k.id),
    ).toEqual([liveId]);
    expect(
      (await call(STAFF, "GET", "/cops/public-api-keys?status=bogus"))
        .statusCode,
    ).toBe(422);
  });

  it("suspends with a reason: the key is refused, can't be rotated, and the owner is emailed", async () => {
    expect(
      (
        await call(STAFF, "POST", `/cops/public-api-keys/${liveId}/suspend`, {
          reason: " ",
        })
      ).statusCode,
    ).toBe(422);
    const res = await call(
      STAFF,
      "POST",
      `/cops/public-api-keys/${liveId}/suspend`,
      { reason: "Traffic spike from 14 countries" },
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().data.key).toMatchObject({
      status: "suspended",
      suspended_reason: "Traffic spike from 14 countries",
    });
    expect(await verifyPublicApiKey(app.db!, cfg, liveKey)).toEqual({
      ok: false,
      error: "key_suspended",
      keyFound: true,
    });
    await expect(
      rotatePublicApiKey(
        app.db!,
        cfg,
        { workspaceId: customerWs, userId: ownerId },
        liveId,
        0,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect((await list("status=suspended")).map((k) => k.id)).toEqual([liveId]);
    expect(sent.mails.map((m) => m.to)).toEqual([OWNER]);
    expect(sent.mails[0]!.subject).toMatch(/suspended an API key/);
    expect(sent.mails[0]!.text).toContain("Traffic spike from 14 countries");
    expect(
      (
        await call(STAFF, "POST", `/cops/public-api-keys/${liveId}/suspend`, {
          reason: "again",
        })
      ).statusCode,
    ).toBe(409);
  });

  it("lifts the suspension, so the key works again", async () => {
    const res = await call(
      STAFF,
      "POST",
      `/cops/public-api-keys/${liveId}/unsuspend`,
      { reason: "Customer explained the spike" },
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().data.key.status).toBe("active");
    expect((await verifyPublicApiKey(app.db!, cfg, liveKey)).ok).toBe(true);
    expect(sent.mails[0]!.subject).toMatch(/works again/);
  });

  it("revokes permanently, audited as staff", async () => {
    const res = await call(
      STAFF,
      "POST",
      `/cops/public-api-keys/${liveId}/revoke`,
      { reason: "Key posted on GitHub" },
    );
    expect(res.statusCode).toBe(200);
    expect(await verifyPublicApiKey(app.db!, cfg, liveKey)).toEqual({
      ok: false,
      error: "key_revoked",
      keyFound: true,
    });
    expect(
      (
        await call(STAFF, "POST", `/cops/public-api-keys/${liveId}/unsuspend`, {
          reason: "x",
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await call(
          STAFF,
          "POST",
          `/cops/public-api-keys/${randomUUID()}/revoke`,
          { reason: "x" },
        )
      ).statusCode,
    ).toBe(404);
    const audits = await app
      .db!.select({
        action: schema.auditLogs.action,
        actorType: schema.auditLogs.actorType,
      })
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.workspaceId, customerWs),
          eq(schema.auditLogs.entityId, liveId),
        ),
      );
    expect(audits.map((a) => a.action)).toEqual(
      expect.arrayContaining([
        "api_key.suspended",
        "api_key.unsuspended",
        "api_key.revoked",
      ]),
    );
    expect(
      audits
        .filter((a) => a.action !== "api_key.created")
        .every((a) => a.actorType === "staff"),
    ).toBe(true);
  });
});
