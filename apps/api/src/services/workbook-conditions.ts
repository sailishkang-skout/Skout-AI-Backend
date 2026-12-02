/**
 * Whether a row meets a column's "Only run if" condition (WB2-048; Workbooks PRD WF-7, D8). Decided on the server, row
 * by row, before anything is reserved or called. Formulas' if/then/else uses the same rules, so both live with the
 * formula engine (`@skout/shared`, `workbook-formula.ts`).
 */
export { conditionHolds, ruleHolds } from "@skout/shared";
