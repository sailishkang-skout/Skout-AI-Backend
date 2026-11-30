import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "@skout/db";
import { getMemberPermissions } from "@skout/auth";
import {
  copsErrorBody,
  copsErrorStatus,
  resolveCorrelationId,
} from "@skout/shared";
import { requireAnyCopsPermission } from "../services/cops-platform.service.js";
import { opsAccessState } from "../services/ops-access.service.js";
import { HttpError } from "../utils/http.js";
import { AdminConfigError } from "../services/cops-admin-config.service.js";

/**
 * Gate for the CustomerOps public API routes (add-on approvals, per-workspace API settings, prices,
 * keys, abuse). These change what a customer's API can do, so they must come from Skout staff, never
 * from the customer: besides the permission, the caller needs ops:access in the Skout workspace even
 * where the shared ops-access guard only logs (shadow mode). Customer Owners and Admins hold every
 * catalog permission, so the permission alone is not enough.
 */
export function publicApiOpsGate(
  app: FastifyInstance,
  db: Db,
  permissions: readonly string[] = ["access:manage"],
) {
  const permissionGate = requireAnyCopsPermission(permissions, (ws, user) =>
    getMemberPermissions(db, ws, user),
  );
  const staffOnly = async (request: FastifyRequest, reply: FastifyReply) => {
    const state =
      request.workspaceId && request.userId
        ? await opsAccessState(
            db,
            app.config,
            request.workspaceId,
            request.userId,
          )
        : null;
    if (state?.internalWorkspace && state.hasPermission) return;
    const requestId = resolveCorrelationId(request.headers["x-request-id"]);
    return reply.status(403).send(
      copsErrorBody({
        code: "FORBIDDEN",
        message:
          "Only Skout staff with Ops access can manage customers' API access.",
        requestId,
      }),
    );
  };
  return [staffOnly, permissionGate];
}

const CODE_BY_STATUS: Record<number, string> = {
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "BUSINESS_STATE_CONFLICT",
  422: "VALIDATION_FAILED",
};

/** Runs a CustomerOps handler, turning a service HttpError into the CustomerOps error body. */
export async function copsRun<T>(
  reply: FastifyReply,
  requestId: string,
  fn: () => Promise<T>,
) {
  try {
    return { data: await fn() };
  } catch (err) {
    if (err instanceof HttpError) {
      const code = CODE_BY_STATUS[err.statusCode] ?? "VALIDATION_FAILED";
      const message =
        (err.details as { message?: string } | undefined)?.message ??
        err.message;
      return reply
        .status(copsErrorStatus(code))
        .send(copsErrorBody({ code, message, requestId }));
    }
    if (err instanceof AdminConfigError) {
      return reply
        .status(err.status)
        .send(
          copsErrorBody({
            code: err.code,
            message: err.message,
            requestId,
            details: err.details,
          }),
        );
    }
    throw err;
  }
}

export const COPS_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function copsInvalid(
  reply: FastifyReply,
  requestId: string,
  message: string,
  status = 422,
) {
  const code = status === 404 ? "NOT_FOUND" : "VALIDATION_FAILED";
  return reply.status(status).send(copsErrorBody({ code, message, requestId }));
}
