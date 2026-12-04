import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { schema } from "@skout/db";
import { workbookCreditHolds } from "../services/workbook-credit-holds.js";
import { controlRun, getRun, listRuns, startRun, type RunAction } from "../services/workbook-run-engine.js";
import { previewRun } from "../services/workbook-run-planner.js";
import { findRunTarget } from "../services/workbook-v2-runs.service.js";
import { WorkbookV2Error } from "../services/workbook-v2.service.js";
import { workbookV2RunQueue } from "../workers/workbook-run.queue.js";
import { WORKBOOK_RUN_PERMISSION, workbookRouteHelpers } from "./workbook-v2.common.js";

const uuid = z.string().uuid();
const idParams = z.object({ id: uuid });
const runParams = z.object({ id: uuid, runId: uuid });
const choice = {
  columnId: uuid,
  scope: z.enum(schema.WORKBOOK_RUN_SCOPES).default("all"),
  /** Only with scope "selected". */
  rowIds: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1).max(10_000).optional(),
};
const selected = (b: { scope: string; rowIds?: number[] }) => (b.scope === "selected") === (b.rowIds !== undefined);
const SELECTED = { message: 'send rowIds with scope "selected", and only then', path: ["rowIds"] };
// Strict: no client-supplied workspace, credit limit or provider choice.
const previewBody = z.object(choice).strict().refine(selected, SELECTED);
const runBody = z
  .object({
    ...choice,
    /** From the preview the person confirmed. */
    previewToken: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    /** Required when the preview says filled cells would run again. */
    confirmOverwrite: z.boolean().optional(),
    /** Required when an action's preview says confirmation is required (more than 100 rows). */
    confirmationToken: z.string().min(20).max(100).optional(),
    /** Run only as many rows as the Data Credit balance covers, then pause. Chosen by the person, never assumed. */
    allowPartial: z.boolean().optional(),
  })
  .strict()
  .refine(selected, SELECTED);

/**
 * Running Workbooks V2 columns (WB2-014, WB2-050, WB2-051). Previewing, starting, pausing, resuming and cancelling
 * need `enrichment.run`, checked first, so someone without it learns nothing and changes nothing; reading runs needs
 * `enrichment:read`.
 */
export async function workbookV2RunRoutes(app: FastifyInstance) {
  const { authorize, handle } = workbookRouteHelpers(app);
  const deps = (db: NonNullable<typeof app.db>) => ({ queue: workbookV2RunQueue(app.config), holds: workbookCreditHolds(db, app.config.NODE_ENV, app.config.WORKBOOK_CREDIT_HOLDS) });

  app.post(
    "/workbooks-v2/:id/runs/preview",
    handle(async (request) => {
      const { db, actor } = await authorize(request, WORKBOOK_RUN_PERMISSION);
      const { id } = idParams.parse(request.params);
      return { status: 200, body: { data: await previewRun(db, app.config, actor.workspaceId, actor.userId ?? "", id, previewBody.parse(request.body ?? {})) } };
    })
  );

  app.post(
    "/workbooks-v2/:id/runs",
    handle(async (request) => {
      const { db, actor } = await authorize(request, WORKBOOK_RUN_PERMISSION);
      const { id } = idParams.parse(request.params);
      const { previewToken, ...input } = runBody.parse(request.body ?? {});
      const column = await findRunTarget(db, actor.workspaceId, id, input.columnId, "run", input.rowIds);
      if (!previewToken) throw new WorkbookV2Error("PREVIEW_REQUIRED", 422, "Preview the run first, then start it with the preview's token.");
      return { status: 202, body: { data: await startRun(db, app.config, deps(db), actor, id, { ...input, previewToken }) } };
    })
  );

  app.post(
    "/workbooks-v2/:id/crm-push",
    handle(async (request) => {
      const { db, actor } = await authorize(request, WORKBOOK_RUN_PERMISSION);
      const { id } = idParams.parse(request.params);
      // The same as starting a run, for a Push to CRM column only.
      const { previewToken, ...input } = runBody.parse(request.body ?? {});
      await findRunTarget(db, actor.workspaceId, id, input.columnId, "crm_push", input.rowIds);
      if (!previewToken) throw new WorkbookV2Error("PREVIEW_REQUIRED", 422, "Preview the run first, then start it with the preview's token.");
      return { status: 202, body: { data: await startRun(db, app.config, deps(db), actor, id, { ...input, previewToken }) } };
    })
  );

  app.get(
    "/workbooks-v2/:id/runs",
    handle(async (request) => {
      const { db, actor } = await authorize(request, "enrichment:read");
      return { status: 200, body: { data: await listRuns(db, actor.workspaceId, idParams.parse(request.params).id) } };
    })
  );

  app.get(
    "/workbooks-v2/:id/runs/:runId",
    handle(async (request) => {
      const { db, actor } = await authorize(request, "enrichment:read");
      const { id, runId } = runParams.parse(request.params);
      return { status: 200, body: { data: await getRun(db, actor.workspaceId, id, runId) } };
    })
  );

  const control = (action: RunAction) =>
    handle(async (request: FastifyRequest) => {
      const { db, actor } = await authorize(request, WORKBOOK_RUN_PERMISSION);
      const { id, runId } = runParams.parse(request.params);
      z.object({}).strict().parse(request.body ?? {});
      return { status: 200, body: { data: await controlRun(db, deps(db), actor, id, runId, action) } };
    });
  app.post("/workbooks-v2/:id/runs/:runId/pause", control("pause"));
  app.post("/workbooks-v2/:id/runs/:runId/resume", control("resume"));
  app.post("/workbooks-v2/:id/runs/:runId/cancel", control("cancel"));
}
