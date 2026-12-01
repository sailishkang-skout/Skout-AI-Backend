import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { readWorkbookCreditLimits, setWorkbookCreditLimit } from "../services/workbook-credit-limits.service.js";
import { WORKBOOK_ADMIN_PERMISSION, workbookRouteHelpers } from "./workbook-v2.common.js";

const memberParams = z.object({ userId: z.string().uuid() });
/** `null` removes the limit; 0 lets workbooks spend nothing. */
const body = z.object({ monthlyLimit: z.number().int().min(0).max(1_000_000_000).nullable() }).strict();

/**
 * Monthly workbook spending limits (WB2-033), for workspace owners and admins. Registered beside the workbook routes
 * and behind the same `workbooks_v2` switch. The workspace is always the session's.
 */
export async function workbookV2CreditLimitRoutes(app: FastifyInstance) {
  const { authorize, handle } = workbookRouteHelpers(app);

  app.get(
    "/workbooks-v2/credit-limits",
    handle(async (request) => {
      const { db, actor } = await authorize(request, WORKBOOK_ADMIN_PERMISSION);
      return { status: 200, body: { data: await readWorkbookCreditLimits(db, actor.workspaceId) } };
    })
  );

  app.put(
    "/workbooks-v2/credit-limits/workspace",
    handle(async (request) => {
      const { db, actor } = await authorize(request, WORKBOOK_ADMIN_PERMISSION);
      await setWorkbookCreditLimit(db, actor, null, body.parse(request.body ?? {}).monthlyLimit);
      return { status: 200, body: { data: await readWorkbookCreditLimits(db, actor.workspaceId) } };
    })
  );

  app.put(
    "/workbooks-v2/credit-limits/members/:userId",
    handle(async (request) => {
      const { db, actor } = await authorize(request, WORKBOOK_ADMIN_PERMISSION);
      const { userId } = memberParams.parse(request.params);
      await setWorkbookCreditLimit(db, actor, userId.toLowerCase(), body.parse(request.body ?? {}).monthlyLimit);
      return { status: 200, body: { data: await readWorkbookCreditLimits(db, actor.workspaceId) } };
    })
  );
}
