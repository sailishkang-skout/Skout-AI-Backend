/**
 * Which data providers can serve which workbook enrichment operation (WB2-042 to WB2-045). The one list of it: the
 * CustomerOps managed order, workspaces' own keys and run assembly are all checked against this. Each entry has an
 * adapter (packages/pal/src/adapters, and the API's email-intel adapter).
 *
 * Server-side use only where it concerns Skout's providers: which of them are used must never reach a customer's
 * browser (Workbooks PRD D4).
 */
export const WORKBOOK_PROVIDER_OPERATIONS = ["find_email", "verify_email", "find_phone", "company_data", "linkedin_profile", "company_domain"] as const;
export type WorkbookProviderOperation = (typeof WORKBOOK_PROVIDER_OPERATIONS)[number];

/** In each list, the default managed order. Nothing yet returns a LinkedIn profile or a domain from a company name. */
export const WORKBOOK_PROVIDERS_BY_OPERATION: Record<WorkbookProviderOperation, readonly string[]> = {
  find_email: ["email-intel", "hunter", "wiza"],
  verify_email: ["email-intel", "millionverifier", "zerobounce", "neverbounce", "hunter"],
  find_phone: ["datagma", "wiza", "kaspr", "lusha", "contactout", "cognism"],
  company_data: ["pdl", "revenuebase", "explorium", "coresignal"],
  linkedin_profile: [],
  company_domain: [],
};

/**
 * Whether a new column of this operation is offered: only where something can fill it. Adding a provider to the list
 * above offers it again. Columns already made keep their settings and values either way.
 */
export const isOfferedWorkbookOperation = (operation: string) => (WORKBOOK_PROVIDERS_BY_OPERATION[operation as WorkbookProviderOperation]?.length ?? 0) > 0;

/** Providers a workspace can connect with its own key (Settings → Data providers). */
export const OWN_KEY_DATA_PROVIDERS = ["hunter", "millionverifier", "zerobounce", "neverbounce", "pdl", "datagma", "wiza", "kaspr", "lusha", "contactout", "cognism"] as const;

/** Their keys cannot be tested: no documented endpoint checks one without a paid lookup. */
export const UNTESTABLE_DATA_PROVIDERS: readonly string[] = ["kaspr", "cognism"];

/** Why a managed order is not acceptable for an operation, or null. */
export function managedOrderProblem(operation: string, providers: readonly string[]): string | null {
  if (!(WORKBOOK_PROVIDER_OPERATIONS as readonly string[]).includes(operation)) return `The key must be one of: ${WORKBOOK_PROVIDER_OPERATIONS.join(", ")}`;
  const usable = WORKBOOK_PROVIDERS_BY_OPERATION[operation as WorkbookProviderOperation];
  const wrong = providers.filter((p) => !usable.includes(p));
  if (wrong.length) return `${wrong.join(", ")} cannot be used for ${operation}`;
  return new Set(providers).size === providers.length ? null : "Name each provider once";
}
