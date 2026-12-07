import type { ColumnInputs } from "@skout/pal";
import { FORMULA_ERRORS, referencedValue, type FormulaError } from "@skout/shared";
import { inputDataType, type InputDataType } from "./workbook-cell-values.js";
import type { ColumnShape, EnrichmentOperation } from "./workbook-v2-column-config.js";

/**
 * Which columns an enrichment column reads, and what they hold for one row (WB2-047; Workbooks PRD WF-4). Mappings name
 * columns by id, so renaming a column changes nothing; the columns API keeps a referenced column from being deleted or
 * changed into something the mapping can't read.
 */
export type InputRole = "fullName" | "firstName" | "lastName" | "companyDomain" | "companyName" | "linkedinUrl" | "email";
export type InputMapping = Partial<Record<InputRole, { columnId: string; field?: string }>>;

/** One cell as a run, a condition or a mapping reads it. */
export interface ReadCell {
  value: unknown;
  state: string;
  errorCode: string | null;
}

export { referencedValue };

const ROLE_LABEL: Record<InputRole, string> = {
  fullName: "name",
  firstName: "first name",
  lastName: "last name",
  companyDomain: "company domain",
  companyName: "company name",
  linkedinUrl: "LinkedIn URL",
  email: "email",
};

/** Every reason a row can be missing input, by the code its cell carries. */
export const MISSING_INPUT_REASONS = {
  needs_email: "Needs: a valid email",
  needs_company_name: "Needs: company name",
  needs_company: "Needs: a company domain or a company name",
  needs_name: "Needs: name",
  needs_company_domain: "Needs: company domain",
  needs_linkedin_url: "Needs: LinkedIn URL",
  needs_linkedin_url_or_name_and_company_domain: "Needs: a LinkedIn URL, or a name and a company domain",
  needs_linkedin_url_or_name_and_company: "Needs: a LinkedIn URL, or a name and a company",
  needs_prompt_value: "Needs: a value in every column the prompt uses",
  needs_identity: "Needs: an email, a LinkedIn URL or a linked Skout person",
  needs_match_key: "Needs: an email for a contact, or a domain for a company",
  needs_match_name: "Needs: the organization's name",
  needs_webhook_value: "Needs: a value in at least one column that is sent",
} as const;

/** What AI and action cells say about a row that was skipped or failed (WB2-060 to 064). */
const OUTCOME_REASONS: Record<string, string> = {
  invalid_email: "Not a valid email address",
  suppressed: "Skipped: suppressed or opted out",
  already_enrolled: "Skipped: already in this sequence",
  no_consent: "Skipped: no email consent on record",
  hard_bounce: "Skipped: this address has bounced",
  ineligible: "Skipped: this address failed the send-eligibility check",
  email_mismatch: "Skipped: Skout holds this person under a different email",
  already_in_list: "Skipped: already in the list",
  nothing_to_push: "Skipped: nothing to push",
  ai_invalid_output: "The AI's answer didn't match the column's type",
  ai_failed: "The AI couldn't be reached",
  ambiguous_match: "Several CRM records match; none was changed",
  creation_unconfirmed: "A record may already have been created; check the CRM, then retry later",
  crm_record_missing: "The CRM record this row came from no longer exists",
  crm_rejected: "The CRM refused these values",
  crm_rate_limited: "The CRM was too busy; try again",
  crm_unavailable: "The CRM couldn't be reached",
  action_failed: "The action failed",
  changed_since_confirmation: "Skipped: the row changed after the run was confirmed",
  webhook_blocked_address: "The webhook address is not allowed",
  webhook_unreachable: "The webhook couldn't be reached",
  webhook_unconfirmed: "The webhook may have received this; run failed rows again to resend",
  webhook_busy: "The webhook was too busy",
  webhook_redirect: "The webhook answered with a redirect, which isn't followed",
  webhook_rejected: "The webhook refused this row",
  webhook_server_error: "The webhook had an error and may have received this",
  webhook_payload_too_large: "This row is too large to send",
};
export type MissingInputCode = keyof typeof MISSING_INPUT_REASONS;

/** The words for a cell that did not run, when its code has them. */
export function cellReason(errorCode: string | null): { reason?: string } {
  if (errorCode === "condition") return { reason: "Skipped: condition" };
  const formula = errorCode?.startsWith("formula_") ? errorCode.slice("formula_".length) : "";
  if (Object.hasOwn(FORMULA_ERRORS, formula)) return { reason: FORMULA_ERRORS[formula as FormulaError] };
  if (errorCode && Object.hasOwn(OUTCOME_REASONS, errorCode)) return { reason: OUTCOME_REASONS[errorCode]! };
  return errorCode && Object.hasOwn(MISSING_INPUT_REASONS, errorCode) ? { reason: MISSING_INPUT_REASONS[errorCode as MissingInputCode] } : {};
}

export type ResolvedInputs = { ok: true; inputs: ColumnInputs } | { ok: false; code: MissingInputCode };

/** A value a cell holds but that doesn't fit its column, such as a malformed email, is not an input. */
const usable = (cell: ReadCell | undefined) => (cell && cell.state === "error" && cell.errorCode?.startsWith("invalid_") ? undefined : cell);

/** A row's inputs for an operation, or what is missing. */
export function resolveInputs(operation: EnrichmentOperation, mapping: InputMapping, cells: ReadonlyMap<string, ReadCell>): ResolvedInputs {
  const read = (role: InputRole): string | undefined => {
    const ref = mapping[role];
    if (!ref) return undefined;
    const value = referencedValue(usable(cells.get(ref.columnId)), ref.field);
    return typeof value === "string" || typeof value === "number" ? String(value).trim() || undefined : undefined;
  };
  const first = read("firstName");
  const last = read("lastName");
  const inputs: ColumnInputs = {
    fullName: read("fullName") ?? (first && last ? `${first} ${last}` : undefined),
    companyDomain: read("companyDomain"),
    companyName: read("companyName"),
    linkedinUrl: read("linkedinUrl"),
    email: read("email"),
  };
  const missing = (code: MissingInputCode): ResolvedInputs => ({ ok: false, code });
  const mapsName = Boolean(mapping.fullName || mapping.firstName);
  switch (operation) {
    case "verify_email":
      return inputs.email ? { ok: true, inputs } : missing("needs_email");
    case "company_domain":
      return inputs.companyName ? { ok: true, inputs } : missing("needs_company_name");
    case "company_data":
      return inputs.companyDomain || inputs.companyName ? { ok: true, inputs } : missing("needs_company");
    default: {
      const company = operation === "linkedin_profile" ? inputs.companyName || inputs.companyDomain : inputs.companyDomain;
      if (inputs.linkedinUrl || (inputs.fullName && company)) return { ok: true, inputs };
      // Name the one thing that would complete the row, when there is one.
      if (mapsName && inputs.fullName) return missing(operation === "linkedin_profile" ? "needs_linkedin_url_or_name_and_company" : "needs_company_domain");
      if (mapsName && company) return missing("needs_name");
      if (mapping.linkedinUrl && !mapsName) return missing("needs_linkedin_url");
      return missing(operation === "linkedin_profile" ? "needs_linkedin_url_or_name_and_company" : "needs_linkedin_url_or_name_and_company_domain");
    }
  }
}

/** The roles each operation can read. */
export const OPERATION_ROLES: Record<EnrichmentOperation, readonly InputRole[]> = {
  find_email: ["fullName", "firstName", "lastName", "companyDomain", "linkedinUrl"],
  verify_email: ["email"],
  find_phone: ["fullName", "firstName", "lastName", "companyDomain", "linkedinUrl"],
  company_data: ["companyDomain", "companyName"],
  linkedin_profile: ["fullName", "firstName", "lastName", "companyName", "companyDomain", "linkedinUrl"],
  company_domain: ["companyName"],
};

/** Column names each role is recognised by, compared without case, spaces or punctuation. */
const NAMES: Record<InputRole, readonly string[]> = {
  fullName: ["name", "fullname", "contactname", "personname", "leadname"],
  firstName: ["firstname", "first", "givenname"],
  lastName: ["lastname", "last", "surname", "familyname"],
  companyDomain: ["domain", "companydomain", "website", "companywebsite", "companyurl"],
  companyName: ["company", "companyname", "organisation", "organization", "employer", "account", "accountname"],
  linkedinUrl: ["linkedin", "linkedinurl", "linkedinprofile", "profileurl", "personlinkedinurl"],
  email: ["email", "emailaddress", "workemail"],
};
/** A column of one of these types is a candidate for the role whatever it is called. */
const TYPES: Partial<Record<InputRole, InputDataType>> = { email: "email", linkedinUrl: "linkedin_url", companyDomain: "domain" };

export interface InputSuggestion {
  /** Only roles with exactly one candidate. The person can change any of them. */
  inputs: InputMapping;
  /** Roles several columns could fill: none is chosen for the person. */
  ambiguous: Array<{ role: InputRole; label: string; columnIds: string[] }>;
}

/**
 * Suggests a mapping from the input columns' names and types. A column named for a role wins over one that only has the
 * right type; when two are equally likely, neither is chosen.
 */
export function suggestInputs(operation: EnrichmentOperation, columns: ReadonlyArray<ColumnShape>): InputSuggestion {
  const inputs: InputMapping = {};
  const ambiguous: InputSuggestion["ambiguous"] = [];
  const readable = columns.filter((c) => c.type === "input");
  for (const role of OPERATION_ROLES[operation]) {
    const kind = (c: ColumnShape) => inputDataType(c.config);
    const accepts: InputDataType[] = role === "companyDomain" ? ["domain", "url", "text"] : role === "linkedinUrl" ? ["linkedin_url", "url", "text"] : role === "email" ? ["email", "text"] : ["text"];
    const named = readable.filter((c) => accepts.includes(kind(c)) && NAMES[role].includes(c.name.toLowerCase().replace(/[^a-z0-9]/g, "")));
    const typed = TYPES[role] ? readable.filter((c) => kind(c) === TYPES[role]) : [];
    const found = named.length ? named : typed;
    if (found.length === 1) inputs[role] = { columnId: found[0]!.id };
    else if (found.length > 1) ambiguous.push({ role, label: ROLE_LABEL[role], columnIds: found.map((c) => c.id) });
  }
  // A full name, or a first and last name together, never a mix or one half.
  if (inputs.fullName) {
    delete inputs.firstName;
    delete inputs.lastName;
  } else if (!inputs.firstName || !inputs.lastName) {
    delete inputs.firstName;
    delete inputs.lastName;
  }
  return { inputs, ambiguous };
}
