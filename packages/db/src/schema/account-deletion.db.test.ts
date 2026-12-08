import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb } from "../index.js";
import { accountDeletionRequests } from "./account-deletion.js";

/** Runs only against a real, migrated Postgres (DATABASE_URL or COPS_TEST_DATABASE_URL). */
const url = process.env.COPS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("account_deletion_requests (Postgres)", () => {
  const { db, sql } = createDb(url ?? "postgresql://unused@localhost:1/unused");
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const users: string[] = [];

  async function user(label: string): Promise<string> {
    const [row] = await sql`insert into users (email) values (${`acctdel-${label}-${stamp}@example.test`}) returning id`;
    users.push(row!.id as string);
    return row!.id as string;
  }
  async function failsWith(run: () => Promise<unknown>): Promise<string> {
    try {
      await run();
      return "no error";
    } catch (e) {
      const err = e as { code?: string; cause?: { code?: string } };
      return err.code ?? err.cause?.code ?? String(e);
    }
  }
  const values = (userId: string) => ({
    userId,
    requesterEmail: `acctdel-${stamp}@example.test`,
    kind: "owner_review" as const,
    status: "pending_review" as const,
    ownedWorkspaces: [{ workspaceId: "00000000-0000-0000-0000-000000000001", name: "W", memberCount: 2 }],
  });

  afterAll(async () => {
    try {
      if (users.length) {
        await sql`delete from account_deletion_requests where user_id = any(${users})`;
        await sql`delete from users where id = any(${users})`;
      }
    } finally {
      await sql.end();
    }
  });

  it("seeds the accounts:delete permission for owner and admin, not cs", async () => {
    const perm = await sql`select category from permissions where key = 'accounts:delete'`;
    expect(perm).toHaveLength(1);
    expect(perm[0]!.category).toBe("ops");
    const roles = await sql`
      select r.key from role_permissions rp join roles r on r.id = rp.role_id
      where rp.permission_key = 'accounts:delete' and r.workspace_id is null`;
    const keys = roles.map((r) => r.key as string);
    expect(keys).not.toContain("cs");
    expect(keys).toEqual(expect.arrayContaining(["owner", "admin"]));
  });

  it("rejects a second open request for the same user", async () => {
    const u = await user("a");
    const [first] = await db.insert(accountDeletionRequests).values(values(u)).returning();
    expect(await failsWith(() => db.insert(accountDeletionRequests).values(values(u)))).toBe("23505");
    await db.update(accountDeletionRequests).set({ status: "cancelled" }).where(eq(accountDeletionRequests.id, first!.id));
    const [again] = await db.insert(accountDeletionRequests).values(values(u)).returning();
    expect(again!.status).toBe("pending_review");
    expect(again!.timing).toBeNull();
  });

  it("counts a needs_review request as open", async () => {
    const u = await user("nr");
    await db.insert(accountDeletionRequests).values({ ...values(u), status: "needs_review" });
    expect(await failsWith(() => db.insert(accountDeletionRequests).values(values(u)))).toBe("23505");
    expect(await failsWith(() => db.insert(accountDeletionRequests).values({ ...values(u), status: "approved" }))).toBe("23505");
  });

  it("keeps the row when the requester is deleted (user_id set null)", async () => {
    const u = await user("b");
    const [row] = await db.insert(accountDeletionRequests).values(values(u)).returning();
    await sql`delete from users where id = ${u}`;
    const [after] = await db.select().from(accountDeletionRequests).where(eq(accountDeletionRequests.id, row!.id));
    expect(after!.userId).toBeNull();
    await sql`delete from account_deletion_requests where id = ${row!.id}`;
  });
});
