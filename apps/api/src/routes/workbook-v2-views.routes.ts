import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createView, deleteView, listViews, updateView } from "../services/workbook-views.service.js";
import { WORKBOOK_NAME_MAX } from "../services/workbook-v2.service.js";
import { rowFilter, rowSort } from "./workbook-v2-rows.routes.js";
import { workbookRouteHelpers } from "./workbook-v2.common.js";

const uuid = z.string().uuid();
const idParams = z.object({ id: uuid });
const viewParams = z.object({ id: uuid, viewId: uuid });
const name = z
  .string()
  .trim()
  .min(1)
  .max(WORKBOOK_NAME_MAX)
  .refine((v) => !v.includes("\u0000"), "name must not contain a NUL character");
// The same shapes and limits as the rows query a view is applied through.
const filters = z.array(rowFilter).max(10);
const sorts = z.array(rowSort).max(3);
const hiddenColumns = z
  .array(uuid.transform((v) => v.toLowerCase()))
  .max(200)
  .refine((ids) => new Set(ids).size === ids.length, "a column is listed twice");
const createBody = z.object({ name, filters: filters.default([]), sorts: sorts.default([]), hiddenColumns: hiddenColumns.default([]) }).strict();
const patchBody = z
  .object({ name: name.optional(), filters: filters.optional(), sorts: sorts.optional(), hiddenColumns: hiddenColumns.optional() })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), "send at least one property to change");

/** Saved views (WB2-072), behind the same `workbooks_v2` switch. Reading needs `enrichment:read`; changing `enrichment:capture`. */
export async function workbookV2ViewRoutes(app: FastifyInstance) {
  const { authorize, handle, handleOnce } = workbookRouteHelpers(app);

  app.get(
    "/workbooks-v2/:id/views",
    handle(async (request) => {
      const { db, actor } = await authorize(request, "enrichment:read");
      return { status: 200, body: { data: await listViews(db, actor.workspaceId, idParams.parse(request.params).id) } };
    })
  );

  app.post(
    "/workbooks-v2/:id/views",
    handleOnce(async (request, { db, actor }) => {
      const { id } = idParams.parse(request.params);
      return { status: 201, body: { data: await createView(db, actor.workspaceId, id, createBody.parse(request.body ?? {})) } };
    })
  );

  app.patch(
    "/workbooks-v2/:id/views/:viewId",
    handle(async (request) => {
      const { db, actor } = await authorize(request, "enrichment:capture");
      const { id, viewId } = viewParams.parse(request.params);
      return { status: 200, body: { data: await updateView(db, actor.workspaceId, id, viewId, patchBody.parse(request.body ?? {})) } };
    })
  );

  app.delete(
    "/workbooks-v2/:id/views/:viewId",
    handle(async (request) => {
      const { db, actor } = await authorize(request, "enrichment:capture");
      const { id, viewId } = viewParams.parse(request.params);
      return { status: 200, body: { data: await deleteView(db, actor.workspaceId, id, viewId) } };
    })
  );
}
