import { and, eq, isNull, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { recordPrivilegedAction } from "@skout/auth";
import { nextUtcMonthStart, utcMonthStart } from "./api-limits.service.js";
import { WorkbookV2Error, type WorkbookActor } from "./workbook-v2.service.js";

/**
 * Monthly limits on workbook Data Credit spend (WB2-033, PRD RUN-8): one for the workspace and one per member. A
 * month is the UTC calendar month, as for the public API's caps. What counts is what the ledger shows workbooks
 * charged in the month, less refunds of those charges, plus what is still reserved.
 */
const { workbookCreditLimits, workspaceMembers, users } = schema;

export type LimitScope = "workspace" | "member";

/** Net credits workbooks charged since `since`: all of the workspace's, or those of runs one member started. */
export async function workbookSpend(db: Db, workspaceId: string, since: Date, userId?: string): Promise<number> {
  const rows = (await db.execute(sql`
    WITH charges AS (
      SELECT t.id, t.amount FROM credit_transactions t
      WHERE t.workspace_id = ${workspaceId} AND t.action LIKE 'workbook.%' AND t.kind = 'consume'
        AND t.created_at >= ${since.toISOString()}::timestamptz
        ${userId ? sql`AND t.actor_type = 'user' AND t.actor_id = ${userId}` : sql``}
    )
    SELECT (-(coalesce((SELECT sum(amount) FROM charges), 0)
      + coalesce((SELECT sum(c.amount) FROM credit_transactions c JOIN charges ON c.compensates_id = charges.id), 0)))::int AS spent
  `)) as unknown as Array<{ spent: number }>;
  return Math.max(0, Number(rows[0]?.spent ?? 0));
}

async function limitsOf(db: Db, workspaceId: string, userId: string | null) {
  const rows = await db.select({ userId: workbookCreditLimits.userId, monthlyLimit: workbookCreditLimits.monthlyLimit }).from(workbookCreditLimits).where(eq(workbookCreditLimits.workspaceId, workspaceId));
  return {
    workspace: rows.find((r) => r.userId === null)?.monthlyLimit,
    member: userId ? rows.find((r) => r.userId === userId)?.monthlyLimit : undefined,
  };
}

/**
 * Refuses spending `amount` more when it would pass the workspace's limit or the member's. `held` is what other
 * reservations still hold. Call it while holding the workspace wallet lock, in the transaction that then reserves or
 * charges: that lock is what stops two chunks both fitting into the same room.
 */
export async function assertWithinWorkbookLimits(
  db: Db,
  input: { workspaceId: string; userId: string | null; amount: number; held?: { workspace: number; member: number } },
  now = new Date()
): Promise<void> {
  const limits = await limitsOf(db, input.workspaceId, input.userId);
  const since = utcMonthStart(now);
  for (const scope of ["workspace", "member"] as const) {
    const limit = limits[scope];
    if (limit === undefined) continue;
    const spent = await workbookSpend(db, input.workspaceId, since, scope === "member" ? input.userId! : undefined);
    const held = input.held?.[scope] ?? 0;
    if (spent + held + input.amount <= limit) continue;
    const whose = scope === "workspace" ? "The workspace's" : "Your";
    const resets = nextUtcMonthStart(now);
    throw new WorkbookV2Error(
      "CREDIT_LIMIT_REACHED",
      409,
      `${whose} monthly workbook limit of ${limit} Data Credits doesn't cover ${input.amount} more: ${spent} used${held ? ` and ${held} reserved` : ""}. It resets on ${resets.toISOString().slice(0, 10)}, or an admin can raise it.`,
      { scope, limit, spent, held, requested: input.amount, remaining: Math.max(0, limit - spent - held), resetsAt: resets.toISOString() }
    );
  }
}

export async function readWorkbookCreditLimits(db: Db, workspaceId: string, now = new Date()) {
  const since = utcMonthStart(now);
  const rows = await db
    .select({ userId: workbookCreditLimits.userId, monthlyLimit: workbookCreditLimits.monthlyLimit, email: users.email })
    .from(workbookCreditLimits)
    .leftJoin(users, eq(users.id, workbookCreditLimits.userId))
    // A limit left by someone no longer in the workspace is not shown.
    .leftJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, workbookCreditLimits.workspaceId), eq(workspaceMembers.userId, workbookCreditLimits.userId)))
    .where(and(eq(workbookCreditLimits.workspaceId, workspaceId), sql`(${workbookCreditLimits.userId} IS NULL OR ${workspaceMembers.userId} IS NOT NULL)`));
  const members = await Promise.all(
    rows
      .filter((r) => r.userId !== null)
      .sort((a, b) => (a.email ?? "").localeCompare(b.email ?? ""))
      .map(async (r) => ({ userId: r.userId!, email: r.email, monthlyLimit: r.monthlyLimit, spent: await workbookSpend(db, workspaceId, since, r.userId!) }))
  );
  return {
    periodStart: since.toISOString(),
    resetsAt: nextUtcMonthStart(now).toISOString(),
    workspace: { monthlyLimit: rows.find((r) => r.userId === null)?.monthlyLimit ?? null, spent: await workbookSpend(db, workspaceId, since) },
    members,
  };
}

/**
 * Sets (or with null, removes) the workspace's limit, or a member's. The caller has checked the person making the
 * change is an admin of `actor.workspaceId`. A change applies to the next chunk of runs already under way.
 */
export async function setWorkbookCreditLimit(db: Db, actor: WorkbookActor, memberId: string | null, monthlyLimit: number | null): Promise<void> {
  await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    // The wallet lock reservations and charges take, so a change never lands in the middle of one.
    await tx.insert(schema.creditBalances).values({ workspaceId: actor.workspaceId, balance: 0 }).onConflictDoNothing();
    await tx.select({ id: schema.creditBalances.workspaceId }).from(schema.creditBalances).where(eq(schema.creditBalances.workspaceId, actor.workspaceId)).for("update");
    if (memberId) {
      const [member] = await tx
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, actor.workspaceId), eq(workspaceMembers.userId, memberId)))
        .limit(1);
      if (!member) throw new WorkbookV2Error("NOT_FOUND", 404, "Member not found");
    }
    const target = and(eq(workbookCreditLimits.workspaceId, actor.workspaceId), memberId ? eq(workbookCreditLimits.userId, memberId) : isNull(workbookCreditLimits.userId));
    const [before] = await tx.select({ monthlyLimit: workbookCreditLimits.monthlyLimit }).from(workbookCreditLimits).where(target).limit(1);
    if ((before?.monthlyLimit ?? null) === monthlyLimit) return;
    if (monthlyLimit === null) await tx.delete(workbookCreditLimits).where(target);
    else if (before) await tx.update(workbookCreditLimits).set({ monthlyLimit, updatedBy: actor.userId, updatedAt: new Date() }).where(target);
    else await tx.insert(workbookCreditLimits).values({ workspaceId: actor.workspaceId, userId: memberId, monthlyLimit, updatedBy: actor.userId });
    await recordPrivilegedAction(tx, {
      workspaceId: actor.workspaceId,
      actorId: actor.userId ?? undefined,
      action: "workbook.credit_limit.set",
      entityType: "workbook_credit_limit",
      entityId: memberId ?? actor.workspaceId,
      beforeState: { scope: memberId ? "member" : "workspace", monthlyLimit: before?.monthlyLimit ?? null },
      afterState: { scope: memberId ? "member" : "workspace", monthlyLimit },
    });
  });
}
