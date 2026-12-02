import { afterAll, describe, expect, it } from "vitest";
import net from "node:net";
import { loadEnv } from "../config/env.js";
import { closeLegacyConversionQueue, legacyConversionQueue } from "./legacy-workbook-conversion.queue.js";

/** WB2-101: conversion must be possible again once the queue is back, without restarting the API. Needs Redis. */
const base = loadEnv();

describe.skipIf(!base.REDIS_URL)("the workbook conversion queue and an outage", () => {
  const real = new URL(base.REDIS_URL ?? "redis://127.0.0.1:6379");
  const open = new Set<net.Socket>();
  let server: net.Server | null = null;
  let port = 0;

  /** A stand between the queue and Redis that can be taken away and put back. */
  async function up() {
    server = net.createServer((near) => {
      const far = net.connect(Number(real.port || 6379), real.hostname);
      for (const socket of [near, far]) {
        open.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => void (near.destroy(), far.destroy(), open.delete(socket)));
      }
      near.pipe(far).pipe(near);
    });
    await new Promise<void>((done) => server!.listen(port, "127.0.0.1", done));
    port = (server.address() as net.AddressInfo).port;
  }
  async function down() {
    const closing = new Promise<void>((done) => server!.close(() => done()));
    for (const socket of open) socket.destroy();
    await closing;
  }

  afterAll(async () => {
    await closeLegacyConversionQueue().catch(() => {});
    if (server?.listening) await down();
  });

  it("says no while Redis is away and yes again when it returns", async () => {
    await up();
    const queue = legacyConversionQueue({ ...base, REDIS_URL: `redis://${real.password ? `:${real.password}@` : ""}127.0.0.1:${port}` });
    await down();
    // First asked while it is away.
    expect(await queue.ready()).toBe(false);
    await up();
    await expect.poll(() => queue.ready(), { timeout: 40_000, interval: 500 }).toBe(true);
    await down();
    expect(await queue.ready()).toBe(false);
    await up();
    await expect.poll(() => queue.ready(), { timeout: 40_000, interval: 500 }).toBe(true);
  }, 60_000);
});
