import { referencedValue, type ReadCell } from "./workbook-inputs.js";
import type { Condition } from "./workbook-v2-column-config.js";

/**
 * Whether a row meets a column's "Only run if" condition (WB2-048; Workbooks PRD WF-7, D8). Decided on the server, row
 * by row, before anything is reserved or called. Settings are checked against the column types when saved.
 *
 * Empty means no cell, null or blank text, which includes cells still running or failed with no value. As in the grid's
 * filters, "is not", "does not contain" and "is not in" hold for an empty cell; every other comparison does not. Text
 * compares without regard to case; a number compares with number cells, true or false with checkbox cells, and dates as
 * ISO text.
 */
type Rule = { columnId: string; field?: string; op: string; value?: unknown };
type Node = Rule | { match: "all" | "any"; rules: Node[] };

function equals(actual: unknown, wanted: unknown): boolean {
  if (typeof wanted === "number") return typeof actual === "number" && actual === wanted;
  if (typeof wanted === "boolean") return actual === wanted;
  return (typeof actual === "string" || typeof actual === "number" || typeof actual === "boolean") && String(actual).toLowerCase() === String(wanted).toLowerCase();
}

export function ruleHolds(rule: Rule, cell: ReadCell | undefined): boolean {
  const actual = referencedValue(cell, rule.field);
  if (rule.op === "is_empty") return actual === null;
  if (rule.op === "has_value") return actual !== null;
  const negative = rule.op === "not_equals" || rule.op === "not_contains" || rule.op === "not_in";
  if (actual === null) return negative;
  switch (rule.op) {
    case "equals":
      return equals(actual, rule.value);
    case "not_equals":
      return !equals(actual, rule.value);
    case "contains":
    case "not_contains": {
      const contains = typeof actual === "string" && actual.toLowerCase().includes(String(rule.value).toLowerCase());
      return rule.op === "contains" ? contains : !contains;
    }
    case "in":
    case "not_in": {
      const listed = (rule.value as unknown[]).some((wanted) => equals(actual, wanted));
      return rule.op === "in" ? listed : !listed;
    }
    default: {
      // gt, gte, lt, lte. A value of the wrong kind (text in a number column) meets none of them.
      const wanted = rule.value;
      let order: number;
      if (typeof wanted === "number") {
        if (typeof actual !== "number") return false;
        order = Math.sign(actual - wanted);
      } else {
        if (typeof actual !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(actual)) return false;
        order = actual > String(wanted) ? 1 : actual < String(wanted) ? -1 : 0;
      }
      return rule.op === "gt" ? order > 0 : rule.op === "gte" ? order >= 0 : rule.op === "lt" ? order < 0 : rule.op === "lte" ? order <= 0 : false;
    }
  }
}

/** True when there is no condition. */
export function conditionHolds(condition: Condition | undefined, cells: ReadonlyMap<string, ReadCell>): boolean {
  if (!condition) return true;
  const holds = (node: Node): boolean =>
    "rules" in node ? (node.match === "any" ? node.rules.some(holds) : node.rules.every(holds)) : ruleHolds(node, cells.get(node.columnId));
  return holds(condition as unknown as Node);
}
