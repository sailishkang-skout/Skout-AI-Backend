import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import type { Env } from "../config/env.js";
import { aiAllowance, currentPeriod, meterAi, refundAi } from "./cops-usage.service.js";
import { aiConfigured, askAi, promptReads, renderPrompt, type AiColumnConfig, type AiValue } from "./workbook-ai.service.js";
import { conditionHolds } from "./workbook-conditions.js";
import { throughFormulas } from "./workbook-formulas.service.js";
import { conditionColumns, readCells } from "./workbook-run-planner.js";
import { optedOutRows } from "./workbook-suppression.service.js";
import { parseColumnConfig, referenceProblems, type Condition } from "./workbook-v2-column-config.js";
import { WorkbookV2Error, findLiveWorkbook } from "./workbook-v2.service.js";
import { HttpError } from "../utils/http.js";

/**
 * "Test on 3 rows" (WB2-060; Workbooks PRD AI-5): asks the model about the first three rows that could run, and shows
 * the answers. It writes no cell, creates no run and so sets nothing else going. Each answer that matches the column's
 * type uses the AI allowance, as in a run; a failure or an answer that doesn't match uses none.
 */
const { workbookColumns, workbookRows } = schema;

export const TEST_ROWS = 3;
/** How far down the workbook it looks for rows that could run. */
const SEARCH_ROWS = 2_000;
const WINDOW = 200;
/** A test is answered while the browser waits, behind gateways that give up at 30 seconds. */
export const TEST_TIMEOUT_MS = 25_000;

export interface AiTestRow {
  rowId: number;
  status: "ok" | "error";
  output?: AiValue;
  /** Why there is no output. */
  error?: string;
  researched: boolean;
  sources: string[];
}

export interface AiTest {
  rows: AiTestRow[];
  /** Rows passed over before three were found, by why. */
  passedOver: { missingInput: number; condition: number; suppressed: number };
  used: { aiActions: number; premiumAiActions: number };
  remaining: { aiActions: number; premiumAiActions: number };
}

const ERRORS = {
  ai_invalid_output: "The AI's answer didn't match the column's type",
  ai_failed: "The AI couldn't be reached",
};

export async function testAiColumn(
  db: Db,
  config: Env,
  workspaceId: string,
  workbookId: string,
  input: { columnId?: string; config?: unknown; rowIds?: number[] }
): Promise<AiTest> {
  await findLiveWorkbook(db, workspaceId, workbookId);
  const columns = await db
    .select({ id: workbookColumns.id, name: workbookColumns.name, type: workbookColumns.type, operation: workbookColumns.operation, config: workbookColumns.config })
    .from(workbookColumns)
    .where(eq(workbookColumns.workbookId, workbookId));
  const saved = input.columnId ? columns.find((c) => c.id === input.columnId!.toLowerCase()) : undefined;
  if (input.columnId && !saved) throw new WorkbookV2Error("NOT_FOUND", 404, "Column not found");
  if (saved && saved.type !== "ai") throw new WorkbookV2Error("COLUMN_NOT_RUNNABLE", 422, "Only AI columns can be tested.", { columnId: saved.id, type: saved.type });
  // Settings not yet saved are checked exactly as saving them would check them.
  const id = saved?.id ?? randomUUID();
  const parsed = parseColumnConfig("ai", null, input.config ?? saved?.config);
  const problems = parsed.ok ? referenceProblems(id, parsed.references, new Map(columns.map((c) => [c.id, c]))) : parsed.problems;
  if (!parsed.ok || problems.length) throw new WorkbookV2Error("INVALID_COLUMN_CONFIG", 422, "These settings need fixing before they can be tested.", { problems });
  const settings = parsed.config as unknown as AiColumnConfig & { condition?: Condition };

  const chosen = input.rowIds ? [...new Set(input.rowIds)] : undefined;
  if (chosen) {
    const found = await db.select({ id: workbookRows.id }).from(workbookRows).where(and(eq(workbookRows.workbookId, workbookId), inArray(workbookRows.id, chosen)));
    if (found.length !== chosen.length) throw new WorkbookV2Error("NOT_FOUND", 404, "Some rows were not found");
  }
  // Last, so that ids that are not this workbook's are refused the same wherever AI is set up.
  if (!aiConfigured(config)) throw new WorkbookV2Error("AI_UNAVAILABLE", 503, "AI columns are not set up on this server.");
  const reads = throughFormulas([...promptReads(settings.prompt), ...conditionColumns(settings.condition)], columns, id);
  const passedOver = { missingInput: 0, condition: 0, suppressed: 0 };
  const picked: Array<{ rowId: number; prompt: string }> = [];
  let after = { position: -1, id: 0 };
  for (let seen = 0; picked.length < TEST_ROWS && seen < SEARCH_ROWS; ) {
    const window = await db
      .select({ id: workbookRows.id, position: workbookRows.position })
      .from(workbookRows)
      .where(
        and(
          eq(workbookRows.workbookId, workbookId),
          or(gt(workbookRows.position, after.position), and(eq(workbookRows.position, after.position), gt(workbookRows.id, after.id))),
          chosen ? inArray(workbookRows.id, chosen) : sql`true`
        )
      )
      .orderBy(asc(workbookRows.position), asc(workbookRows.id))
      .limit(WINDOW);
    if (!window.length) break;
    after = window[window.length - 1]!;
    seen += window.length;
    const ids = window.map((r) => r.id);
    const cells = await readCells(db, workbookId, ids, reads);
    const out = await optedOutRows(db, workspaceId, workbookId, ids);
    for (const row of window) {
      if (picked.length === TEST_ROWS) break;
      const own = cells.get(row.id)!;
      const prompt = renderPrompt(settings.prompt, own);
      if (prompt === null) passedOver.missingInput += 1;
      else if (!conditionHolds(settings.condition, own)) passedOver.condition += 1;
      else if (out.has(row.id)) passedOver.suppressed += 1;
      else picked.push({ rowId: row.id, prompt });
    }
  }

  const used = { aiActions: 0, premiumAiActions: 0 };
  const premium = settings.webResearch === true;
  const rows = await Promise.all(
    picked.map(async ({ rowId, prompt }): Promise<AiTestRow> => {
      const period = currentPeriod();
      const none = { rowId, status: "error" as const, researched: false, sources: [] };
      try {
        await db.transaction(async (tx) => {
          await meterAi(tx as unknown as Db, workspaceId, "ai_actions");
          if (premium) await meterAi(tx as unknown as Db, workspaceId, "premium_ai_actions");
        });
      } catch (error) {
        if (error instanceof HttpError && error.statusCode === 429) return { ...none, error: error.message };
        throw error;
      }
      let earned = false;
      try {
        const answer = await askAi(config, settings, prompt, TEST_TIMEOUT_MS);
        if (!answer.ok) return { ...none, error: ERRORS[answer.code] };
        earned = true;
        used.aiActions += 1;
        if (premium) used.premiumAiActions += 1;
        return { rowId, status: "ok", output: answer.value, researched: answer.researched, sources: answer.sources };
      } finally {
        if (!earned) {
          await refundAi(db, workspaceId, "ai_actions", period);
          if (premium) await refundAi(db, workspaceId, "premium_ai_actions", period);
        }
      }
    })
  );
  const left = await aiAllowance(db, workspaceId);
  return { rows, passedOver, used, remaining: { aiActions: left.actions, premiumAiActions: left.premium } };
}
