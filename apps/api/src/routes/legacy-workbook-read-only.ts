import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { assertPermission } from "@skout/auth";
import { ARCHIVED_CODE, ARCHIVED_MESSAGE, legacyWorkbooksArchived } from "../services/legacy-workbook-access.js";
import { auditLegacyWorkbook } from "../services/legacy-workbook-audit.js";
import { apiError, errorResponse, requireWorkspaceId } from "../utils/http.js";

/** The old routes that spend credits. They need what spending credits needs in Workbooks V2 (PRD WB-2), as well. */
const SPENDING = new Set(["/workbooks/:id/runs", "/workbooks/:id/runs/:runId/resume", "/workbooks/:id/runs/:runId/rerun-failed"]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What each id in an old workbook route names, for the answer when it can't be one. */
const ID_PARAMS: Record<string, string> = { id: "workbook_not_found", runId: "run_not_found", columnId: "column_not_found" };

/**
 * What every old workbook route requires, before the request is looked at:
 *
 *  - the same permissions as Workbooks V2: `enrichment:read` to read, `enrichment:capture` to change anything, and
 *    `enrichment.run` as well to start, resume or re-run a run, which spends credits (SEC-1, WB-2);
 *  - ids that are ids;
 *  - and, once the workspace's old workbooks are archived (WB2-100), nothing but reading: anything else answers 409.
 *    The services refuse that too, for callers that don't come through these routes.
 *
 * Every change or run that gets this far is written to the audit log first (SEC-11).
 */
export function guardLegacyWorkbookRoutes(app: FastifyInstance) {
  app.addHook("preHandler", async (request, reply) => {
    if (!app.db) return;
    const workspaceId = requireWorkspaceId(request);
    const reading = request.method === "GET" || request.method === "HEAD";
    if (!request.userId) return reply.status(401).send(errorResponse("unauthorized", 401));
    await assertPermission(app.db, workspaceId, request.userId, reading ? "enrichment:read" : "enrichment:capture");
    if (!reading && SPENDING.has((request.routeOptions.url ?? "").replace(/^\/api\/v1/, ""))) await assertPermission(app.db, workspaceId, request.userId, "enrichment.run");
    const params = (request.params ?? {}) as Record<string, string>;
    for (const [name, missing] of Object.entries(ID_PARAMS)) {
      if (params[name] !== undefined && !UUID.test(params[name]!)) return reply.status(404).send(errorResponse(missing, 404));
    }
    if (reading) return;
    if (await legacyWorkbooksArchived(app.db, workspaceId)) {
      return reply.status(409).send(apiError(ARCHIVED_CODE, ARCHIVED_MESSAGE, 409, { requestId: request.id }));
    }
    await auditLegacyWorkbook(app.db, { workspaceId, userId: request.userId, requestId: request.id || randomUUID() }, params.id, "legacy_workbook.change_requested", {
      method: request.method,
      route: request.routeOptions.url,
      ...(params.runId ? { runId: params.runId } : {}),
    });
  });
}
