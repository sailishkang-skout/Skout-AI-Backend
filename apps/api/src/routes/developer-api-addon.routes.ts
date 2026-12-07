import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { assertStepUp } from "@skout/auth";
import { HttpError, requireWorkspaceId } from "../utils/http.js";
import { sendMail } from "../services/mail.service.js";
import {
  canApproveAddon,
  decideAsWorkspaceAdmin,
  getAddonStatus,
  requestAddon,
} from "../services/public-api-addon.service.js";
import {
  notifyAdminsOfAddonRequest,
  notifyRequesterOfAddonDecision,
} from "../services/public-api-addon-notify.service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const requestBody = z
  .object({
    note: z.string().max(1000).optional(),
    accept_terms: z.boolean().optional(),
    terms_version: z.string().max(40).optional(),
  })
  .strict();
const approveBody = z
  .object({ accept_terms: z.boolean(), terms_version: z.string().max(40) })
  .strict();
const rejectBody = z.object({ reason: z.string().max(1000) }).strict();

type IdParams = { Params: { id: string } };

/**
 * The API add-on, app side (PAPI-020, ADD-1 to ADD-4, with the approval flow that replaced the Owner
 * self-serve switch). Session auth.
 * - GET  /api/v1/developer/api-addon                       status and the latest request, any member
 * - POST /api/v1/developer/api-addon/request               any member asks; an Admin's request also
 *                                                          accepts the terms (step-up required) and goes
 *                                                          straight to Skout ops
 * - POST /api/v1/developer/api-addon/requests/:id/approve  workspace Admin, accepts the terms, step-up
 * - POST /api/v1/developer/api-addon/requests/:id/reject   workspace Admin, with a reason
 * Skout ops give the final approval in CustomerOps (cops-api-addon.routes.ts), which enables the add-on.
 */
export async function developerApiAddonRoutes(app: FastifyInstance) {
  const ctx = (request: FastifyRequest) => {
    const workspaceId = requireWorkspaceId(request);
    if (!app.db) throw new HttpError("Database unavailable", 503);
    const userId = request.userId;
    if (!userId) throw new HttpError("Missing user context", 401);
    return {
      db: app.db,
      workspaceId,
      userId,
      role: request.role as string | undefined,
      ip: request.ip ?? null,
    };
  };
  const parse = <T>(schema: z.ZodType<T>, body: unknown): T => {
    const parsed = schema.safeParse(body ?? {});
    if (!parsed.success)
      throw new HttpError("invalid_request", 422, {
        message: parsed.error.issues[0]?.message ?? "Invalid request",
      });
    return parsed.data;
  };
  /** Accepting the API terms on the workspace's behalf needs a fresh re-authentication (D7). */
  const requireStepUp = (request: FastifyRequest) => {
    const secret = app.config.STEP_UP_SIGNING_SECRET;
    if (!secret)
      throw new HttpError(
        "Step-up re-authentication is not configured, so the API add-on can't be approved",
        503,
      );
    assertStepUp(request.headers, secret, request.userId!);
  };
  const appUrl = () => app.config.INVITE_BASE_URL ?? app.config.FRONTEND_URL;
  const send = (m: Parameters<typeof sendMail>[1]) => sendMail(app.config, m);

  app.get("/developer/api-addon", async (request) => {
    const { db, workspaceId, userId } = ctx(request);
    return getAddonStatus(db, workspaceId, userId);
  });

  app.post("/developer/api-addon/request", async (request, reply) => {
    const c = ctx(request);
    const body = parse(requestBody, request.body);
    if (canApproveAddon(c.role)) requireStepUp(request);
    const created = await requestAddon(c.db, {
      workspaceId: c.workspaceId,
      userId: c.userId,
      role: c.role,
      note: body.note,
      acceptTerms: body.accept_terms,
      termsVersion: body.terms_version,
      ip: c.ip,
    });
    if (created.status === "pending_workspace_admin")
      await notifyAdminsOfAddonRequest(c.db, send, created, appUrl());
    return reply.status(201).send({ data: created });
  });

  app.post<IdParams>(
    "/developer/api-addon/requests/:id/approve",
    async (request) => {
      const c = ctx(request);
      if (!UUID.test(request.params.id))
        throw new HttpError("not_found", 404, {
          message: "Request not found.",
        });
      if (!canApproveAddon(c.role))
        throw new HttpError(
          "Only a workspace owner or admin can approve API add-on requests",
          403,
        );
      const body = parse(approveBody, request.body);
      requireStepUp(request);
      const decided = await decideAsWorkspaceAdmin(c.db, {
        workspaceId: c.workspaceId,
        userId: c.userId,
        role: c.role,
        requestId: request.params.id,
        approve: true,
        acceptTerms: body.accept_terms,
        termsVersion: body.terms_version,
        ip: c.ip,
      });
      return { data: decided };
    },
  );

  app.post<IdParams>(
    "/developer/api-addon/requests/:id/reject",
    async (request) => {
      const c = ctx(request);
      if (!UUID.test(request.params.id))
        throw new HttpError("not_found", 404, {
          message: "Request not found.",
        });
      if (!canApproveAddon(c.role))
        throw new HttpError(
          "Only a workspace owner or admin can reject API add-on requests",
          403,
        );
      const body = parse(rejectBody, request.body);
      const decided = await decideAsWorkspaceAdmin(c.db, {
        workspaceId: c.workspaceId,
        userId: c.userId,
        role: c.role,
        requestId: request.params.id,
        approve: false,
        reason: body.reason,
        ip: c.ip,
      });
      await notifyRequesterOfAddonDecision(c.db, send, decided, appUrl());
      return { data: decided };
    },
  );
}
