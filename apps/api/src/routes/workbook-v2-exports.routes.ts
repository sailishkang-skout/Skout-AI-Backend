import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { EXPORT_PERMISSION, MAX_EXPORT_ROW_IDS, cancelExport, createExport, getExport, listExports, openExport, type ExportRequest } from "../services/workbook-exports.service.js";
import { importStorage } from "../services/workbook-import-storage.js";
import { workbookExportQueue } from "../workers/workbook-export.queue.js";
import { rowFilter, rowSort } from "./workbook-v2-rows.routes.js";
import { workbookRouteHelpers } from "./workbook-v2.common.js";

const uuid = z.string().uuid();
const idParams = z.object({ id: uuid });
const exportParams = z.object({ id: uuid, exportId: uuid });
// Strict: the workspace, delivery and file are the server's to decide.
const body = z
  .object({
    scope: z.enum(["all", "filtered", "selected"]),
    columnIds: z
      .array(uuid)
      .min(1)
      .max(200)
      .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, "name each column once"),
    filters: z.array(rowFilter).max(10).optional(),
    search: z
      .string()
      .max(200)
      .refine((v) => !v.includes("\u0000"), "must not contain a NUL character")
      .transform((s) => s.trim() || undefined)
      .optional(),
    sort: z.array(rowSort).max(3).optional(),
    rowIds: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1).max(MAX_EXPORT_ROW_IDS).optional(),
  })
  .strict()
  // Each scope says exactly which rows: a filtered export without a filter would silently be everything.
  .refine((b) => (b.scope === "selected") === (b.rowIds !== undefined), { message: 'send rowIds with scope "selected", and only then', path: ["rowIds"] })
  .refine((b) => (b.scope === "filtered") === Boolean(b.filters?.length || b.search), { message: 'send filters or search with scope "filtered", and only then', path: ["filters"] });

/**
 * CSV exports (WB2-090). Reading data out in bulk needs `enrichment:capture`, as editing does; viewers can't export.
 * Every export is recorded in the workbook's activity, and only its requester can see or download it.
 */
export async function workbookV2ExportRoutes(app: FastifyInstance) {
  const { authorize, handle, handleOnce } = workbookRouteHelpers(app);

  app.post(
    "/workbooks-v2/:id/exports",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    handleOnce(async (request, { db, actor }) => {
      const { id } = idParams.parse(request.params);
      const deps = { queue: workbookExportQueue(app.config), storage: importStorage(app.config) };
      return { status: 201, body: { data: await createExport(db, deps, actor, id, body.parse(request.body ?? {}) as ExportRequest) } };
    })
  );

  app.get(
    "/workbooks-v2/:id/exports",
    handle(async (request) => {
      const { db, actor } = await authorize(request, EXPORT_PERMISSION);
      return { status: 200, body: { data: await listExports(db, actor, idParams.parse(request.params).id) } };
    })
  );

  app.get(
    "/workbooks-v2/:id/exports/:exportId",
    handle(async (request) => {
      const { db, actor } = await authorize(request, EXPORT_PERMISSION);
      const { id, exportId } = exportParams.parse(request.params);
      return { status: 200, body: { data: await getExport(db, actor, id, exportId) } };
    })
  );

  app.post(
    "/workbooks-v2/:id/exports/:exportId/cancel",
    handle(async (request) => {
      const { db, actor } = await authorize(request, EXPORT_PERMISSION);
      const { id, exportId } = exportParams.parse(request.params);
      return { status: 200, body: { data: await cancelExport(db, actor, id, exportId) } };
    })
  );

  app.get(
    "/workbooks-v2/:id/exports/:exportId/download",
    handle(async (request) => {
      const { db, actor } = await authorize(request, EXPORT_PERMISSION);
      const { id, exportId } = exportParams.parse(request.params);
      const file = await openExport(db, importStorage(app.config), actor, id, exportId);
      return {
        status: 200,
        body: file.body,
        headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${file.fileName}"`, "cache-control": "private, no-store" },
      };
    })
  );
}
