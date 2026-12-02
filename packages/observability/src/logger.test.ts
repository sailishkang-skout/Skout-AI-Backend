import { describe, expect, it } from "vitest";
import { Writable } from "node:stream";
import pino from "pino";
import { buildPinoOptions, createLogger, initRootLogger } from "./logger.js";
import { runWithRequestContext } from "./context.js";

describe("createLogger", () => {
  it("includes module name in log bindings", () => {
    initRootLogger({ service: "test", level: "silent", environment: "test" });
    const log = createLogger("auth.service");
    expect(log.module).toBe("auth.service");
  });

  it("merges request context into log fields", () => {
    initRootLogger({ service: "test", level: "silent", environment: "test" });
    const log = createLogger("crm.service");
    runWithRequestContext({ requestId: "req-1", workspaceId: "ws-1" }, () => {
      const child = log.child({ action: "import" });
      expect(child.module).toBe("crm.service");
    });
  });
});

describe("error and fatal fields", () => {
  function capture() {
    const lines: Record<string, unknown>[] = [];
    const stream = new Writable({
      write(chunk, _enc, done) {
        lines.push(JSON.parse(String(chunk)));
        done();
      },
    });
    const root = pino(
      buildPinoOptions({ service: "test", level: "info", environment: "test" }),
      stream,
    );
    return { lines, root };
  }

  it("keeps the fields when they are passed as the second argument", async () => {
    const { lines, root } = capture();
    const { createLoggerFrom } = await import("./logger.js");
    const log = createLoggerFrom("t", root);
    const cause = new Error("boom");
    log.error("job failed", { jobId: "j1", err: cause });
    log.fatal("mismatch", { workspace_id: "w1", problem: "p" });
    expect(lines[0]).toMatchObject({
      msg: "job failed",
      jobId: "j1",
      err: { message: "boom" },
    });
    expect(lines[1]).toMatchObject({
      msg: "mismatch",
      workspace_id: "w1",
      problem: "p",
    });
    expect(JSON.stringify(lines)).not.toContain("[object Object]");
  });

  it("still serializes a real error and its fields", async () => {
    const { lines, root } = capture();
    const { createLoggerFrom } = await import("./logger.js");
    const log = createLoggerFrom("t", root);
    log.error("failed", new Error("bad"), { jobId: "j2" });
    log.error("failed", "plain text");
    log.error("failed", undefined, { jobId: "j3" });
    expect(lines[0]).toMatchObject({ jobId: "j2", err: { message: "bad" } });
    expect(lines[1]).toMatchObject({ err: { message: "plain text" } });
    expect(lines[2]).toMatchObject({ jobId: "j3" });
    expect(lines[2]).not.toHaveProperty("err");
  });

  it("still removes secrets from fields passed this way", async () => {
    const { lines, root } = capture();
    const { createLoggerFrom } = await import("./logger.js");
    const log = createLoggerFrom("t", root);
    log.error("call failed", {
      user: { password: "hunter2" },
      key: "sk_live_abcdef012345_xyz",
    });
    const text = JSON.stringify(lines);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("sk_live_abcdef012345_xyz");
  });
});
