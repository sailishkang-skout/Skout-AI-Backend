import { evaluateRow, type FormulaCell } from "@skout/shared";
import { normalizeInputValue, type InputDataType } from "./workbook-cell-values.js";

/**
 * How an old workbook becomes a new one (WB2-101; Workbooks PRD MIG-2). Everything here is pure: which columns to make,
 * and what one person's row holds, from what was stored. Nothing is looked up, run or charged.
 *
 * A column is known here by a key; its real id is given when it is made. Values that the new shape can't hold exactly
 * are kept in extra "(archived)" columns, never dropped.
 */

export type LegacyField = "company" | "email" | "validation" | "phone";

export interface LegacyColumn {
  id: string;
  key: string;
  label: string;
  columnType: string;
  config: unknown;
  orderIndex: number;
}

export interface LegacyResult {
  field: string;
  value: string | null;
  valueJson: unknown;
  provider: string;
  confidence: number | null;
  validationStatus: string | null;
  isPrimary: boolean;
}

export interface LegacyJob {
  id: string;
  status: string;
  fieldsRequested: string[];
  creditsUsed: number;
  queuedAt: Date;
  completedAt: Date | null;
  results: LegacyResult[];
}

export interface LegacyColumnValue {
  columnDefinitionId: string;
  status: string;
  value: string | null;
  error: string | null;
  evidenceId: string | null;
  runId: string;
  computedAt: Date | null;
}

/** One person: what is known of them, and everything the old workbook's runs stored. */
export interface LegacyPerson {
  prospectId: string;
  snapshot: Record<string, unknown>;
  /** Newest first. */
  jobs: LegacyJob[];
  /** Newest first. */
  values: LegacyColumnValue[];
}

export type Reference = { key: string };
export type JoinPart = Reference | { text: string };

export interface PlannedColumn {
  key: string;
  name: string;
  type: "input" | "enrichment" | "ai" | "formula";
  operation?: string;
  /** Input columns. */
  dataType?: InputDataType;
  /** Enrichment: the input each role reads, by column key. */
  inputs?: Record<string, string>;
  quality?: Record<string, unknown>;
  fields?: string[];
  /** Join formulas. */
  parts?: JoinPart[];
  /** AI: the prompt, with `{{@<key>}}` for each column it reads. */
  prompt?: string;
  /** The old column this came from. */
  legacyColumnId?: string;
  /** Kept only if some row needs it. */
  onlyIfUsed?: boolean;
}

export interface ColumnPlan {
  columns: PlannedColumn[];
  /** What couldn't be carried over as it was, in words. */
  notes: string[];
}

export const COMPANY_FIELDS = ["industry", "headcount", "location", "revenueBand", "linkedinUrl", "description"];
const TEMPLATE_KEY = /\{\{(\w+)\}\}/g;
const MAX_PARTS = 20;
const MAX_TEXT = 200;
const MAX_PROMPT = 8_000;
const MAX_NAME = 200;

const archivedKey = (key: string) => `archived:${key}`;

/** The new columns for an old workbook's fields and extra columns. */
export function planColumns(workbook: { fields: string[]; emailQualityThreshold: unknown; budgetCreditsPerRun: number | null }, extras: LegacyColumn[]): ColumnPlan {
  const fields = new Set(workbook.fields);
  const columns: PlannedColumn[] = [];
  const notes: string[] = [];
  const names = new Set<string>();
  const named = (wanted: string) => {
    const base = wanted.replaceAll("\u0000", "").trim().slice(0, MAX_NAME - 6) || "Column";
    let name = base;
    for (let n = 2; names.has(name.toLowerCase()); n++) name = `${base} (${n})`;
    names.add(name.toLowerCase());
    return name;
  };
  const add = (column: PlannedColumn) => columns.push({ ...column, name: named(column.name) });
  const input = (key: string, name: string, dataType: InputDataType, onlyIfUsed = false) => add({ key, name, type: "input", dataType, ...(onlyIfUsed ? { onlyIfUsed } : {}) });

  input("fullName", "Full name", "text");
  input("title", "Title", "text");
  input("companyName", "Company", "text");
  input("companyDomain", "Company domain", "domain");
  input("linkedinUrl", "LinkedIn URL", "linkedin_url");
  const person = { fullName: "fullName", companyDomain: "companyDomain", linkedinUrl: "linkedinUrl" };

  if (fields.has("company")) {
    add({ key: "companyData", name: "Company data", type: "enrichment", operation: "company_data", inputs: { companyDomain: "companyDomain", companyName: "companyName" }, fields: COMPANY_FIELDS });
    input(archivedKey("annualRevenue"), "Annual revenue (archived)", "number", true);
    input(archivedKey("foundedDate"), "Founded (archived)", "text", true);
  }
  // Templates could always read these, whether or not the workbook looked them up.
  const used = new Set(extras.flatMap((c) => [...templateOf(c).matchAll(TEMPLATE_KEY)].map((m) => m[1]!)));
  if (fields.has("email")) {
    add({ key: "email", name: "Work email", type: "enrichment", operation: "find_email", inputs: person, quality: { mustBeValid: fields.has("validation"), acceptCatchAll: false } });
  } else if (fields.has("validation") || used.has("email")) {
    input("email", "Email", "email");
    if (fields.has("validation")) add({ key: "verification", name: "Verify email", type: "enrichment", operation: "verify_email", inputs: { email: "email" } });
  }
  if (fields.has("validation") || used.has("email_status")) input("emailStatus", "Email status", "text");
  if (fields.has("phone")) add({ key: "phone", name: "Phone", type: "enrichment", operation: "find_phone", inputs: person });
  else if (used.has("phone")) input("phone", "Phone", "phone");

  const has = (key: string) => columns.some((c) => c.key === key);
  /** A template's `{{key}}` as the key of the column that now holds it. */
  const resolved = new Map<string, string>(
    (
      [
        ["fullName", "fullName"],
        ["title", "title"],
        ["companyDomain", "companyDomain"],
        ["company", "companyName"],
        ["email", "email"],
        ["email_status", "emailStatus"],
        ["phone", "phone"],
      ] as const
    ).filter(([, key]) => has(key))
  );

  for (const column of [...extras].sort((a, b) => a.orderIndex - b.orderIndex)) {
    const template = templateOf(column);
    const key = `column:${column.id}`;
    const asStored = (why: string) => {
      add({ key: archivedKey(key), name: `${column.label} (archived)`, type: "input", dataType: "text", legacyColumnId: column.id });
      resolved.set(column.key, archivedKey(key));
      notes.push(`“${column.label}” ${why}, so its past values are kept as text.`);
    };
    if (column.columnType === "derived") {
      const parts = joinParts(template, resolved);
      if (!parts) {
        asStored("has a template that can't be written as a join formula");
        continue;
      }
      add({ key, name: column.label, type: "formula", parts, legacyColumnId: column.id });
    } else if (column.columnType === "ai_research") {
      const unknown: string[] = [];
      // Other double braces would read as column references, so they are spaced apart.
      const prompt = template
        .split(TEMPLATE_KEY)
        .map((piece, i) => {
          if (i % 2 === 0) return piece.replace(/\{(?=\{)/g, "{ ").replace(/\}(?=\})/g, "} ");
          const target = resolved.get(piece);
          if (target) return `{{@${target}}}`;
          unknown.push(piece);
          return piece;
        })
        .join("")
        .trim();
      // A column id is longer than a key: leave room for it.
      if (!prompt || prompt.length + (prompt.match(/\{\{@/g)?.length ?? 0) * 40 > MAX_PROMPT) {
        asStored("has a prompt that is empty or too long");
        continue;
      }
      if (unknown.length) notes.push(`“${column.label}”: the prompt referred to ${unknown.join(", ")}, which no column holds now. Edit the prompt before running it.`);
      add({ key, name: column.label, type: "ai", prompt, legacyColumnId: column.id });
    } else {
      asStored("is of a kind that no longer exists");
      continue;
    }
    resolved.set(column.key, key);
    // Where the formula would not show what the column showed, the old value is kept beside it.
    if (column.columnType === "derived") add({ key: archivedKey(key), name: `${column.label} (archived)`, type: "input", dataType: "text", legacyColumnId: column.id, onlyIfUsed: true });
  }

  if (workbook.emailQualityThreshold != null) notes.push("The email quality threshold has no equivalent. “Must be valid” decides which emails are accepted.");
  if (workbook.budgetCreditsPerRun != null) notes.push(`The budget of ${workbook.budgetCreditsPerRun} credits a run was not carried over. Set a maximum when you start a run.`);
  return { columns, notes };
}

function templateOf(column: LegacyColumn): string {
  const config = (column.config ?? {}) as { template?: unknown; promptTemplate?: unknown };
  const value = column.columnType === "derived" ? config.template : config.promptTemplate;
  return typeof value === "string" ? value : "";
}

/** A `{{key}}` template as the parts of a join with nothing between them; null when a join can't say it. */
function joinParts(template: string, resolved: ReadonlyMap<string, string>): JoinPart[] | null {
  const parts: JoinPart[] = [];
  let columns = 0;
  const pieces = template.split(TEMPLATE_KEY);
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!;
    if (i % 2 === 1) {
      const key = resolved.get(piece);
      if (!key) return null;
      parts.push({ key });
      columns++;
    } else {
      for (let at = 0; at < piece.length; at += MAX_TEXT) parts.push({ text: piece.slice(at, at + MAX_TEXT) });
    }
  }
  return columns && parts.length <= MAX_PARTS && !template.includes("\u0000") ? parts : null;
}

/** One cell to write, for the column with this key. */
export interface MappedCell {
  key: string;
  value: unknown;
  state: "found" | "not_found" | "skipped" | "error";
  errorCode: string | null;
  confidence: number | null;
  verification: string | null;
  foundVia: "cache" | null;
  /** SERVER ONLY. */
  provenance: Record<string, unknown> | null;
}

const clean = (value: string) => value.replaceAll("\u0000", "");
const textOf = (value: unknown) => (typeof value === "string" && value.trim() ? clean(value) : typeof value === "number" && Number.isFinite(value) ? String(value) : null);

const cell = (key: string, value: unknown, more: Partial<MappedCell> = {}): MappedCell => ({ key, value, state: "found", errorCode: null, confidence: null, verification: null, foundVia: null, provenance: null, ...more });

/** A value typed into an input column: kept as it is, and flagged when it doesn't fit the column's type. */
function inputCell(key: string, raw: string | null, dataType: InputDataType): MappedCell | null {
  if (raw === null) return null;
  const read = normalizeInputValue(raw, dataType);
  return read.kind === "value" ? cell(key, read.value, read.errorCode ? { state: "error", errorCode: read.errorCode } : {}) : null;
}

/**
 * The newest result for a field: a value that was found if any run found one, otherwise how the newest attempt ended.
 */
function latest(jobs: LegacyJob[], field: string, found: (result: LegacyResult) => boolean) {
  let missed: { job: LegacyJob; result: LegacyResult | null } | null = null;
  for (const job of jobs) {
    const results = job.results.filter((r) => r.field === field);
    const hit = results.find(found);
    if (hit) return { job, result: hit, found: true as const };
    if (!missed && (results.length || job.fieldsRequested.includes(field))) missed = { job, result: results[0] ?? null };
  }
  return missed ? { ...missed, found: false as const } : null;
}

const provenanceOf = (job: LegacyJob, result: LegacyResult | null, extra: Record<string, unknown> = {}) => ({
  archived: true,
  legacyJobId: job.id,
  jobStatus: job.status,
  provider: result?.provider ?? null,
  retrievedAt: (job.completedAt ?? job.queuedAt).toISOString(),
  // What the old run was charged for this person. Nothing is charged for the copy.
  legacyCreditsUsed: job.creditsUsed,
  ...extra,
});

/** How an attempt that found nothing ended. */
function missCell(key: string, job: LegacyJob, result: LegacyResult | null): MappedCell | null {
  const provenance = provenanceOf(job, result, result?.valueJson ? { detail: result.valueJson } : {});
  if (result?.validationStatus === "skipped") return cell(key, null, { state: "skipped", errorCode: "archived_skipped", provenance });
  if (result?.validationStatus === "error" || job.status === "failed") return cell(key, null, { state: "error", errorCode: "provider_error", provenance });
  // A job still queued or running when the workbook was archived never answered.
  if (job.status === "queued" || job.status === "running" || job.status === "pending") return null;
  return cell(key, null, { state: "not_found", errorCode: "no_match", provenance });
}

const VERDICTS = new Set(["valid", "invalid", "catch_all", "risky", "unknown"]);

export interface MappedRow {
  cells: MappedCell[];
  /** Every email address anything here holds, for erasure checks. */
  emails: string[];
}

/** One person's cells. Join formula columns are not written: they are worked out from the others, as always. */
export function mapPerson(plan: PlannedColumn[], person: LegacyPerson): MappedRow {
  const byKey = new Map(plan.map((c) => [c.key, c]));
  const cells: MappedCell[] = [];
  const push = (made: MappedCell | null) => void (made && byKey.has(made.key) && cells.push(made));
  const snapshot = person.snapshot;
  const emails = new Set<string>();
  const remember = (value: unknown) => typeof value === "string" && value.includes("@") && emails.add(value.trim().toLowerCase());
  remember(snapshot.email);

  const company = latest(person.jobs, "company", (r) => r.valueJson !== null && typeof r.valueJson === "object");
  const firm = (company?.found ? company.result.valueJson : {}) as Record<string, unknown>;
  const identity: Record<string, string | null> = {
    fullName: textOf(snapshot.fullName),
    title: textOf(snapshot.title),
    // The name the old run found, which is what templates read.
    companyName: textOf(firm.companyName) ?? textOf(snapshot.companyName),
    companyDomain: textOf(snapshot.companyDomain),
    linkedinUrl: textOf(snapshot.linkedinUrl),
  };
  for (const [key, value] of Object.entries(identity)) push(inputCell(key, value, byKey.get(key)?.dataType ?? "text"));

  if (company && byKey.has("companyData")) {
    if (company.found) {
      const location = [firm.hqCity, firm.hqCountry].map(textOf).filter(Boolean).join(", ");
      const value = Object.fromEntries(
        Object.entries({ industry: textOf(firm.industry), headcount: typeof firm.employeeCount === "number" ? firm.employeeCount : null, location: location || null, revenueBand: textOf(firm.revenueBand), linkedinUrl: textOf(firm.linkedinUrl), description: textOf(firm.description) }).filter(([, v]) => v !== null)
      );
      const provenance = provenanceOf(company.job, company.result, { company: company.result.valueJson });
      push(
        Object.keys(value).length
          ? cell("companyData", value, { foundVia: "cache", confidence: company.result.confidence, provenance })
          : cell("companyData", null, { state: "not_found", errorCode: "no_match", provenance })
      );
      push(inputCell(archivedKey("annualRevenue"), textOf(firm.annualRevenue), "number"));
      push(inputCell(archivedKey("foundedDate"), textOf(firm.foundedDate), "text"));
    } else push(missCell("companyData", company.job, company.result));
  }

  const email = latest(person.jobs, "email", (r) => Boolean(r.value));
  // The verdict of the run the address came from; failing that, the newest one.
  const verdictJob = email?.found && email.job.results.some((r) => r.field === "email_status") ? email.job : person.jobs.find((j) => j.results.some((r) => r.field === "email_status"));
  const verdict = verdictJob?.results.find((r) => r.field === "email_status") ?? null;
  const status = textOf(verdict?.value);
  const checked = status && VERDICTS.has(status) ? status : null;
  for (const job of person.jobs) for (const r of job.results) if (r.field === "email") remember(r.value);
  push(inputCell("emailStatus", status, "text"));

  const emailColumn = byKey.get("email");
  if (emailColumn?.type === "enrichment") {
    if (email?.found) {
      const mustBeValid = emailColumn.quality?.mustBeValid === true;
      // As a new run would: an address that fails the rule is "not found", with the address kept.
      const passes = !mustBeValid || (verdictJob?.id === email.job.id ? checked === "valid" : email.result.isPrimary);
      push(
        cell("email", clean(email.result.value!), {
          ...(passes ? { foundVia: "cache" as const } : { state: "not_found" as const, errorCode: "quality_rule" }),
          confidence: email.result.confidence,
          verification: verdictJob?.id === email.job.id && checked ? checked : "unverified",
          provenance: provenanceOf(email.job, email.result),
        })
      );
    } else if (email) push(missCell("email", email.job, email.result));
  } else if (emailColumn) {
    push(inputCell("email", email?.found ? clean(email.result.value!) : textOf(snapshot.email), "email"));
  }
  if (byKey.has("verification") && verdict && verdictJob && status) {
    push(cell("verification", status, { ...(status === "unknown" ? { state: "not_found", errorCode: "no_match" } : { foundVia: "cache" }), verification: checked, provenance: provenanceOf(verdictJob, verdict) }));
  }

  const phone = latest(person.jobs, "phone", (r) => Boolean(r.value) && r.validationStatus !== "skipped");
  if (byKey.get("phone")?.type === "enrichment") {
    if (phone?.found) push(cell("phone", clean(phone.result.value!), { foundVia: "cache", confidence: phone.result.confidence, provenance: provenanceOf(phone.job, phone.result, { ...(phone.result.valueJson ? { numbers: phone.result.valueJson } : {}), ...(phone.result.validationStatus === "sample" ? { sample: true } : {}) }) }));
    else if (phone) push(missCell("phone", phone.job, phone.result));
  } else if (byKey.has("phone")) push(inputCell("phone", phone?.found ? clean(phone.result.value!) : textOf(snapshot.phone), "phone"));

  /** The newest value an extra column computed; failing any, its newest failure. */
  const past = (legacyColumnId: string) => {
    const own = person.values.filter((v) => v.columnDefinitionId === legacyColumnId);
    return own.find((v) => v.status === "succeeded") ?? own.find((v) => v.status === "failed") ?? null;
  };
  const valueProvenance = (v: LegacyColumnValue) => ({ archived: true, legacyRunId: v.runId, evidenceId: v.evidenceId, computedAt: v.computedAt?.toISOString() ?? null, ...(v.error ? { error: v.error } : {}) });
  const failure = (error: string | null) => (error === "ai_not_configured" || error === "ai_empty_response" ? error : error?.startsWith("missing reference") ? "missing_inputs" : "column_failed");
  const stored = (key: string, v: LegacyColumnValue) =>
    v.status === "succeeded"
      ? textOf(v.value) === null
        ? null
        : cell(key, clean(v.value!), { foundVia: "cache", provenance: valueProvenance(v) })
      : cell(key, null, { state: "error", errorCode: failure(v.error), provenance: valueProvenance(v) });

  for (const column of plan) {
    if (!column.legacyColumnId || column.type === "formula" || column.onlyIfUsed) continue;
    const value = past(column.legacyColumnId);
    if (value) push(stored(column.key, value));
  }

  // The joins as they will be worked out from these cells, in the same way and by the same code.
  const formulas = plan.filter((c) => c.type === "formula").map((c) => ({ id: c.key, config: formulaConfig(c, (key) => key) }));
  if (formulas.length) {
    const inputs = new Map<string, FormulaCell>(cells.map((c) => [c.key, { value: c.value }]));
    const results = evaluateRow(formulas, inputs, new Set(plan.map((c) => c.key)));
    for (const column of plan) {
      if (column.type !== "formula") continue;
      const value = past(column.legacyColumnId!);
      if (!value) continue;
      const result = results.get(column.key);
      const computed = result?.ok ? result.value : null;
      // A failure is a status a formula can't show, so it is always kept.
      const same = value.status === "succeeded" && computed === (textOf(value.value) === null ? null : clean(value.value!));
      if (!same) push(stored(archivedKey(column.key), value));
    }
  }
  return { cells, emails: [...emails] };
}

/** A planned join as a formula column's settings, given the id of each column key. */
export function formulaConfig(column: PlannedColumn, idOf: (key: string) => string): Record<string, unknown> {
  return { fn: "join", separator: "", parts: column.parts!.map((part) => ("key" in part ? { columnId: idOf(part.key) } : { text: part.text })) };
}

/** A planned column's settings, as the columns service takes them. */
export function columnConfig(column: PlannedColumn, idOf: (key: string) => string): Record<string, unknown> {
  if (column.type === "input") return { dataType: column.dataType };
  if (column.type === "formula") return formulaConfig(column, idOf);
  if (column.type === "ai") return { prompt: column.prompt!.replace(/\{\{@([^}]+)\}\}/g, (_all, key: string) => `{{${idOf(key)}}}`), output: { type: "text" }, webResearch: false };
  const inputs = Object.fromEntries(Object.entries(column.inputs ?? {}).map(([role, key]) => [role, { columnId: idOf(key) }]));
  return { inputs, ...(column.quality ? { quality: column.quality } : {}), ...(column.fields ? { fields: column.fields } : {}) };
}
