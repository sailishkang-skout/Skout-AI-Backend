import { describe, expect, it } from "vitest";
import { conditionHolds, ruleHolds } from "./workbook-conditions.js";
import { MISSING_INPUT_REASONS, cellReason, resolveInputs, suggestInputs, type InputMapping, type ReadCell } from "./workbook-inputs.js";
import { parseColumnConfig, referenceProblems, type ColumnShape, type EnrichmentOperation } from "./workbook-v2-column-config.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const cell = (value: unknown, over: Partial<ReadCell> = {}): ReadCell => ({ value, state: "found", errorCode: null, ...over });
const input = (n: number, name: string, dataType = "text"): ColumnShape => ({ id: id(n), name, type: "input", operation: null, config: { dataType } });

describe("input mapping (WB2-047)", () => {
  const ref = (n: number) => ({ columnId: id(n) });
  // 1 first, 2 last, 3 domain, 4 LinkedIn, 5 full name, 6 company name, 7 email
  const mapping: InputMapping = { firstName: ref(1), lastName: ref(2), companyDomain: ref(3), linkedinUrl: ref(4), companyName: ref(6), email: ref(7) };
  const row = (values: Record<number, unknown>) => new Map(Object.entries(values).map(([n, v]) => [id(Number(n)), cell(v)]));
  const resolve = (operation: EnrichmentOperation, values: Record<number, unknown>, m: InputMapping = mapping) => resolveInputs(operation, m, row(values));

  it("takes a name with a company domain, or a LinkedIn URL, for email and phone", () => {
    for (const operation of ["find_email", "find_phone"] as const) {
      expect(resolve(operation, { 1: " Ada ", 2: "Lovelace", 3: "acme.com" })).toMatchObject({ ok: true, inputs: { fullName: "Ada Lovelace", companyDomain: "acme.com" } });
      expect(resolve(operation, { 4: "linkedin.com/in/ada" })).toMatchObject({ ok: true, inputs: { linkedinUrl: "linkedin.com/in/ada" } });
      expect(resolve(operation, { 5: "Ada L", 3: "acme.com" }, { fullName: ref(5), companyDomain: ref(3) })).toMatchObject({ ok: true, inputs: { fullName: "Ada L" } });
    }
  });

  it("names what is missing", () => {
    expect(resolve("find_email", { 1: "Ada", 2: "Lovelace" })).toEqual({ ok: false, code: "needs_company_domain" });
    expect(resolve("find_phone", { 1: "Ada", 3: "acme.com" })).toEqual({ ok: false, code: "needs_name" });
    expect(resolve("find_phone", {})).toEqual({ ok: false, code: "needs_linkedin_url_or_name_and_company_domain" });
    expect(resolve("find_email", {}, { linkedinUrl: ref(4) })).toEqual({ ok: false, code: "needs_linkedin_url" });
    expect(resolve("verify_email", {})).toEqual({ ok: false, code: "needs_email" });
    expect(resolve("company_domain", {})).toEqual({ ok: false, code: "needs_company_name" });
    expect(resolve("company_data", {})).toEqual({ ok: false, code: "needs_company" });
    expect(resolve("linkedin_profile", {})).toEqual({ ok: false, code: "needs_linkedin_url_or_name_and_company" });
    expect(cellReason("needs_company_domain")).toEqual({ reason: "Needs: company domain" });
    expect(cellReason("condition")).toEqual({ reason: "Skipped: condition" });
    expect(cellReason("suppressed")).toEqual({ reason: "Skipped: suppressed or opted out" });
    expect(cellReason("provider_error")).toEqual({});
    for (const code of Object.keys(MISSING_INPUT_REASONS)) expect(code).toMatch(/^[a-z][a-z0-9_]{0,59}$/);
  });

  it("supports each operation's other combinations", () => {
    expect(resolve("company_data", { 3: "acme.com" }).ok).toBe(true);
    expect(resolve("company_data", { 6: "Acme" }).ok).toBe(true);
    expect(resolve("company_domain", { 6: "Acme" }).ok).toBe(true);
    expect(resolve("verify_email", { 7: "a@acme.com" }).ok).toBe(true);
    expect(resolve("linkedin_profile", { 1: "Ada", 2: "L", 6: "Acme" }).ok).toBe(true);
    expect(resolve("linkedin_profile", { 1: "Ada", 2: "L", 3: "acme.com" }).ok).toBe(true);
  });

  it("treats blanks, flagged values and deleted columns as missing", () => {
    expect(resolve("company_domain", { 6: "   " })).toMatchObject({ ok: false });
    expect(resolve("company_domain", { 6: null })).toMatchObject({ ok: false });
    expect(resolveInputs("verify_email", mapping, new Map([[id(7), cell("nope", { state: "error", errorCode: "invalid_email" })]]))).toEqual({ ok: false, code: "needs_email" });
    expect(resolve("company_domain", { 99: "Acme" })).toMatchObject({ ok: false });
  });

  it("reads one field of a column that holds several", () => {
    const cells = new Map([[id(8), cell({ linkedinUrl: "linkedin.com/in/ada" })]]);
    expect(resolveInputs("find_email", { linkedinUrl: { columnId: id(8), field: "linkedinUrl" } }, cells)).toMatchObject({ ok: true });
  });

  it("suggests only what is unambiguous, by name or type", () => {
    const columns = [input(1, "First name"), input(2, "Last Name"), input(3, "Website", "url"), input(4, "Profile", "linkedin_url"), input(6, "Company")];
    expect(suggestInputs("find_email", columns)).toEqual({ inputs: { firstName: { columnId: id(1) }, lastName: { columnId: id(2) }, companyDomain: { columnId: id(3) }, linkedinUrl: { columnId: id(4) } }, ambiguous: [] });
    const twice = suggestInputs("verify_email", [input(1, "Contact", "email"), input(2, "Other", "email")]);
    expect(twice).toEqual({ inputs: {}, ambiguous: [{ role: "email", label: "email", columnIds: [id(1), id(2)] }] });
    // The column named for the role wins over another of the type.
    expect(suggestInputs("verify_email", [input(1, "Personal", "email"), input(2, "Work email", "email")]).inputs).toEqual({ email: { columnId: id(2) } });
    // A full name replaces first and last; half a name is not suggested.
    expect(suggestInputs("find_phone", [input(5, "Name"), input(1, "First name"), input(2, "Last name")]).inputs).toEqual({ fullName: { columnId: id(5) } });
    expect(suggestInputs("find_phone", [input(1, "First name")]).inputs).toEqual({});
    // Never a column of the wrong type, or one that isn't an input.
    expect(suggestInputs("company_domain", [input(6, "Company", "number"), { id: id(9), name: "Company name", type: "formula", operation: null, config: {} }]).inputs).toEqual({});
  });
});

describe('"Only run if" (WB2-048)', () => {
  const one = (op: string, value: unknown, actual?: unknown) => ruleHolds({ columnId: id(1), op, value }, actual === undefined ? undefined : cell(actual));

  it.each([
    // operator, compared with, cell value, holds
    ["is_empty", undefined, "", true], ["is_empty", undefined, "x", false], ["is_empty", undefined, 0, false], ["is_empty", undefined, false, false],
    ["has_value", undefined, "x", true], ["has_value", undefined, "  ", false],
    ["equals", "acme", "ACME", true], ["equals", "acme", "acm", false], ["equals", 5, 5, true], ["equals", 5, "5", false], ["equals", true, true, true], ["equals", true, "true", false],
    ["not_equals", "a", "b", true], ["not_equals", "a", "A", false],
    ["contains", "cm", "ACME", true], ["contains", "z", "acme", false], ["not_contains", "z", "acme", true], ["not_contains", "cm", "acme", false],
    ["gt", 80, 81, true], ["gt", 80, 80, false], ["lt", 80, 79, true], ["lt", 80, 80, false], ["gte", 80, 80, true], ["gte", 80, 79, false], ["lte", 80, 80, true], ["lte", 80, 81, false],
    ["gt", 80, "99", false], ["gt", "2026-01-01", "2026-02-01", true], ["lt", "2026-01-01", "2025-12-31", true], ["gt", "2026-01-01", "soon", false],
    ["in", ["IN", "US"], "in", true], ["in", ["IN"], "UK", false], ["in", [1, 2], 2, true], ["not_in", ["IN"], "UK", true], ["not_in", ["IN"], "IN", false],
  ])("%s %j on %j is %s", (op, value, actual, holds) => {
    expect(one(op, value, actual)).toBe(holds);
  });

  it.each(["is_empty", "not_equals", "not_contains", "not_in"])("holds %s for an empty cell", (op) => {
    expect(one(op, op === "not_in" ? ["a"] : "a")).toBe(true);
    expect(one(op, op === "not_in" ? ["a"] : "a", null)).toBe(true);
  });
  it.each(["has_value", "equals", "contains", "gt", "gte", "lt", "lte", "in"])("does not hold %s for an empty cell", (op) => {
    expect(one(op, op === "in" ? ["a"] : 1)).toBe(false);
    expect(one(op, op === "in" ? ["a"] : 1, "")).toBe(false);
  });

  const rule = (n: number, value: string) => ({ columnId: id(n), op: "equals" as const, value });
  const cells = new Map([[id(1), cell("a")], [id(2), cell("b")], [id(3), cell("c")]]);

  it("joins rules and groups by all (AND) or any (OR)", () => {
    const yes = rule(1, "a");
    const no = rule(2, "x");
    expect(conditionHolds(undefined, cells)).toBe(true);
    expect(conditionHolds({ match: "all", rules: [yes] }, cells)).toBe(true);
    expect(conditionHolds({ match: "all", rules: [yes, no] }, cells)).toBe(false);
    expect(conditionHolds({ match: "any", rules: [yes, no] }, cells)).toBe(true);
    expect(conditionHolds({ match: "any", rules: [no, no] }, cells)).toBe(false);
    // a AND (x OR c)
    expect(conditionHolds({ match: "all", rules: [yes, { match: "any", rules: [no, rule(3, "c")] }] }, cells)).toBe(true);
    // x OR (a AND x)
    expect(conditionHolds({ match: "any", rules: [no, { match: "all", rules: [yes, no] }] }, cells)).toBe(false);
  });

  const columns = new Map<string, ColumnShape>([input(1, "Score", "number"), input(2, "Country"), input(3, "Active", "checkbox")].map((c) => [c.id, c]));
  const parse = (condition: unknown) => parseColumnConfig("enrichment", "company_domain", { inputs: { companyName: { columnId: id(2) } }, condition });
  const problems = (condition: unknown) => {
    const parsed = parse(condition);
    return parsed.ok ? referenceProblems(id(9), parsed.references, columns) : parsed.problems;
  };

  it("keeps a valid condition, groups included", () => {
    const condition = { match: "any", rules: [{ columnId: id(1), op: "gt", value: 80 }, { match: "all", rules: [{ columnId: id(2), op: "in", value: ["IN"] }, { columnId: id(3), op: "equals", value: true }] }] };
    expect(problems(condition)).toEqual([]);
    expect(parse(condition)).toMatchObject({ ok: true, config: { condition } });
  });

  it.each([
    ["an unknown operator", { rules: [{ columnId: id(1), op: "like", value: 1 }] }],
    ["no rules", { rules: [] }],
    ["an empty group", { rules: [{ match: "all", rules: [] }] }],
    ["a group inside a group", { rules: [{ match: "all", rules: [{ match: "any", rules: [{ columnId: id(1), op: "is_empty" }] }] }] }],
    ["a missing value", { rules: [{ columnId: id(2), op: "equals" }] }],
    ["text compared with a number column", { rules: [{ columnId: id(1), op: "equals", value: "80" }] }],
    ["contains on a number column", { rules: [{ columnId: id(1), op: "contains", value: "8" }] }],
    ["greater than on a checkbox", { rules: [{ columnId: id(3), op: "gt", value: 1 }] }],
    ["a bad value inside a group", { rules: [{ match: "all", rules: [{ columnId: id(1), op: "gt", value: "high" }] }] }],
    ["a column that isn't there", { rules: [{ columnId: id(50), op: "is_empty" }] }],
    ["a missing column inside a group", { rules: [{ match: "any", rules: [{ columnId: id(50), op: "is_empty" }] }] }],
  ])("refuses %s", (_name, condition) => {
    expect(problems(condition).length).toBeGreaterThan(0);
  });
});
