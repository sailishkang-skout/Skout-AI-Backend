import { createHash } from "node:crypto";
import { and, desc, eq, inArray, lte, or, isNull, sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedById } from "@skout/db";

const { approvalRequests } = schema;

/**
 * Phase C / R11 (review §9.2) — actions waiting for a person, in one table.
 *
 * An approval is bound to the exact payload it was raised for (payload_hash). Claiming it
 * re-hashes the stored payload, checks expiry and who may decide, and moves pending → approved in
 * one conditional update, so two clicks cannot both run it. The caller then runs the action and
 * records the outcome with completeApproval.
 */

export type ApprovalKind = "send" | "enroll" | "crm_change" | "enrichment_spend" | "plan" | "workflow_step" | "content";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "executed" | "failed";
export type ApprovalRow = typeof approvalRequests.$inferSelect;

export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
/** Copilot previews: the person is looking at it now. */
export const COPILOT_APPROVAL_TTL_MS = 10 * 60 * 1000;

export function hashPayload(actionKey: string, payload: Record<string, unknown>): string {
  return createHash("sha256").update(actionKey).update("\0").update(stableStringify(payload)).digest("hex");
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export interface CreateApprovalInput {
  workspaceId: string;
  kind: ApprovalKind;
  actionKey: string;
  policyKey: string;
  requestedBy: { type: "user" | "agent" | "system"; id: string | null };
  /** Only this person may decide it (e.g. the user who asked Copilot). */
  decidableByUserId?: string | null;
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  rationale?: string | null;
  policyDecisionId?: string | null;
  requiredPermission?: string | null;
  correlationId?: string | null;
  ttlMs?: number;
}

export async function createApprovalRequest(db: Db, input: CreateApprovalInput): Promise<ApprovalRow> {
  const { confirmed: _never, ...payload } = input.payload;
  const [row] = await db
    .insert(approvalRequests)
    .values({
      workspaceId: input.workspaceId,
      kind: input.kind,
      actionKey: input.actionKey,
      policyKey: input.policyKey,
      requestedByType: input.requestedBy.type,
      requestedById: input.requestedBy.id,
      decidableByUserId: input.decidableByUserId ?? null,
      payload,
      payloadHash: hashPayload(input.actionKey, payload),
      preview: input.preview,
      rationale: input.rationale ?? null,
      policyDecisionId: input.policyDecisionId ?? null,
      requiredPermission: input.requiredPermission ?? null,
      correlationId: input.correlationId ?? null,
      expiresAt: new Date(Date.now() + (input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS)),
    })
    .returning();
  return row!;
}

export type ClaimError = "not_found" | "not_yours" | "expired" | "not_pending" | "payload_changed";

/**
 * pending → approved, once. A request that belongs to another workspace reads as not found;
 * one reserved for another person is refused and stays pending for them.
 */
export async function claimApproval(
  db: Db,
  input: { workspaceId: string; approvalId: string; userId: string; reason?: string | null }
): Promise<{ ok: true; approval: ApprovalRow } | { ok: false; error: ClaimError }> {
  const [row] = await db.select().from(approvalRequests).where(scopedById(approvalRequests, input.workspaceId, input.approvalId)).limit(1);
  if (!row) return { ok: false, error: "not_found" };
  if (row.decidableByUserId && row.decidableByUserId !== input.userId) return { ok: false, error: "not_yours" };
  if (row.status !== "pending") return { ok: false, error: "not_pending" };
  if (row.expiresAt.getTime() <= Date.now()) {
    await db
      .update(approvalRequests)
      .set({ status: "expired" })
      .where(and(eq(approvalRequests.id, row.id), eq(approvalRequests.status, "pending")));
    return { ok: false, error: "expired" };
  }
  if (hashPayload(row.actionKey, row.payload as Record<string, unknown>) !== row.payloadHash) {
    return { ok: false, error: "payload_changed" };
  }
  const [claimed] = await db
    .update(approvalRequests)
    .set({ status: "approved", decidedBy: input.userId, decidedAt: new Date(), decisionReason: input.reason ?? null })
    .where(and(eq(approvalRequests.id, row.id), eq(approvalRequests.status, "pending")))
    .returning();
  if (!claimed) return { ok: false, error: "not_pending" };
  return { ok: true, approval: claimed };
}

/** Records what happened after an approved action ran. */
export async function completeApproval(db: Db, approvalId: string, outcome: { status: "executed" | "failed"; result: unknown }): Promise<void> {
  await db
    .update(approvalRequests)
    .set({ status: outcome.status, result: (outcome.result ?? null) as Record<string, unknown> | null })
    .where(and(eq(approvalRequests.id, approvalId), eq(approvalRequests.status, "approved")));
}

export async function rejectApproval(
  db: Db,
  input: { workspaceId: string; approvalId: string; userId: string; reason?: string | null }
): Promise<{ ok: true } | { ok: false; error: "not_found" | "not_yours" | "not_pending" }> {
  const [row] = await db.select().from(approvalRequests).where(scopedById(approvalRequests, input.workspaceId, input.approvalId)).limit(1);
  if (!row) return { ok: false, error: "not_found" };
  if (row.decidableByUserId && row.decidableByUserId !== input.userId) return { ok: false, error: "not_yours" };
  const [done] = await db
    .update(approvalRequests)
    .set({ status: "rejected", decidedBy: input.userId, decidedAt: new Date(), decisionReason: input.reason ?? null })
    .where(and(eq(approvalRequests.id, row.id), eq(approvalRequests.status, "pending")))
    .returning({ id: approvalRequests.id });
  return done ? { ok: true } : { ok: false, error: "not_pending" };
}

/** Marks a pending request settled elsewhere (e.g. a held rule run approved from the rules page). */
export async function settleApprovalByPayload(
  db: Db,
  workspaceId: string,
  actionKey: string,
  match: Record<string, string>,
  outcome: { status: ApprovalStatus; userId?: string | null }
): Promise<void> {
  const conditions = Object.entries(match).map(([k, v]) => sql`${approvalRequests.payload}->>${k} = ${v}`);
  await db
    .update(approvalRequests)
    .set({ status: outcome.status, decidedBy: outcome.userId ?? null, decidedAt: new Date() })
    .where(
      and(
        eq(approvalRequests.workspaceId, workspaceId),
        eq(approvalRequests.actionKey, actionKey),
        inArray(approvalRequests.status, ["pending", "approved"]),
        ...conditions
      )
    );
}

/** Pending requests a member can act on: ones reserved for them, and unreserved ones. Expired ones are closed first. */
export async function listPendingApprovals(db: Db, workspaceId: string, userId: string, limit = 100): Promise<ApprovalRow[]> {
  await db
    .update(approvalRequests)
    .set({ status: "expired" })
    .where(and(eq(approvalRequests.workspaceId, workspaceId), eq(approvalRequests.status, "pending"), lte(approvalRequests.expiresAt, new Date())));
  return db
    .select()
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.workspaceId, workspaceId),
        eq(approvalRequests.status, "pending"),
        or(isNull(approvalRequests.decidableByUserId), eq(approvalRequests.decidableByUserId, userId))
      )
    )
    .orderBy(desc(approvalRequests.createdAt))
    .limit(limit);
}
