import { createHash, randomUUID } from "node:crypto";

/**
 * Server-issued previews for Copilot's mutating tools.
 *
 * A mutating tool never runs on the model's say-so. The first call returns a preview and stores
 * the exact arguments here under a random previewId. The action runs only when a person confirms
 * that previewId (the Confirm button → POST /ai/execute-tool), and only for the same workspace and
 * the same user who asked for it. The stored arguments run verbatim; nothing the client or the
 * model sends at confirm time can change them.
 *
 * Process-local on purpose for now: the API runs as a single replica. Losing a preview on restart
 * only means the user asks again; nothing runs without a confirm. Phase C moves this to the
 * `approval_requests` table.
 */
export interface StoredToolPreview {
  previewId: string;
  workspaceId: string;
  userId: string;
  toolName: string;
  args: Record<string, unknown>;
  payloadHash: string;
  expiresAt: number;
}

export const TOOL_PREVIEW_TTL_MS = 10 * 60 * 1000;
const MAX_PREVIEWS = 5_000;

const previews = new Map<string, StoredToolPreview>();

/** Stable hash of the arguments, so an approval is tied to one exact payload. */
export function hashToolPayload(toolName: string, args: Record<string, unknown>): string {
  return createHash("sha256").update(toolName).update("\0").update(stableStringify(args)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

function sweepExpired(now: number) {
  for (const [id, p] of previews) {
    if (p.expiresAt <= now) previews.delete(id);
  }
  // Hard cap so a runaway client cannot grow the map without bound: drop the oldest entries.
  while (previews.size >= MAX_PREVIEWS) {
    const oldest = previews.keys().next().value;
    if (oldest === undefined) break;
    previews.delete(oldest);
  }
}

export function issueToolPreview(input: {
  workspaceId: string;
  userId: string;
  toolName: string;
  args: Record<string, unknown>;
  now?: number;
}): StoredToolPreview {
  const now = input.now ?? Date.now();
  sweepExpired(now);
  const { confirmed: _ignored, ...args } = input.args;
  const stored: StoredToolPreview = {
    previewId: randomUUID(),
    workspaceId: input.workspaceId,
    userId: input.userId,
    toolName: input.toolName,
    args,
    payloadHash: hashToolPayload(input.toolName, args),
    expiresAt: now + TOOL_PREVIEW_TTL_MS,
  };
  previews.set(stored.previewId, stored);
  return stored;
}

export type ConsumePreviewError = "preview_not_found" | "preview_expired" | "preview_not_yours";

/**
 * One-shot: a preview can be confirmed once. A preview that belongs to another workspace or user
 * is reported as not found to the caller's workspace, and is left in place for its owner.
 */
export function consumeToolPreview(input: {
  previewId: string;
  workspaceId: string;
  userId: string;
  now?: number;
}): { ok: true; preview: StoredToolPreview } | { ok: false; error: ConsumePreviewError } {
  const now = input.now ?? Date.now();
  const stored = previews.get(input.previewId);
  if (!stored || stored.workspaceId !== input.workspaceId) return { ok: false, error: "preview_not_found" };
  if (stored.userId !== input.userId) return { ok: false, error: "preview_not_yours" };
  previews.delete(input.previewId);
  if (stored.expiresAt <= now) return { ok: false, error: "preview_expired" };
  // Defence in depth: the stored payload must still hash to what was previewed.
  if (hashToolPayload(stored.toolName, stored.args) !== stored.payloadHash) {
    return { ok: false, error: "preview_not_found" };
  }
  return { ok: true, preview: stored };
}

/** Test-only reset. */
export function clearToolPreviewsForTest() {
  previews.clear();
}
