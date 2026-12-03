/**
 * WB2-030: every run engine scenario again, with credits held in the shared reservation table instead of the in-memory
 * stand-in: the acceptance the billing request asks for (docs/api/workbooks-v2-billing-holds-request.md).
 */
process.env.WORKBOOK_TEST_HOLDS = "shared";
await import("./workbook-v2-runs.engine.test.js");
export {};
