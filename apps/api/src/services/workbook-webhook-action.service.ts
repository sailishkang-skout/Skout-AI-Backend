import { createHash } from "node:crypto";
import { createLogger } from "@skout/observability";
import { referencedValue, type FormulaCell } from "@skout/shared";
import { guardedPost, mayHaveArrived, type GuardedPostOptions } from "./guarded-post.js";
import { BlockedAddressError, resolvesToBlockedAddress, webhookUrlProblem } from "./webhook-url-guard.js";
import { auditAction, type Action, type ActionContext, type ActionInputs } from "./workbook-actions.service.js";
import type { ColumnShape } from "./workbook-v2-column-config.js";
import { WorkbookV2Error } from "./workbook-v2.service.js";

/**
 * "Send to webhook" (WB2-065; Workbooks PRD ACT-4, SEC-6): POSTs one row's chosen columns to the column's HTTPS
 * address, with Skout's SSRF protection at save, at the start of a run and inside every connection.
 *
 * A row is sent at most once by a run unless it is certain the destination did not take it: it never connected, or it
 * answered 429 or 503. Anything else that goes wrong after connecting is recorded for a person to decide, because
 * sending again could do the thing twice. Every request carries an `Idempotency-Key` that is the same for every try of
 * that row in that run.
 *
 * The address often carries a secret: it is never logged, never put in an error and never shown except as its origin.
 */
const log = createLogger("workbook-webhook-action");

/** How requests leave. Production leaves this empty; tests point it at a local server. */
export const webhookNetwork: Pick<GuardedPostOptions, "resolve" | "isBlocked" | "ca" | "timeoutMs" | "connectTimeoutMs" | "maxResponseBytes"> = {};

export const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_CONNECT_TIMEOUT_MS = 5_000;
export const WEBHOOK_RESPONSE_BYTES = 16 * 1024;
const MAX_PAYLOAD_BYTES = 256 * 1024;

export interface WebhookSettings {
  url: string;
  columns: Array<{ columnId: string; field?: string }>;
}

/** Scheme, host and port: all of an address that may be shown. */
export const webhookOrigin = (url: string) => new URL(url).origin;

const notAllowed = () => new WorkbookV2Error("WEBHOOK_URL_NOT_ALLOWED", 422, "This column's webhook address isn't allowed: it must be a public HTTPS address.");

export async function assertWebhookAllowed(url: string): Promise<void> {
  if (webhookUrlProblem(url) || (await resolvesToBlockedAddress(url, webhookNetwork))) throw notAllowed();
}

/** A row's chosen values, one entry for each chosen column in order, or null when every one is empty. */
export function webhookInputs(settings: WebhookSettings, cells: ReadonlyMap<string, FormulaCell>): ActionInputs | null {
  const values = settings.columns.map((ref) => referencedValue(cells.get(ref.columnId), ref.field));
  if (values.every((value) => value === null)) return null;
  return Object.fromEntries(values.map((value, i) => [String(i), JSON.stringify(value)]));
}

/** The body for one row: only the chosen columns, named as they are in the workbook. */
export function webhookPayload(context: Pick<ActionContext, "workbookId" | "runId">, columnId: string, settings: WebhookSettings, columns: ReadonlyArray<ColumnShape>, rowId: number, inputs: ActionInputs): string {
  const names = new Map(columns.map((c) => [c.id, c.name]));
  const data: Record<string, unknown> = {};
  settings.columns.forEach((ref, i) => {
    const base = `${names.get(ref.columnId) ?? ref.columnId}${ref.field ? `.${ref.field}` : ""}`;
    let key = base;
    // Two columns may share a name; neither may overwrite the other.
    for (let n = 2; Object.hasOwn(data, key); n += 1) key = `${base} (${n})`;
    Object.defineProperty(data, key, { value: JSON.parse(inputs[String(i)] ?? "null"), enumerable: true });
  });
  return JSON.stringify({ event: "workbook.row", workbookId: context.workbookId, columnId, runId: context.runId, rowId, data });
}

export const idempotencyKey = (runId: string, rowId: number) => createHash("sha256").update(`workbook-webhook:${runId}:${rowId}`).digest("hex");

export function webhookAction(context: ActionContext, settings: WebhookSettings, columns: ReadonlyArray<ColumnShape>): Action {
  return {
    async check() {
      await assertWebhookAllowed(settings.url);
      return { target: webhookOrigin(settings.url), binding: "" };
    },
    // Everything that makes a row skip is already known from its cells and the opt-out records.
    async assess() {
      return new Map();
    },
    async execute(_db, row, inputs, commit, attempt) {
      if (webhookUrlProblem(settings.url)) return { outcome: "error", code: "webhook_blocked_address" };
      const body = webhookPayload(context, context.columnId, settings, columns, row.rowId, inputs);
      if (Buffer.byteLength(body) > MAX_PAYLOAD_BYTES) return { outcome: "error", code: "webhook_payload_too_large" };
      // Noted before anything leaves: a worker that stops mid-request must not lead to a second one.
      if (!(await attempt.begin())) return { outcome: "error", code: "webhook_unconfirmed" };

      let status: number;
      try {
        const answer = await guardedPost(
          new URL(settings.url),
          body,
          { "content-type": "application/json", "user-agent": "Skout-Webhook/1.0", "idempotency-key": idempotencyKey(context.runId, row.rowId), "x-skout-event": "workbook.row" },
          { timeoutMs: WEBHOOK_TIMEOUT_MS, connectTimeoutMs: WEBHOOK_CONNECT_TIMEOUT_MS, maxResponseBytes: WEBHOOK_RESPONSE_BYTES, ...webhookNetwork, stopAtLimit: true }
        );
        status = answer.statusCode;
      } catch (error) {
        // The error is never logged: it can name the host and address.
        if (error instanceof BlockedAddressError) {
          log.warn("a workbook webhook resolved to a refused address", { runId: context.runId, rowId: row.rowId });
          return { outcome: "error", code: "webhook_blocked_address" };
        }
        log.warn("a workbook webhook request failed", { runId: context.runId, rowId: row.rowId, sent: mayHaveArrived(error), timedOut: error instanceof Error && error.name === "AbortError" });
        if (mayHaveArrived(error)) return { outcome: "error", code: "webhook_unconfirmed" };
        await attempt.release();
        return { outcome: "retry", code: "webhook_unreachable" };
      }

      if (status >= 200 && status < 300) {
        await commit(async (tx) => {
          await auditAction(tx, context, "send_to_webhook", row.rowId, { destination: webhookOrigin(settings.url), statusCode: String(status) });
          return { outcome: "done", value: "Sent", details: { statusCode: String(status) } };
        });
        return "committed";
      }
      if (status === 429 || status === 503) {
        await attempt.release();
        return { outcome: "retry", code: "webhook_busy" };
      }
      if (status >= 300 && status < 400) return { outcome: "error", code: "webhook_redirect" };
      return { outcome: "error", code: status >= 500 ? "webhook_server_error" : "webhook_rejected" };
    },
  };
}
