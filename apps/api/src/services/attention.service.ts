import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedById } from "@skout/db";

const { attentionItems } = schema;

/**
 * Phase D / N2 (review §14) — the attention queue. Producers call raiseAttention from event
 * consumers and sweeps; people work the list. Alert fatigue is handled here, not by producers:
 *  - one open item per (workspace, dedupe key): repeats bump the score and refresh it instead of
 *    adding rows;
 *  - an item a person dismissed is not raised again for DISMISS_SUPPRESSION_DAYS;
 *  - the list shows at most LIST_LIMIT, highest score first.
 */
export const DISMISS_SUPPRESSION_DAYS = 14;
const LIST_LIMIT = 50;

export type AttentionReason =
  | "meeting_requested"
  | "reply_needs_response"
  | "buying_signal"
  | "risk_signal"
  | "email_bounced"
  | "possible_duplicate";

export interface RaiseAttentionInput {
  workspaceId: string;
  assigneeUserId?: string | null;
  entityType: "contact" | "deal" | "company" | "prospect" | "sequence";
  entityId: string;
  title: string;
  reasonCode: AttentionReason;
  detail?: Record<string, unknown>;
  score: number;
  sourceEventId?: string | null;
  dedupeKey: string;
}

export type AttentionRow = typeof attentionItems.$inferSelect;

/** Raises or refreshes an item. Returns null when suppressed because someone recently dismissed it. */
export async function raiseAttention(db: Db, input: RaiseAttentionInput): Promise<AttentionRow | null> {
  const since = new Date(Date.now() - DISMISS_SUPPRESSION_DAYS * 24 * 60 * 60 * 1000);
  const [dismissed] = await db
    .select({ id: attentionItems.id })
    .from(attentionItems)
    .where(
      and(
        eq(attentionItems.workspaceId, input.workspaceId),
        eq(attentionItems.dedupeKey, input.dedupeKey),
        eq(attentionItems.status, "dismissed"),
        gte(attentionItems.resolvedAt, since)
      )
    )
    .limit(1);
  if (dismissed) return null;

  const score = Math.max(0, Math.min(100, Math.round(input.score)));
  const [row] = await db
    .insert(attentionItems)
    .values({
      workspaceId: input.workspaceId,
      assigneeUserId: input.assigneeUserId ?? null,
      entityType: input.entityType,
      entityId: input.entityId,
      title: input.title,
      reasonCode: input.reasonCode,
      detail: input.detail ?? {},
      score,
      sourceEventId: input.sourceEventId ?? null,
      dedupeKey: input.dedupeKey,
    })
    .onConflictDoUpdate({
      target: [attentionItems.workspaceId, attentionItems.dedupeKey],
      targetWhere: sql`${attentionItems.status} in ('open', 'snoozed')`,
      set: {
        title: input.title,
        detail: input.detail ?? {},
        score: sql`greatest(${attentionItems.score}, ${score})`,
        sourceEventId: input.sourceEventId ?? null,
        updatedAt: new Date(),
      },
    })
    .returning();
  return row ?? null;
}

/** Open items for this person (theirs and unassigned), plus snoozed ones whose time has come. */
export async function listAttention(db: Db, workspaceId: string, userId: string): Promise<AttentionRow[]> {
  const now = new Date();
  return db
    .select()
    .from(attentionItems)
    .where(
      and(
        eq(attentionItems.workspaceId, workspaceId),
        or(isNull(attentionItems.assigneeUserId), eq(attentionItems.assigneeUserId, userId)),
        or(
          eq(attentionItems.status, "open"),
          and(eq(attentionItems.status, "snoozed"), lte(attentionItems.snoozedUntil, now))
        )
      )
    )
    .orderBy(desc(attentionItems.score), desc(attentionItems.updatedAt))
    .limit(LIST_LIMIT);
}

export async function resolveAttention(
  db: Db,
  input: { workspaceId: string; id: string; userId: string; action: "done" | "dismiss" | "snooze"; snoozeUntil?: Date }
): Promise<AttentionRow | null> {
  const set =
    input.action === "snooze"
      ? { status: "snoozed", snoozedUntil: input.snoozeUntil ?? new Date(Date.now() + 24 * 60 * 60 * 1000), updatedAt: new Date() }
      : { status: input.action === "done" ? "done" : "dismissed", resolvedBy: input.userId, resolvedAt: new Date(), updatedAt: new Date() };
  const [row] = await db
    .update(attentionItems)
    .set(set)
    .where(and(scopedById(attentionItems, input.workspaceId, input.id), inArray(attentionItems.status, ["open", "snoozed"])))
    .returning();
  return row ?? null;
}

/** Closes open items about a thing that has been dealt with elsewhere (e.g. the meeting got booked). */
export async function closeAttentionByKey(db: Db, workspaceId: string, dedupeKey: string): Promise<void> {
  await db
    .update(attentionItems)
    .set({ status: "done", resolvedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(attentionItems.workspaceId, workspaceId), eq(attentionItems.dedupeKey, dedupeKey), inArray(attentionItems.status, ["open", "snoozed"])));
}
