import { asc, eq } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { suggestInputs, type InputSuggestion } from "./workbook-inputs.js";
import type { EnrichmentOperation } from "./workbook-v2-column-config.js";
import { findLiveWorkbook } from "./workbook-v2.service.js";

const { workbookColumns } = schema;

export async function suggestColumnInputs(db: Db, workspaceId: string, workbookId: string, operation: EnrichmentOperation): Promise<InputSuggestion> {
  await findLiveWorkbook(db, workspaceId, workbookId);
  const columns = await db.select().from(workbookColumns).where(eq(workbookColumns.workbookId, workbookId)).orderBy(asc(workbookColumns.position));
  return suggestInputs(operation, columns);
}
