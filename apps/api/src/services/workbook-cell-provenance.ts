import { OWN_KEY_DATA_PROVIDERS, WORKBOOK_PROVIDERS_BY_OPERATION } from "@skout/shared";
import type { ColumnResult } from "@skout/pal";
import type { schema } from "@skout/db";

type Cell = typeof schema.workbookCells.$inferInsert;

/**
 * What a browser may learn about where a cell's value came from (WB2-045; Workbooks PRD D4, WF-8, SEC-3). Skout's
 * providers are never named: a cell says `skout`, `own_key:<the workspace's provider>` or `cache`. Which provider
 * answered, and what any of them said when they failed, is kept in `internal_provenance`, which no response selects.
 */
const OWN_KEY = new Set<string>(OWN_KEY_DATA_PROVIDERS.map((p) => `own_key:${p}`));
const PROVIDER_NAMES = [...new Set(Object.values(WORKBOOK_PROVIDERS_BY_OPERATION).flat()), "peopledatalabs", "people data labs"];
/** A short code such as `invalid_email` or `provider_error`. Free text, which could quote a provider, is not one. */
const CODE = /^[a-z][a-z0-9_]{0,59}$/;

const neutral = (code: string | null): string | null => {
  if (code === null) return null;
  return CODE.test(code) && !PROVIDER_NAMES.some((name) => code.includes(name)) ? code : "provider_error";
};

/** The last check before a cell leaves the server, whatever wrote it. */
export function publicCellProvenance(cell: { foundVia: string | null; verification: string | null; errorCode: string | null }) {
  const via = cell.foundVia;
  return {
    foundVia: via === null || via === "cache" || via === "skout" || OWN_KEY.has(via) ? via : "skout",
    verification: neutral(cell.verification),
    errorCode: neutral(cell.errorCode),
  };
}

export interface CellRecordFromResult {
  state: Cell["state"];
  value: unknown;
  confidence: number | null;
  verification: string | null;
  foundVia: NonNullable<Cell["foundVia"]> | null;
  errorCode: string | null;
  /** SERVER ONLY. */
  internalProvenance: Record<string, unknown>;
}

/** What the run engine stores for a cell from the waterfall's answer. */
export function cellFromResult(result: ColumnResult, now = new Date()): CellRecordFromResult {
  const found = result.status === "found";
  // A phone column holds one number, as other columns and filters read it; both are kept with the provenance.
  const phone = result.operation === "find_phone" && result.value && typeof result.value === "object" ? (result.value as { mobile?: string; direct?: string }) : null;
  return {
    state: result.status,
    value: phone ? (phone.mobile ?? phone.direct ?? null) : (result.value ?? null),
    confidence: result.confidence ?? null,
    verification: result.verification?.status ?? null,
    foundVia: found ? (result.credentialSource === "workspace" ? `own_key:${result.provider}` : "skout") : null,
    errorCode: found ? null : (result.reason ?? null),
    internalProvenance: { provider: result.provider ?? null, source: result.credentialSource ?? null, retrievedAt: now.toISOString(), ...(phone ? { numbers: phone } : {}), attempts: result.attempts },
  };
}
