import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { createDb } from "@skout/db";
import { loadOpsMetrics } from "./cops-ops-metrics.service.js";

const postgres = createRequire(new URL("../../../../packages/db/package.json", import.meta.url))("postgres") as (url: string, options?: object) => any;

/**
 * WB2-116: the Workbooks V2 health metrics, against a real Postgres. They ride the existing operations report (so the
 * existing log-based alerts pick them up) and must be scoped: one workspace's failures never show in another's.
 */
const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("Workbooks V2 operations metrics (Postgres)", () => {
  const sql = postgres(url as string, { max: 1, onnotice: () => {} });
  const { db, sql: dbSql } = createDb(url as string);
  const ids = { a: "", b: "", user: "", workbookA: randomUUID(), workbookB: randomUUID(), emailColumn: randomUUID(), phoneColumn: randomUUID() };

  const run = (workbookId: string, columnId: string, status: string, counts: Record<string, number>, minutesAgo = 5) =>
    sql`insert into workbook_runs (workbook_id, column_id, scope, status, counts, created_at, finished_at)
        values (${workbookId}, ${columnId}, 'all', ${status}, ${JSON.stringify(counts)}::text::jsonb, now() - make_interval(mins => ${minutesAgo}),
                ${["queued", "running"].includes(status) ? null : sql`now() - make_interval(mins => ${minutesAgo})`}) returning id`;
  const metrics = async (workspaceId: string | null) => Object.fromEntries((await loadOpsMetrics(db, workspaceId)).metrics.map((m) => [m.key, m]));

  beforeAll(async () => {
    ids.a = (await sql`insert into workspaces (name, slug) values ('Metrics A', ${"wbm-a-" + randomUUID()}) returning id`)[0].id;
    ids.b = (await sql`insert into workspaces (name, slug) values ('Metrics B', ${"wbm-b-" + randomUUID()}) returning id`)[0].id;
    ids.user = (await sql`insert into users (email) values (${`wbm-${randomUUID().slice(0, 8)}@skout.test`}) returning id`)[0].id;
    for (const [id, ws] of [[ids.workbookA, ids.a], [ids.workbookB, ids.b]] as const) {
      await sql`insert into workbooks (id, workspace_id, name, created_by) values (${id}, ${ws}, 'wb', ${ids.user})`;
      for (const [column, op, position] of [[ids.emailColumn, "find_email", 0], [ids.phoneColumn, "find_phone", 1]] as const) {
        await sql`insert into workbook_columns (id, workbook_id, name, type, position, operation, config)
                  values (${id === ids.workbookA ? column : randomUUID()}, ${id}, ${op}, 'enrichment', ${position}, ${op}, '{}'::jsonb) on conflict do nothing`;
      }
    }
    // Workspace A, last 24 hours: 3 finished runs, 1 failed; find email 6 found of 8 looked up; one run queued for 40 minutes.
    await run(ids.workbookA, ids.emailColumn, "completed", { found: 4, not_found: 1, error: 0, skipped: 3 });
    await run(ids.workbookA, ids.emailColumn, "completed", { found: 2, not_found: 0, error: 1, needs_input: 5 });
    await run(ids.workbookA, ids.phoneColumn, "failed", { found: 0 });
    await run(ids.workbookA, ids.phoneColumn, "queued", {}, 40);
    // A running run with a row waiting on a provider for 20 minutes.
    const [{ id: working }] = await run(ids.workbookA, ids.emailColumn, "running", {}, 30);
    await sql`insert into workbook_rows (id, workbook_id, position) overriding system value values (910001, ${ids.workbookA}, 0) on conflict do nothing`;
    await sql`insert into workbook_run_rows (run_id, row_id, seq, planned_as, status, updated_at) values (${working}, 910001, 1, 'run', 'calling', now() - interval '20 minutes')`;
    await sql`insert into workbook_imports (workbook_id, source_type, status, counts, finished_at) values (${ids.workbookA}, 'csv', 'failed', '{}'::jsonb, now())`;
    await sql`insert into workbook_exports (workbook_id, created_by, status, delivery, request, rows_total) values (${ids.workbookA}, ${ids.user}, 'failed', 'download', '{}'::jsonb, 3)`;
    // Workspace B has a failure of its own, which A must never see (and the reverse).
    await run(ids.workbookB, (await sql`select id from workbook_columns where workbook_id = ${ids.workbookB} limit 1`)[0].id, "failed", {});
  });

  afterAll(async () => {
    await sql.end();
    await dbSql.end();
  });

  it("counts a workspace's failed runs, imports and exports, its queue wait and its stuck rows", async () => {
    const m = await metrics(ids.a);
    expect(m.workbook_runs_failed_24h!.value).toBe(1);
    expect(m.workbook_run_failure_pct_24h!.value).toBe(33);
    expect(m.workbook_imports_failed_24h!.value).toBe(1);
    expect(m.workbook_exports_failed_24h!.value).toBe(1);
    expect(m.workbook_rows_stuck!.value).toBe(1);
    expect(m.workbook_queue_oldest_seconds!.value).toBeGreaterThanOrEqual(40 * 60 - 5);
    // One failure is a warning; 40 minutes in the queue is past the 30-minute critical line.
    expect(m.workbook_runs_failed_24h!.status).toBe("warn");
    expect(m.workbook_queue_oldest_seconds!.status).toBe("critical");
  });

  it("gives the find rate as found out of looked up, leaving skipped and needs-input rows out", async () => {
    const m = await metrics(ids.a);
    // 6 found of (5 + 3) looked up = 75%.
    expect(m.workbook_find_rate_email_pct_24h!.value).toBe(75);
    // The failed phone run has nothing looked up, so there is no rate to report.
    expect(m.workbook_find_rate_phone_pct_24h!.value).toBeNull();
  });

  it("never mixes one workspace's numbers into another's", async () => {
    const a = await metrics(ids.a);
    const b = await metrics(ids.b);
    expect(b.workbook_runs_failed_24h!.value).toBe(1);
    expect(b.workbook_imports_failed_24h!.value).toBe(0);
    expect(b.workbook_exports_failed_24h!.value).toBe(0);
    expect(b.workbook_rows_stuck!.value).toBe(0);
    expect(b.workbook_find_rate_email_pct_24h!.value).toBeNull();
    expect(a.workbook_runs_failed_24h!.value).toBe(1);
  });

  it("reads the nightly reconciliation only in the platform-wide report, and treats any open mismatch as critical", async () => {
    expect((await metrics(ids.a)).workbook_reconciliation_open!.value).toBeNull();
    const [{ id }] = await sql`insert into credit_reconciliation_runs (summary, started_at) values (${JSON.stringify({ open: 2 })}::text::jsonb, now() + interval '1 minute') returning id`;
    try {
      const platform = await metrics(null);
      expect(platform.workbook_reconciliation_open!.value).toBe(2);
      expect(platform.workbook_reconciliation_open!.status).toBe("critical");
    } finally {
      await sql`delete from credit_reconciliation_runs where id = ${id}`;
    }
  });
});
