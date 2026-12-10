import { canGrantOpsAccess } from "../services/ops-access.service.js";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { schema } from "@skout/db";
import { createTeamService, transferOwnership } from "../services/team.service.js";
import { sendMail, buildInviteEmail } from "../services/mail.service.js";
import { errorResponse, HttpError } from "../utils/http.js";
import { enforcePermission } from "@skout/auth";
import type { WorkspaceRole } from "../services/team.service.js";
import { writeCopsAudit } from "../services/cops-platform.service.js";
import { resolveCorrelationId } from "@skout/shared";
import { productAppUrl } from "../services/cops-onboarding.service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function teamRoutes(app: FastifyInstance) {
  function teamSvc() {
    if (!app.db) throw new HttpError("Database not available", 500);
    return createTeamService(app.db);
  }

  // §5.1 / §11.1 — fine-grained RBAC shadow check for team-management actions. The role checks
  // already inside team.service.ts (updateMemberRole/removeMember/inviteMember/revokeInvite,
  // each passed the caller's request.role) are what actually enforce access today — unchanged.
  // This is shadow-mode by default (RBAC_ENFORCEMENT_ENABLED unset): see enforcePermission's own
  // doc comment for why enforcing before backfill-rbac.ts has run would deny every request.
  // "team:manage" has been in the permission catalog since the RBAC tables were added but had
  // no call site anywhere in the API until now.
  async function shadowCheckTeamManage(workspaceId: string, userId: string | undefined, action: string) {
    if (!app.db || !userId) return;
    await enforcePermission(app.db, workspaceId, userId, "team:manage", {
      enforce: app.config.RBAC_ENFORCEMENT_ENABLED,
      onShadowDeny: (info) => app.log.warn(info, `RBAC shadow-mode: team:manage would have been denied (${action})`),
    });
  }

  // ── Members ───────────────────────────────────────────────────────────────

  // GET /team/members — list all members (any authenticated member)
  app.get("/team/members", async (request, reply) => {
    if (!request.workspaceId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    const members = await teamSvc().listMembers(request.workspaceId);
    return reply.send({ data: members });
  });

  // PATCH /team/members/:userId/role — update a member's role (owner only)
  app.patch<{ Params: { userId: string }; Body: { role: WorkspaceRole } }>(
    "/team/members/:userId/role",
    async (request, reply) => {
      if (!request.workspaceId || !request.userId) {
        return reply.code(401).send(errorResponse("Unauthorized", 401));
      }
      await shadowCheckTeamManage(request.workspaceId, request.userId, "update-member-role");
      const { role } = request.body;
      const updated = await teamSvc().updateMemberRole(
        request.workspaceId,
        request.params.userId,
        role,
        request.userId,
        request.role
      );
      return reply.send({ data: updated });
    }
  );

  // PUT /team/members/:userId/enrichment-run — let one member run workbook columns, or take it back (owner/admin)
  app.put<{ Params: { userId: string }; Body: { allowed?: unknown } }>(
    "/team/members/:userId/enrichment-run",
    async (request, reply) => {
      if (!request.workspaceId || !request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
      if (!UUID.test(request.params.userId)) return reply.code(404).send(errorResponse("Member not found.", 404));
      const { allowed } = request.body ?? {};
      if (typeof allowed !== "boolean") return reply.code(422).send(errorResponse("allowed must be true or false.", 422));
      await shadowCheckTeamManage(request.workspaceId, request.userId, "set-member-enrichment-run");
      const updated = await teamSvc().setMemberEnrichmentRun(request.workspaceId, request.params.userId, allowed, request.userId, request.role);
      return reply.send({ data: updated });
    }
  );

  // POST /team/transfer-ownership — hand the workspace to another member; the caller becomes admin (owner only)
  app.post<{ Body: { toUserId?: string } }>("/team/transfer-ownership", async (request, reply) => {
    if (!request.workspaceId || !request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (request.role !== "owner") return reply.code(403).send(errorResponse("Requires role: owner", 403));
    if (!app.db) return reply.code(500).send(errorResponse("Database not available", 500));
    const toUserId = request.body?.toUserId;
    if (typeof toUserId !== "string" || !UUID.test(toUserId)) {
      return reply.code(400).send(errorResponse("toUserId must be a user id", 400));
    }
    await shadowCheckTeamManage(request.workspaceId, request.userId, "transfer-ownership");
    await transferOwnership(app.db, {
      workspaceId: request.workspaceId,
      fromUserId: request.userId,
      toUserId,
      actorId: request.userId,
    });
    await writeCopsAudit(app.db, {
      tenantId: request.workspaceId,
      actor: { type: "user", id: request.userId },
      entityType: "workspace",
      entityId: request.workspaceId,
      action: "team.ownership_transferred",
      after: { workspaceId: request.workspaceId, fromUserId: request.userId, toUserId },
      correlationId: resolveCorrelationId(request.headers["x-request-id"]),
      sourceChannel: "api",
    });
    return reply.send({ data: { ok: true } });
  });

  // POST /team/members/:userId/deactivate | /reactivate — turn sign-in off or on (owner or admin), with a reason.
  for (const [path, status] of [["deactivate", "deactivated"], ["reactivate", "active"]] as const) {
    app.post<{ Params: { userId: string }; Body: { reason?: string } }>(`/team/members/:userId/${path}`, async (request, reply) => {
      if (!request.workspaceId || !request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
      const reason = typeof request.body?.reason === "string" ? request.body.reason.trim() : "";
      if (!reason) return reply.code(422).send(errorResponse("A reason is required", 422));
      if (!UUID.test(request.params.userId)) return reply.code(404).send(errorResponse("Member not found.", 404));
      await shadowCheckTeamManage(request.workspaceId, request.userId, `${path}-member`);
      const result = await teamSvc().setMemberStatus(request.workspaceId, request.params.userId, request.userId, request.role, status);
      if (result.changed && app.db) {
        await writeCopsAudit(app.db, {
          tenantId: request.workspaceId,
          actor: { type: "user", id: request.userId },
          entityType: "workspace_member",
          entityId: request.params.userId,
          action: `member.${status}`,
          before: { status: result.before },
          after: { status },
          reason: reason.slice(0, 1000),
          correlationId: resolveCorrelationId(request.headers["x-request-id"]),
          sourceChannel: "api",
        });
      }
      return reply.send({ data: { userId: result.userId, status: result.status } });
    });
  }

  // DELETE /team/members/:userId — remove a member (owner or admin)
  app.delete<{ Params: { userId: string } }>(
    "/team/members/:userId",
    async (request, reply) => {
      if (!request.workspaceId || !request.userId) {
        return reply.code(401).send(errorResponse("Unauthorized", 401));
      }
      await shadowCheckTeamManage(request.workspaceId, request.userId, "remove-member");
      await teamSvc().removeMember(
        request.workspaceId,
        request.params.userId,
        request.userId,
        request.role
      );
      return reply.code(204).send();
    }
  );

  // ── Invites ───────────────────────────────────────────────────────────────

  // GET /team/invites — list pending invites (owner or admin)
  app.get("/team/invites", async (request, reply) => {
    if (!request.workspaceId || !request.role) {
      return reply.code(401).send(errorResponse("Unauthorized", 401));
    }
    if (!["owner", "admin"].includes(request.role)) {
      return reply.code(403).send(errorResponse("Requires role: owner or admin", 403));
    }
    const invites = await teamSvc().listPendingInvites(request.workspaceId);
    return reply.send({ data: invites });
  });

  // POST /team/invites — create invite (owner or admin)
  app.post<{ Body: { email: string; role: WorkspaceRole; app?: "customerops"; ops_access?: boolean } }>(
    "/team/invites",
    async (request, reply) => {
      if (!request.workspaceId || !request.userId) {
        return reply.code(401).send(errorResponse("Unauthorized", 401));
      }
      await shadowCheckTeamManage(request.workspaceId, request.userId, "create-invite");
      const { email, role } = request.body;
      // COPS-15: Ops access can ride on an invite only from the ops portal, by an Owner/Admin who
      // holds it themselves (chain of trust: a customer workspace never has a holder).
      const wantsOps = request.body.ops_access === true;
      if (wantsOps) {
        const may = request.body.app === "customerops" && !!app.db && (await canGrantOpsAccess(app.db, app.config, request.workspaceId!, request.userId!, String(request.role ?? "")));
        if (!may) {
          return reply.code(403).send(errorResponse("Only an Owner or Admin of the Skout workspace who has Ops access can invite with Ops access", 403));
        }
      }
      if (!email || typeof email !== "string") {
        return reply.code(400).send(errorResponse("email is required", 400));
      }

      const svc = teamSvc();
      const invite = await svc.inviteMember(
        request.workspaceId,
        request.userId,
        email,
        role ?? "member",
        request.role
      );

      // Staff invited from CustomerOps (Admin > People) accept in CustomerOps; everyone else in the
      // product app, which lives under /app (without it the email link 404s).
      const opsBase = request.body.app === "customerops" ? customerOpsBaseUrl(app.config.COPS_APP_URL, request.headers.origin) : null;
      const baseUrl = opsBase ?? productAppUrl(app.config.INVITE_BASE_URL ?? app.config.FRONTEND_URL ?? "http://localhost:3000");
      const acceptUrl = `${baseUrl}/invite/${invite.token}`;
      if (wantsOps) {
        await app.db!.update(schema.workspaceInvites).set({ grantOpsAccess: true }).where(eq(schema.workspaceInvites.token, invite.token));
      }

      const [ws] = await app.db!
        .select({ name: schema.workspaces.name })
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, request.workspaceId))
        .limit(1);

      let emailSent = false;
      let emailError: string | undefined;
      try {
        const mail = await sendMail(
          app.config,
          buildInviteEmail({
            to: invite.email,
            inviterName: request.userEmail ?? "A teammate",
            workspaceName: ws?.name ?? "Skout workspace",
            role: invite.role,
            acceptUrl,
            product: opsBase ? "customerops" : undefined,
          })
        );
        emailSent = mail.sent;
        if (!emailSent) {
          emailError = "Email delivery is not configured on this environment";
        }
      } catch (err: unknown) {
        app.log.warn({ err }, "Failed to send invite email");
        const msg = err instanceof Error ? err.message : "Email send failed";
        // Surface a short reason for sandbox / verification failures.
        if (/not verified/i.test(msg)) {
          emailError =
            "SES rejected the send (sandbox): From and/or recipient must be a verified identity";
        } else {
          emailError = "Email send failed — use the invite link below";
        }
      }

      return reply.code(201).send({
        data: {
          email: invite.email,
          role: invite.role,
          expiresAt: invite.expiresAt.toISOString(),
          acceptUrl,
          emailSent,
          ...(emailError ? { emailError } : {}),
        },
      });
    }
  );

  // GET /team/invites/:token — get invite details (PUBLIC — no auth needed, checked in isPublicRoute)
  app.get<{ Params: { token: string } }>(
    "/team/invites/:token",
    async (request, reply) => {
      const invite = await teamSvc().getInviteByToken(request.params.token);
      if (!invite) return reply.code(404).send(errorResponse("Invite not found", 404));
      return reply.send({ data: invite });
    }
  );

  // POST /team/invites/:token/accept — accept invite (authenticated)
  app.post<{ Params: { token: string } }>(
    "/team/invites/:token/accept",
    async (request, reply) => {
      if (!request.userId || !request.userEmail) {
        return reply.code(401).send(errorResponse("You must be signed in to accept an invite.", 401));
      }
      const result = await teamSvc().acceptInvite(
        request.params.token,
        request.userId,
        request.userEmail
      );
      return reply.send({ data: result });
    }
  );

  // DELETE /team/invites/:inviteId — revoke invite (owner or admin)
  app.delete<{ Params: { inviteId: string } }>(
    "/team/invites/:inviteId",
    async (request, reply) => {
      if (!request.workspaceId) {
        return reply.code(401).send(errorResponse("Unauthorized", 401));
      }
      await shadowCheckTeamManage(request.workspaceId, request.userId, "revoke-invite");
      await teamSvc().revokeInvite(request.workspaceId, request.params.inviteId, request.role);
      return reply.code(204).send();
    }
  );
}

/**
 * Where a CustomerOps invite link points: COPS_APP_URL when set, otherwise the Origin the request
 * came from, but only a Skout domain or localhost so an email link can never point elsewhere.
 */
export function customerOpsBaseUrl(configured: string | undefined, origin: string | undefined): string | null {
  if (configured) return configured.replace(/\/+$/, "");
  if (origin && /^(https:\/\/([a-z0-9-]+\.)*skoutai\.io|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/.test(origin)) return origin;
  return null;
}
