import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, schema } from "@skout/db";
import { createRequestLogWriter } from "../public-api/request-log.js";
import {
  alertFields,
  endpointMetrics,
  isErrorRateAlert,
  reportPublicApiMetrics,
  type EndpointMetrics,
} from "./public-api-metrics.service.js";

describe("public API error-rate alert (PAPI-114)", () => {
  const m = (requests: number, server_errors: number) =>
    ({
      requests,
      server_errors,
      error_rate: server_errors / requests,
    }) as EndpointMetrics;

  it("alerts only over 2%, and only with enough requests", () => {
    expect(isErrorRateAlert(m(100, 2))).toBe(false);
    expect(isErrorRateAlert(m(100, 3))).toBe(true);
    expect(isErrorRateAlert(m(20, 1))).toBe(true);
    expect(isErrorRateAlert(m(19, 19))).toBe(false);
  });

  it("is what the Terraform alert matches on", () => {
    const tf = readFileSync(
      new URL(
        "../../../../deploy/gcp/terraform/monitoring-public-api.tf",
        import.meta.url,
      ),
      "utf8",
    );
    for (const name of [
      "error_rate",
      "reconciliation_mismatch",
      "spike",
    ] as const) {
      expect(alertFields(name, {}).papi_alert).toBe(name);
      expect(tf).toContain(`"${name}"`);
    }
    expect(tf).toContain("papi_alert");
    expect(tf).toContain("papi_metric");
  });
});

const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("public API endpoint metrics (PAPI-114, Postgres)", () => {
  const { db, sql } = createDb(url as string);
  // A quiet month of its own, so other suites' rows never mix in.
  const now = new Date();
  now.setUTCMinutes(now.getUTCMinutes() - 300, 30, 0);
  const inWindow = new Date(now.getTime() - 90_000);
  const path = `/metrics-test-${randomUUID().slice(0, 8)}`;
  let ws = "";
  let lines: { level: string; msg: string; fields: Record<string, unknown> }[] =
    [];
  const log = {
    info: (msg: string, fields?: Record<string, unknown>) => {
      lines.push({ level: "info", msg, fields: fields ?? {} });
    },
    error: (msg: string, _err?: unknown, fields?: Record<string, unknown>) => {
      lines.push({ level: "error", msg, fields: fields ?? {} });
    },
  };
  const add = (
    n: number,
    statusCode: number,
    over: Record<string, unknown> = {},
  ) =>
    db.insert(schema.apiRequestLog).values(
      Array.from({ length: n }, (_, i) => ({
        requestId: randomUUID(),
        workspaceId: ws,
        method: "POST",
        endpoint: path,
        statusCode,
        latencyMs: i + 1,
        ip: "203.0.113.9",
        createdAt: inWindow,
        ...over,
      })),
    );

  beforeAll(async () => {
    ws = randomUUID();
    await db
      .insert(schema.workspaces)
      .values({ id: ws, name: "PAPI-114", slug: `papi114-${ws}` });
  });
  beforeEach(async () => {
    lines = [];
    await db
      .delete(schema.apiRequestLog)
      .where(eq(schema.apiRequestLog.workspaceId, ws));
  });
  afterAll(async () => {
    await db
      .delete(schema.apiRequestLog)
      .where(eq(schema.apiRequestLog.workspaceId, ws));
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await sql.end();
  });

  it("records rate, errors, latency and credits for success and failure", async () => {
    await add(98, 200, { creditsCharged: 2 });
    await add(1, 422);
    await add(1, 500);
    // Outside the 5 minutes.
    await add(5, 500, { createdAt: new Date(now.getTime() - 400_000) });
    const { metrics, alerts } = await reportPublicApiMetrics(db, log, now);
    const mine = metrics.find((m) => m.endpoint === `POST ${path}`)!;
    expect(mine).toMatchObject({
      requests: 100,
      client_errors: 1,
      server_errors: 1,
      error_rate: 0.01,
      credits: 196,
    });
    expect(mine.p50_ms).toBeGreaterThan(45);
    expect(mine.p99_ms).toBeGreaterThanOrEqual(mine.p95_ms);
    expect(mine.p95_ms).toBeGreaterThan(mine.p50_ms);
    expect(alerts.some((a) => a.endpoint === mine.endpoint)).toBe(false);
    expect(
      lines.find((l) => l.fields.papi_metric === mine.endpoint),
    ).toMatchObject({
      level: "info",
      fields: { requests: 100, credits: 196 },
    });
  });

  it("logs an alert when over 2% of requests fail on our side", async () => {
    await add(97, 200);
    await add(3, 500);
    await reportPublicApiMetrics(db, log, now);
    expect(
      lines.find(
        (l) => l.level === "error" && l.fields.endpoint === `POST ${path}`,
      )?.fields,
    ).toMatchObject({
      papi_alert: "error_rate",
      server_errors: 3,
      requests: 100,
    });
  });

  it("never alerts on the caller's own mistakes", async () => {
    await add(50, 401);
    const { alerts } = await reportPublicApiMetrics(db, log, now);
    expect(alerts.some((a) => a.endpoint === `POST ${path}`)).toBe(false);
  });

  it("puts no key, email, IP or workspace in a line", async () => {
    await add(30, 500);
    await reportPublicApiMetrics(db, log, now);
    const text = JSON.stringify(lines);
    for (const secret of ["203.0.113.9", ws, "sk_live_", "@"])
      expect(text).not.toContain(secret);
  });

  it("counts requests written by the real request log", async () => {
    await createRequestLogWriter(db)({
      requestId: randomUUID(),
      workspaceId: ws,
      apiKeyId: null,
      method: "GET",
      endpoint: path,
      statusCode: 200,
      errorCode: null,
      creditsCharged: 1,
      priceApplied: null,
      latencyMs: 12,
      ip: "203.0.113.9",
      userAgent: null,
    } as never);
    const t = Date.now();
    const metrics = await endpointMetrics(
      db,
      new Date(t - 60_000),
      new Date(t + 60_000),
    );
    expect(metrics.find((m) => m.endpoint === `GET ${path}`)).toMatchObject({
      requests: 1,
      credits: 1,
      p95_ms: 12,
    });
  });
});
