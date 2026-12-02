import { ne } from "drizzle-orm";
import { schema, scopedTo, type Db } from "@skout/db";
import { INTEGRATION_PROVIDERS } from "./integration-providers.js";
import { ENRICHMENT_OPERATIONS, OWN_KEY_PROVIDERS, type EnrichmentOperation } from "./workbook-v2-column-config.js";

const { workspaceIntegrations } = schema;

export type DataSources = Record<EnrichmentOperation, Array<{ provider: string; name: string }>>;

/**
 * Which of the workspace's own provider keys can serve each operation (WB2-075; Workbooks PRD WF-2). Only keys the
 * workspace itself connected are listed, so nothing says which providers Skout uses.
 */
export async function workspaceDataSources(db: Db, workspaceId: string): Promise<DataSources> {
  const rows = await db
    .select({ provider: workspaceIntegrations.provider })
    .from(workspaceIntegrations)
    // A key the provider refused on its last test is not used by workbooks.
    .where(scopedTo(workspaceIntegrations, workspaceId, ne(workspaceIntegrations.status, "error")));
  const connected = new Set<string>(rows.map((r) => r.provider));
  const names = new Map<string, string>(INTEGRATION_PROVIDERS.map((p) => [p.id, p.name]));
  return Object.fromEntries(
    ENRICHMENT_OPERATIONS.map((operation) => [operation, OWN_KEY_PROVIDERS[operation].filter((p) => connected.has(p)).map((provider) => ({ provider, name: names.get(provider) ?? provider }))])
  ) as DataSources;
}
