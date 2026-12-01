import { describe, expect, it } from "vitest";
import { sameCellValue } from "./workbook-cell-compare.js";

describe("sameCellValue (WB2-053)", () => {
  it.each([
    ["find_email", "Ada@Acme.com ", "ada@acme.com"],
    ["find_phone", "+1 (415) 000-0007", "+14150000007"],
    ["company_data", { name: "Acme", tags: ["B2B"] }, { tags: ["b2b"], name: "acme" }],
  ] as const)("%s: %j is %j", (operation, held, found) => {
    expect(sameCellValue(operation, held, found)).toBe(true);
  });

  it.each([
    ["find_email", "ada@acme.com", "bo@acme.com"],
    ["find_email", "1-2", "12"],
    ["find_phone", "+14150000007", "+14150000008"],
    ["find_phone", "ext", "n/a"],
    ["company_data", { name: "Acme" }, { name: "Acme", size: 3 }],
    ["company_data", ["a"], ["a", "b"]],
    ["company_data", { size: 3 }, { size: "3" }],
  ] as const)("%s: %j is not %j", (operation, held, found) => {
    expect(sameCellValue(operation, held, found)).toBe(false);
  });
});
