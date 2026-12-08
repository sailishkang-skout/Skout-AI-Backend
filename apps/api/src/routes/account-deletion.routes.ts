import type { FastifyInstance } from "fastify";
import { buildAccountDeletedEmail, buildDeletionRequestReceivedEmail, sendMail, type MailOptions } from "../services/mail.service.js";
import { cancelDeletion, getDeletionStatus, requestDeletion } from "../services/account-deletion.service.js";
import { errorResponse } from "../utils/http.js";
import { clearAuthCookies } from "./auth-core.routes.js";

export async function accountDeletionRoutes(app: FastifyInstance) {
  /** Best effort: a mail failure must never undo or hide a deletion that already happened. */
  async function notify(mail: MailOptions) {
    try {
      await sendMail(app.config, mail);
    } catch (err) {
      app.log.warn({ err }, "account deletion email failed");
    }
  }

  app.get("/me/account-deletion", async (request, reply) => {
    if (!request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(503).send(errorResponse("Database not available", 503));
    return reply.send({ data: await getDeletionStatus(app.db, request.userId) });
  });

  app.post<{ Body: { reason?: unknown; confirm?: unknown } }>("/me/account-deletion", async (request, reply) => {
    if (!request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(503).send(errorResponse("Database not available", 503));
    const { reason, confirm } = request.body ?? {};
    if (confirm !== "DELETE") return reply.code(400).send(errorResponse('Type "DELETE" to confirm.', 400));
    if (reason !== undefined && (typeof reason !== "string" || reason.length > 1000)) {
      return reply.code(400).send(errorResponse("reason must be text up to 1000 characters", 400));
    }

    const result = await requestDeletion(app.db, request.userId, { reason: reason as string | undefined });
    if (result.outcome === "completed") {
      clearAuthCookies(reply, app.config);
      await notify(buildAccountDeletedEmail({ to: result.email }));
      return reply.send({ data: { status: "completed" } });
    }
    if (!result.created) return reply.send({ data: { status: "pending_review", id: result.id } });
    await notify(buildDeletionRequestReceivedEmail({ to: result.email }));
    return reply.code(202).send({ data: { status: "pending_review", id: result.id } });
  });

  app.post("/me/account-deletion/cancel", async (request, reply) => {
    if (!request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(503).send(errorResponse("Database not available", 503));
    if (!(await cancelDeletion(app.db, request.userId))) return reply.code(404).send(errorResponse("No open deletion request.", 404));
    return reply.send({ data: { status: "cancelled" } });
  });
}
