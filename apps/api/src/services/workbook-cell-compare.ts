import type { EnrichmentOperation } from "./workbook-v2-column-config.js";

/**
 * Whether a newly looked-up value is the one a cell already holds (WB2-053; Workbooks PRD RUN-6). A value that differs
 * only in how it is written is not new: it neither replaces the cell nor costs anything.
 */
export function sameCellValue(operation: EnrichmentOperation | "ai", held: unknown, found: unknown): boolean {
  if (typeof held === "string" && typeof found === "string") {
    const [a, b] = [held, found].map((v) => v.trim().toLowerCase()) as [string, string];
    if (a === b) return true;
    if (operation !== "find_phone") return false;
    const digits = a.replace(/\D/g, "");
    return digits !== "" && digits === b.replace(/\D/g, "");
  }
  if (Array.isArray(held) && Array.isArray(found)) return held.length === found.length && held.every((v, i) => sameCellValue(operation, v, found[i]));
  if (held && found && typeof held === "object" && typeof found === "object" && !Array.isArray(held) && !Array.isArray(found)) {
    const a = held as Record<string, unknown>;
    const b = found as Record<string, unknown>;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameCellValue(operation, a[k], b[k]));
  }
  return held === found;
}
