import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@skout/db";
import { loadEnv } from "../config/env.js";
import { buildApp } from "../app.js";
import {
  API_TERMS_VERSION,
  getAddonStatus,
  requestAddon,
} from "../services/public-api-addon.service.js";

const sent = vi.hoisted(() => ({
  mails: [] as { to: string; subject: string }[],
}));
vi.mock("../services/mail.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/mail.service.js")>()),
  sendMail: vi.fn(async (_cfg: unknown, m: { to: string; subject: string }) => {
    sent.mails.push(m);
    return { sent: true };
  }),
}));

/** The final, Skout-staff step of the API add-on approval, against a real, migrated Postgres. */
const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("CustomerOps API add-on approvals", () => {
  const suffix = randomUUID().slice(0, 8);
  const STAFF = `addon-ops-${suffix}@test.com`;
  const CUSTOMER_ADMIN = `addon-cust-${suffix}@test.com`;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let staffWs = "";
  let customerWs = "";
  let customerUserId = "";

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

  async function pendingOpsRequest() {
    // A customer workspace Admin asks, which also counts as the workspace approval.
    const r = await requestAddon(app.db!, {
      workspaceId: customerWs,
      userId: customerUserId,
      role: "admin",
      acceptTerms: true,
      termsVersion: API_TERMS_VERSION,
      ip: "203.0.113.5",
    });
    expect(r.status).toBe("pending_ops");
    return r.id;
  }

  beforeAll(async () => {
    const base = {
      ...loadEnv(),
      CLERK_SECRET_KEY: undefined,
      LOG_LEVEL: "fatal" as const,
      OPENSEARCH_URL: undefined,
    };
    // Provision both users first, then rebuild with the staff user's workspace as Skout's own.
    app = await buildApp(base);
    await call(STAFF, "GET", "/me");
    await call(CUSTOMER_ADMIN, "GET", "/me");
    const staff = await membership(STAFF);
    const customer = await membership(CUSTOMER_ADMIN);
    staffWs = staff.workspaceId;
    customerWs = customer.workspaceId;
    customerUserId = customer.userId;
    await app
      .db!.update(schema.workspaceMembers)
      .set({ role: "admin" })
      .where(eq(schema.workspaceMembers.userId, customerUserId));
    await grant(staffWs, staff.userId, "owner");
    await grant(staffWs, staff.userId, "ops_access");
    // The customer Admin holds every workspace permission, access:manage included.
    await grant(customerWs, customerUserId, "owner");
    await app.close();
    app = await buildApp({ ...base, INTERNAL_WORKSPACE_ID: staffWs });
  }, 90000);

  afterAll(async () => {
    for (const ws of [customerWs, staffWs])
      if (ws)
        await app
          .db!.delete(schema.workspaces)
          .where(eq(schema.workspaces.id, ws));
    await app?.close();
  });

  it("refuses the customer's own Admin even with access:manage, so a workspace can't approve itself", async () => {
    const id = await pendingOpsRequest();
    expect(
      (await call(CUSTOMER_ADMIN, "GET", "/cops/api-addon-requests"))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await call(
          CUSTOMER_ADMIN,
          "POST",
          `/cops/api-addon-requests/${id}/approve`,
          {},
        )
      ).statusCode,
    ).toBe(403);
    expect((await getAddonStatus(app.db!, customerWs)).enabled).toBe(false);
    // Reject it as staff (reason required) so the next test can open a new one.
    expect(
      (await call(STAFF, "POST", `/cops/api-addon-requests/${id}/reject`, {}))
        .statusCode,
    ).toBe(422);
    sent.mails = [];
    const rejected = await call(
      STAFF,
      "POST",
      `/cops/api-addon-requests/${id}/reject`,
      { note: "Use case unclear" },
    );
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().data).toMatchObject({
      status: "rejected",
      decision_note: "Use case unclear",
    });
    expect(sent.mails.map((m) => m.to)).toEqual([CUSTOMER_ADMIN]);
    expect(sent.mails[0]!.subject).toContain("was not approved");
  });

  it("lets Skout staff list the queue and approve, which enables the add-on and emails the requester", async () => {
    const id = await pendingOpsRequest();
    const list = await call(
      STAFF,
      "GET",
      "/cops/api-addon-requests?status=pending_ops&limit=200",
    );
    expect(list.statusCode).toBe(200);
    expect(
      list.json().data.find((r: { id: string }) => r.id === id),
    ).toMatchObject({
      workspace_id: customerWs,
      requested_by_email: CUSTOMER_ADMIN,
      terms_version: API_TERMS_VERSION,
    });

    sent.mails = [];
    const ok = await call(
      STAFF,
      "POST",
      `/cops/api-addon-requests/${id}/approve`,
      { note: "Checked use case" },
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.status).toBe("approved");
    expect(await getAddonStatus(app.db!, customerWs)).toMatchObject({
      enabled: true,
      canCreateTestKeys: true,
    });
    expect(sent.mails[0]!.subject).toContain("is enabled");

    const again = await call(
      STAFF,
      "POST",
      `/cops/api-addon-requests/${id}/approve`,
      {},
    );
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("BUSINESS_STATE_CONFLICT");
  });
});
