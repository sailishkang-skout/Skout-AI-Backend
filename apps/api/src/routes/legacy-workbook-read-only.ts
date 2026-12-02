import type { FastifyInstance } from "fastify";
import { ARCHIVED_CODE, ARCHIVED_MESSAGE, legacyWorkbooksArchived } from "../services/legacy-workbook-access.js";
import { apiError, requireWorkspaceId } from "../utils/http.js";

/**
 * Every old workbook route that isn't a read answers 409 once the workspace's old workbooks are archived (WB2-100),
 * before the request is looked at. The services refuse too, for callers that don't come through these routes.
 */
export function refuseArchivedWrites(app: FastifyInstance) {
  app.addHook("preHandler", async (request, reply) => {
    if (request.method === "GET" || request.method === "HEAD" || !app.db) return;
    if (!(await legacyWorkbooksArchived(app.db, requireWorkspaceId(request)))) return;
    return reply.status(409).send(apiError(ARCHIVED_CODE, ARCHIVED_MESSAGE, 409, { requestId: request.id }));
  });
}
