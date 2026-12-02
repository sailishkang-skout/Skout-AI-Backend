import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { exportArchived, getArchived, listArchive } from "../services/legacy-workbook-archive.service.js";
import { requestConversion } from "../services/legacy-workbook-conversion.service.js";
import { legacyConversionQueue } from "../workers/legacy-workbook-conversion.queue.js";
import { workbookRouteHelpers } from "./workbook-v2.common.js";

const listQuery = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
const params = z.object({ legacyId: z.string().uuid() });

/**
 * Archived (old) workbooks (WB2-100, WB2-101), behind the same `workbooks_v2` switch: the switch is what archives them.
 * Seeing them needs `enrichment:read`; exporting their results or converting one needs `enrichment:capture`. Their
 * grids are read through the old `/workbooks` routes, which refuse every change once archived.
 */
export async function workbookV2ArchiveRoutes(app: FastifyInstance) {
  const { authorize, handle } = workbookRouteHelpers(app);

  app.get(
    "/workbooks-v2/archive",
    handle(async (request) => {
      const { db, actor } = await authorize(request, "enrichment:read");
      const query = listQuery.parse(request.query ?? {});
      return { status: 200, body: await listArchive(db, actor.workspaceId, query.page, query.pageSize) };
    })
  );

  app.get(
    "/workbooks-v2/archive/:legacyId",
    handle(async (request) => {
      const { db, actor } = await authorize(request, "enrichment:read");
      return { status: 200, body: { data: await getArchived(db, actor.workspaceId, params.parse(request.params).legacyId) } };
    })
  );

  app.get(
    "/workbooks-v2/archive/:legacyId/export",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    handle(async (request) => {
      const { db, actor } = await authorize(request, "enrichment:capture");
      const file = await exportArchived(db, actor, params.parse(request.params).legacyId);
      return {
        status: 200,
        body: file.body,
        headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${file.fileName}"`, "cache-control": "private, no-store" },
      };
    })
  );

  // Asking again answers with the conversion there already is, so this needs no idempotency key.
  app.post(
    "/workbooks-v2/archive/:legacyId/convert",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    handle(async (request) => {
      const { db, actor } = await authorize(request, "enrichment:capture");
      const { conversion, started } = await requestConversion(db, legacyConversionQueue(app.config), actor, params.parse(request.params).legacyId);
      return { status: started ? 202 : 200, body: { data: conversion } };
    })
  );
}
