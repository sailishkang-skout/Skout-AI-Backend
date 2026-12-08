import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { createDb, schema, postCreditTransaction } from "@skout/db";
import { resolveOrProvisionUser } from "@skout/auth";
import { eraseUserAccount, ownedWorkspaces } from "./account-erasure.service.js";

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("eraseUserAccount", () => {
  const { db, sql } = createDb(url ?? "");
  const userIds: string[] = [];
  const workspaceIds: string[] = [];

  function newUserId() {
    const id = randomUUID();
    userIds.push(id);
    return id;
  }
  async function newUser(email?: string) {
    const id = newUserId();
    await db.insert(schema.users).values({
      id,
      email: email ?? `erase-${id}@example.test`,
      fullName: "Erase Me",
      phone: "+15550001111",
      clerkUserId: `user_${id}`,
      status: "active",
      isActive: true,
    });
    return id;
  }
  async function newWorkspace(members: Array<{ userId: string; role: string }>) {
    const id = randomUUID();
    workspaceIds.push(id);
    await db.insert(schema.workspaces).values({ id, name: `Erase WS ${id.slice(0, 6)}`, slug: `erase-${id}` });
    if (members.length) {
      await db.insert(schema.workspaceMembers).values(members.map((m) => ({ workspaceId: id, ...m })));
    }
    return id;
  }
  async function count(table: string, column: string, value: string) {
    const rows = await sql.unsafe(`select count(*)::int as n from ${table} where ${column} = $1`, [value]);
    return (rows[0] as unknown as { n: number }).n;
  }

  /** Personal rows that sign the user in or belong to them alone. */
  async function seedPersonal(userId: string, workspaceId: string, email: string, subject: string) {
    await db.insert(schema.authIdentities).values({
      userId, provider: "google", providerSubject: subject, emailAtLink: email,
    });
    const later = new Date(Date.now() + 86_400_000);
    await db.insert(schema.authSessions).values({ userId, idleExpiresAt: later, absoluteExpiresAt: later });
    await db.insert(schema.userAvatars).values({ userId, mimeType: "image/png", image: "aGVsbG8=" });
    await sql`insert into user_credentials (user_id, password_hash, hash_algo) values (${userId}, 'x', 'argon2id')`;
    await sql`insert into auth_verification_tokens (user_id, purpose, token_hash, expires_at)
              values (${userId}, 'email_verify', ${randomUUID()}, now() + interval '1 day')`;
    await sql`insert into invite_sessions (user_id, token, expires_at) values (${userId}, ${randomUUID()}, now() + interval '1 day')`;
    await sql`insert into google_sheets_connections (workspace_id, user_id) values (${workspaceId}, ${userId})`;
    await sql`insert into notifications (workspace_id, user_id, type, title) values (${workspaceId}, ${userId}, 't', 'hi')`;
    await sql`insert into notification_preferences (workspace_id, user_id, type) values (${workspaceId}, ${userId}, 't')`;
    await sql`insert into calendar_connections (workspace_id, user_id, connected_email, oauth_access_token_encrypted)
              values (${workspaceId}, ${userId}, ${email}, 'enc')`;
    await sql`insert into cops_saved_views (workspace_id, owner_user_id, name, object_type, shared)
              values (${workspaceId}, ${userId}, 'mine', 'account', false), (${workspaceId}, ${userId}, 'team', 'account', true)`;
    await sql`insert into workspace_member_roles (workspace_id, user_id, role_id)
              select ${workspaceId}, ${userId}, id from roles where key = 'member' and workspace_id is null limit 1`;
  }

  afterAll(async () => {
    if (workspaceIds.length) {
      // NO ACTION / RESTRICT links to the workspace (only left over if a test failed).
      await db.delete(schema.sequenceExperiments).where(inArray(schema.sequenceExperiments.workspaceId, workspaceIds));
      await db.delete(schema.prospectActivations).where(inArray(schema.prospectActivations.workspaceId, workspaceIds));
      await db.delete(schema.lists).where(inArray(schema.lists.workspaceId, workspaceIds));
      await db.delete(schema.workspaces).where(inArray(schema.workspaces.id, workspaceIds));
    }
    // Workspaces created by a later sign-in of the new user.
    const extra = await db
      .select({ workspaceId: schema.workspaceMembers.workspaceId })
      .from(schema.workspaceMembers)
      .where(inArray(schema.workspaceMembers.userId, userIds));
    if (extra.length) {
      await db.delete(schema.workspaces).where(inArray(schema.workspaces.id, extra.map((e) => e.workspaceId)));
    }
    if (userIds.length) await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    await sql.end();
  });

  it("anonymises the user and removes sign-in", async () => {
    const email = `Erase-${randomUUID()}@Example.test`.toLowerCase();
    const user = await newUser(email);
    const owner = await newUser();
    const team = await newWorkspace([{ userId: owner, role: "owner" }, { userId: user, role: "member" }]);
    await seedPersonal(user, team, email, `g-${user}`);
    const [company] = await db
      .insert(schema.companies)
      .values({ workspaceId: team, name: "Kept Co", ownerId: user })
      .returning({ id: schema.companies.id });
    // An open invite to this person (different casing) in another workspace, and one to someone else.
    const other = await newWorkspace([{ userId: owner, role: "owner" }]);
    await db.insert(schema.workspaceInvites).values([
      { workspaceId: other, email: email.toUpperCase(), token: randomUUID(), expiresAt: new Date(Date.now() + 86_400_000) },
      { workspaceId: other, email: `someone-${user}@example.test`, token: randomUUID(), expiresAt: new Date(Date.now() + 86_400_000) },
    ]);

    const result = await eraseUserAccount(db, user, { actorId: user, requestId: randomUUID() });
    expect(result).toEqual({ deletedWorkspaceIds: [], leftWorkspaceIds: [team] });

    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, user));
    expect(row).toMatchObject({
      email: `deleted+${user}@deleted.skout.invalid`,
      fullName: null,
      phone: null,
      clerkUserId: null,
      status: "deleted",
      isBlocked: true,
      isActive: false,
    });

    for (const [table, column] of [
      ["auth_identities", "user_id"], ["auth_sessions", "user_id"], ["user_credentials", "user_id"],
      ["auth_verification_tokens", "user_id"], ["invite_sessions", "user_id"], ["user_avatars", "user_id"],
      ["google_sheets_connections", "user_id"], ["workspace_member_roles", "user_id"], ["workspace_members", "user_id"],
      ["notifications", "user_id"], ["notification_preferences", "user_id"], ["calendar_connections", "user_id"],
    ] as const) {
      expect({ table, n: await count(table, column, user) }).toEqual({ table, n: 0 });
    }
    // Shared saved view stays for the team; the private one goes.
    const views = await sql`select shared from cops_saved_views where owner_user_id = ${user}`;
    expect(views.map((v) => v.shared)).toEqual([true]);

    // Workspace data stays.
    expect(await count("workspaces", "id", team)).toBe(1);
    expect(await count("workspace_members", "user_id", owner)).toBe(2);
    const [kept] = await db.select({ ownerId: schema.companies.ownerId }).from(schema.companies).where(eq(schema.companies.id, company!.id));
    expect(kept?.ownerId).toBe(user);

    // Only the invite to this person is gone.
    const invites = await db.select({ email: schema.workspaceInvites.email }).from(schema.workspaceInvites)
      .where(eq(schema.workspaceInvites.workspaceId, other));
    expect(invites.map((i) => i.email)).toEqual([`someone-${user}@example.test`]);

    // Audit in the workspace they left, ids only.
    const audits = await db.select().from(schema.auditLogs)
      .where(and(eq(schema.auditLogs.workspaceId, team), eq(schema.auditLogs.action, "account.erased")));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.entityId).toBe(user);
    expect(audits[0]!.afterState).toMatchObject({ userId: user, deletedWorkspaceIds: [], leftWorkspaceIds: [team] });
    expect(JSON.stringify(audits[0])).not.toContain(email);
  });

  it("deletes a workspace the user owned alone", async () => {
    const user = await newUser();
    const team = await newWorkspace([]);
    const owner = await newUser();
    await db.insert(schema.workspaceMembers).values([
      { workspaceId: team, userId: owner, role: "owner" },
      { workspaceId: team, userId: user, role: "admin" },
    ]);
    const solo = await newWorkspace([{ userId: user, role: "owner" }]);

    // Realistic workspace data, including tables whose links to the workspace (or to each
    // other) are RESTRICT / NO ACTION, so a blocker would surface here.
    const [company] = await sql`insert into companies (workspace_id, name, owner_id) values (${solo}, 'Solo Co', ${user}) returning id`;
    const [pipeline] = await sql`insert into pipelines (workspace_id, name) values (${solo}, 'P') returning id`;
    const [stage] = await sql`insert into pipeline_stages (pipeline_id, name, order_index) values (${pipeline!.id}, 'S', 0) returning id`;
    await sql`insert into deals (workspace_id, pipeline_id, stage_id, name, company_id, owner_id)
              values (${solo}, ${pipeline!.id}, ${stage!.id}, 'D', ${company!.id}, ${user})`;
    const [list] = await sql`insert into lists (workspace_id, name) values (${solo}, 'L') returning id`;
    await sql`insert into list_members (list_id, prospect_id) values (${list!.id}, 'p1')`;
    await sql`insert into prospect_activations (workspace_id, prospect_id, company_id, owner_id) values (${solo}, 'p1', 'c1', ${user})`;
    const [seqA] = await sql`insert into sequences (workspace_id, name) values (${solo}, 'A') returning id`;
    const [seqB] = await sql`insert into sequences (workspace_id, name) values (${solo}, 'B') returning id`;
    await sql`insert into sequence_experiments (workspace_id, name, sequence_a_id, sequence_b_id)
              values (${solo}, 'E', ${seqA!.id}, ${seqB!.id})`;
    const [key] = await sql`insert into api_keys (workspace_id, name, type, prefix, key_hmac, expires_at, created_by)
              values (${solo}, 'k', 'live', ${randomUUID().replace(/-/g, "").slice(0, 12)}, ${randomUUID()}, now() + interval '30 days', ${user})
              returning id`;
    await postCreditTransaction(db, {
      workspaceId: solo, amount: 500, kind: "grant", action: "provision", reason: "seed",
      actor: { type: "system", id: "test" }, idempotencyKey: `seed-${solo}`,
    });
    const [grant] = await sql`select id from credit_transactions where workspace_id = ${solo} limit 1`;
    await sql`insert into credit_transactions (workspace_id, amount, kind, action, seq, api_key_id, compensates_id)
              values (${solo}, -1, 'consume', 'api', 2, ${key!.id}, ${grant!.id})`;
    await sql`insert into audit_logs (workspace_id, actor_id, action, entity_type, entity_id)
              values (${solo}, ${user}, 'x', 'company', ${company!.id})`;
    await sql`insert into workspace_invites (workspace_id, email, token, expires_at)
              values (${solo}, ${`friend-${user}@example.test`}, ${randomUUID()}, now() + interval '1 day')`;

    expect(await ownedWorkspaces(db, user)).toEqual([
      { workspaceId: solo, name: expect.any(String), memberCount: 1 },
    ]);

    const result = await eraseUserAccount(db, user, { actorId: null, requestId: randomUUID() });
    expect(result).toEqual({ deletedWorkspaceIds: [solo], leftWorkspaceIds: [team] });
    expect(await count("workspaces", "id", solo)).toBe(0);
    expect(await count("companies", "workspace_id", solo)).toBe(0);
    expect(await count("credit_transactions", "workspace_id", solo)).toBe(0);
    expect(await count("workspaces", "id", team)).toBe(1);
    expect(await ownedWorkspaces(db, user)).toEqual([]);
  });

  it("refuses an owner who still has a team", async () => {
    const email = `erase-owner-${randomUUID()}@example.test`;
    const user = await newUser(email);
    const mate = await newUser();
    const team = await newWorkspace([{ userId: user, role: "owner" }, { userId: mate, role: "member" }]);
    const solo = await newWorkspace([{ userId: user, role: "owner" }]);
    await seedPersonal(user, team, email, `g-${user}`);

    expect(await ownedWorkspaces(db, user)).toEqual(
      expect.arrayContaining([
        { workspaceId: team, name: expect.any(String), memberCount: 2 },
        { workspaceId: solo, name: expect.any(String), memberCount: 1 },
      ])
    );

    await expect(eraseUserAccount(db, user, { actorId: user, requestId: null }))
      .rejects.toMatchObject({ statusCode: 409, message: "OWNER_WITH_TEAM" });

    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, user));
    expect(row).toMatchObject({ email, status: "active", isBlocked: false, fullName: "Erase Me" });
    expect(await count("auth_identities", "user_id", user)).toBe(1);
    expect(await count("workspace_members", "user_id", user)).toBe(2);
    expect(await count("workspaces", "id", solo)).toBe(1);
  });

  it("is idempotent", async () => {
    const user = await newUser();
    const owner = await newUser();
    const team = await newWorkspace([{ userId: owner, role: "owner" }, { userId: user, role: "member" }]);
    const solo = await newWorkspace([{ userId: user, role: "owner" }]);

    const first = await eraseUserAccount(db, user, { actorId: user, requestId: null });
    expect(first).toEqual({ deletedWorkspaceIds: [solo], leftWorkspaceIds: [team] });
    const second = await eraseUserAccount(db, user, { actorId: user, requestId: null });
    expect(second).toEqual({ deletedWorkspaceIds: [], leftWorkspaceIds: [] });

    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, user));
    expect(row).toMatchObject({ email: `deleted+${user}@deleted.skout.invalid`, status: "deleted" });
    const audits = await db.select().from(schema.auditLogs)
      .where(and(eq(schema.auditLogs.workspaceId, team), eq(schema.auditLogs.action, "account.erased")));
    expect(audits).toHaveLength(1);
  });

  it("a deleted user cannot sign in again with an old identity", async () => {
    const email = `erase-signin-${randomUUID()}@example.test`;
    const subject = `g-${randomUUID()}`;
    const user = await newUser(email);
    const owner = await newUser();
    const team = await newWorkspace([{ userId: owner, role: "owner" }, { userId: user, role: "member" }]);
    await seedPersonal(user, team, email, subject);

    await eraseUserAccount(db, user, { actorId: user, requestId: null });

    const signedIn = await resolveOrProvisionUser(db, {
      provider: "google", subject, email, emailVerified: true, name: "Back Again",
    });
    userIds.push(signedIn.userId);
    expect(signedIn.userId).not.toBe(user);
    expect(signedIn.workspaceId).not.toBe(team);
    const memberships = await db.select().from(schema.workspaceMembers).where(
      and(eq(schema.workspaceMembers.workspaceId, team), inArray(schema.workspaceMembers.userId, [user, signedIn.userId]))
    );
    expect(memberships).toEqual([]);
    // The old row stays anonymised and the identity now points at the new user.
    const [old] = await db.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, user));
    expect(old?.email).toBe(`deleted+${user}@deleted.skout.invalid`);
    expect(await count("auth_identities", "user_id", user)).toBe(0);

    // A leftover Skout token for the old user id is refused.
    await expect(
      resolveOrProvisionUser(db, { provider: "skout", subject: user, emailVerified: true, sessionId: randomUUID() })
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});
