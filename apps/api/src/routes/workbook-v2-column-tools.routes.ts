import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { schema } from "@skout/db";
import { testAiColumn } from "../services/workbook-ai-test.service.js";
import { aiTemplates } from "../services/workbook-ai-templates.js";
import { workspaceDataSources } from "../services/workbook-data-sources.service.js";
import { crmTarget } from "../services/workbook-crm-push.service.js";
import { CRM_PROVIDERS } from "../services/workbook-v2-column-config.js";
import { findLiveWorkbook } from "../services/workbook-v2.service.js";
import { WORKBOOK_RUN_PERMISSION, workbookRouteHelpers } from "./workbook-v2.common.js";

const uuid = z.string().uuid();
const idParams = z.object({ id: uuid });
const targetParams = z.object({ id: uuid, provider: z.enum(CRM_PROVIDERS), object: z.enum(["contact", "company"]) });
const testBody = z
  .object({
    /** A saved AI column, or settings not saved yet: one of the two. */
    columnId: uuid.optional(),
    config: z.record(z.unknown()).optional(),
    rowIds: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1).max(100).optional(),
  })
  .strict()
  .refine((b) => (b.columnId === undefined) !== (b.config === undefined), { message: "send columnId or config", path: ["columnId"] });

/**
 * What setting up AI and action columns needs (WB2-060, WB2-064): starting templates, "Test on 3 rows" and the fields a
 * CRM push can be mapped to. Testing asks the model and reading fields asks the CRM, so both need `enrichment.run`.
 */
export async function workbookV2ColumnToolRoutes(app: FastifyInstance) {
  const { authorize, handle } = workbookRouteHelpers(app);

  // The workspace's own connected provider keys, for ordering a column's sources. Skout's are never listed.
  app.get(
    "/workbooks-v2/data-sources",
    handle(async (request) => {
      const { db, actor } = await authorize(request, "enrichment:read");
      return { status: 200, body: { data: await workspaceDataSources(db, actor.workspaceId) } };
    })
  );

  app.get(
    "/workbooks-v2/:id/ai-templates",
    handle(async (request) => {
      const { db, actor } = await authorize(request, "enrichment:read");
      const { id } = idParams.parse(request.params);
      await findLiveWorkbook(db, actor.workspaceId, id);
      const columns = await db
        .select({ id: schema.workbookColumns.id, name: schema.workbookColumns.name, type: schema.workbookColumns.type, operation: schema.workbookColumns.operation, config: schema.workbookColumns.config })
        .from(schema.workbookColumns)
        .where(and(eq(schema.workbookColumns.workbookId, id)))
        .orderBy(schema.workbookColumns.position);
      return { status: 200, body: { data: aiTemplates(columns) } };
    })
  );

  // Each call can ask the model three times, so it has its own limit.
  app.post(
    "/workbooks-v2/:id/ai-test",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    handle(async (request) => {
      const { db, actor } = await authorize(request, WORKBOOK_RUN_PERMISSION);
      const { id } = idParams.parse(request.params);
      return { status: 200, body: { data: await testAiColumn(db, app.config, actor.workspaceId, id, testBody.parse(request.body ?? {})) } };
    })
  );

  app.get(
    "/workbooks-v2/:id/crm-targets/:provider/:object",
    handle(async (request) => {
      const { db, actor } = await authorize(request, WORKBOOK_RUN_PERMISSION);
      const { id, provider, object } = targetParams.parse(request.params);
      await findLiveWorkbook(db, actor.workspaceId, id);
      return { status: 200, body: { data: await crmTarget(db, { config: app.config, workspaceId: actor.workspaceId }, provider, object) } };
    })
  );
}
