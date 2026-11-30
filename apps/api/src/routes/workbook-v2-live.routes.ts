import type { ServerResponse } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { createLogger } from "@skout/observability";
import { mayWatch, readChanges, type ChangeSet } from "../services/workbook-live.service.js";
import { WorkbookV2Error } from "../services/workbook-v2.service.js";
import { apiError } from "../utils/http.js";
import { workbookRouteHelpers } from "./workbook-v2.common.js";

/**
 * Following a workbook's runs as they happen (WB2-055), two ways over the same feed:
 *
 *  - `GET /changes?cursor=&wait=` answers at once when there is news, or holds the request until there is (long
 *    polling). It works through every proxy and gateway.
 *  - `GET /events` is a server-sent event stream, for deployments whose proxies don't buffer responses.
 *
 * Both are for one signed-in person, workspace and workbook. Access is checked when the request arrives and again
 * while it is held open, and a stream is closed after a minute so that its sign-in is checked afresh.
 */
const log = createLogger("workbook-v2-live");

/** Changes are looked for this often, so they arrive within two seconds and in batches. Mutable for tests. */
export const liveTiming = { checkMs: 750, accessMs: 5_000, heartbeatMs: 10_000, streamMs: 60_000, drainMs: 15_000 };
export const MAX_WAIT_SECONDS = 25;
/** Held-open requests one person may have at once, on one API instance. */
export const MAX_OPEN_PER_USER = 10;

const idParams = z.object({ id: z.string().uuid() });
const cursor = z.string().min(1).max(30_000);
const changesQuery = z.object({ cursor: cursor.optional(), wait: z.coerce.number().int().min(0).max(MAX_WAIT_SECONDS).default(0) }).strict();
const eventsQuery = z.object({ cursor: cursor.optional() }).strict();
const LIMITS = { rateLimit: { max: 240, timeWindow: "1 minute" } };

export async function workbookV2LiveRoutes(app: FastifyInstance) {
  const { authorize, handle } = workbookRouteHelpers(app);
  const open = new Map<string, number>();
  const ending = new Set<() => void>();
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;
    for (const end of ending) end();
  });

  /** Counts a held-open request against its person; null when they already have too many. */
  function hold(userId: string): (() => void) | null {
    const mine = open.get(userId) ?? 0;
    if (mine >= MAX_OPEN_PER_USER) return null;
    open.set(userId, mine + 1);
    return () => {
      const left = (open.get(userId) ?? 1) - 1;
      if (left) open.set(userId, left);
      else open.delete(userId);
    };
  }

  /** Resolves after `ms`, or sooner when the connection or the server is closing. */
  function watchConnection(reply: FastifyReply) {
    let gone = false;
    let wake = () => {};
    const end = () => {
      gone = true;
      wake();
    };
    reply.raw.once("close", end);
    ending.add(end);
    return {
      get gone() {
        return gone || closing;
      },
      sleep: (ms: number) =>
        new Promise<void>((resolve) => {
          if (gone || closing) return resolve();
          const timer = setTimeout(resolve, ms);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        }),
      done: () => void ending.delete(end),
    };
  }

  const tooMany = () => new WorkbookV2Error("TOO_MANY_SUBSCRIPTIONS", 429, "Too many open subscriptions. Close some tabs and try again.");
  const revoked = () => new WorkbookV2Error("ACCESS_REVOKED", 403, "You no longer have access to this workbook.");

  async function prepare(request: FastifyRequest) {
    const { db, actor } = await authorize(request, "enrichment:read");
    const { id } = idParams.parse(request.params);
    const query = eventsQuery.parse(request.query ?? {});
    // A browser that reconnects by itself says how far it got.
    const resumed = cursor.safeParse(request.headers["last-event-id"]);
    const release = hold(request.userId!);
    if (!release) throw tooMany();
    const since = resumed.success ? resumed.data : query.cursor;
    try {
      return { db, actor, id, release, since, first: await readChanges(db, actor.workspaceId, id, since) };
    } catch (error) {
      release();
      throw error;
    }
  }

  app.get("/workbooks-v2/:id/changes", { config: LIMITS }, async (request: FastifyRequest, reply: FastifyReply) =>
    handle(async () => {
      const { db, actor } = await authorize(request, "enrichment:read");
      const { id } = idParams.parse(request.params);
      const query = changesQuery.parse(request.query ?? {});
      const release = hold(request.userId!);
      if (!release) throw tooMany();
      const connection = watchConnection(reply);
      try {
        const until = Date.now() + (request.method === "HEAD" ? 0 : query.wait * 1_000);
        let checked = Date.now();
        let found = await readChanges(db, actor.workspaceId, id, query.cursor);
        while (!found.news && !connection.gone && Date.now() < until) {
          await connection.sleep(Math.min(liveTiming.checkMs, until - Date.now()));
          // Nothing is handed to someone whose access went while they waited.
          const next = await readChanges(db, actor.workspaceId, id, query.cursor);
          if (next.news || Date.now() - checked >= liveTiming.accessMs) {
            if (!(await mayWatch(db, actor.workspaceId, request.userId!))) throw revoked();
            checked = Date.now();
          }
          found = next;
        }
        // A request let go because the server is closing must not leave its connection open behind it.
        return { status: 200, body: { data: found.changes }, headers: { "cache-control": "no-store", ...(closing ? { connection: "close" } : {}) } };
      } finally {
        connection.done();
        release();
      }
    })(request, reply)
  );

  app.get("/workbooks-v2/:id/events", { config: LIMITS }, async (request: FastifyRequest, reply: FastifyReply) => {
    // Everything that can be refused is refused before the stream opens, with an ordinary error answer.
    let start: Awaited<ReturnType<typeof prepare>>;
    try {
      start = await prepare(request);
    } catch (error) {
      if (!(error instanceof WorkbookV2Error)) throw error;
      return reply.status(error.statusCode).send(apiError(error.code, error.message, error.statusCode, { requestId: request.id, details: error.details }));
    }
    const { db, actor, id, release } = start;
    // Fastify answers HEAD through this handler too; there is nothing to stream to it.
    if (request.method === "HEAD") {
      release();
      return reply.status(200).header("cache-control", "no-store").send();
    }
    const connection = watchConnection(reply);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      ...(reply.getHeaders() as Record<string, string>),
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
      // The connection ends with the stream, so a closing server is not left waiting on it.
      connection: "close",
    });
    try {
      let since = start.since;
      let found = start.first;
      const began = Date.now();
      let checked = began;
      let wrote = began;
      await write(res, "retry: 2000\n\n");
      for (;;) {
        if (found.news) {
          // A browser too slow to take a batch is waited for, so changes pile up in the database, not in memory.
          await write(res, event("changes", found.changes, found.changes.cursor));
          wrote = Date.now();
          since = found.changes.cursor;
        } else if (Date.now() - wrote >= liveTiming.heartbeatMs) {
          await write(res, ": ping\n\n");
          wrote = Date.now();
        }
        await connection.sleep(liveTiming.checkMs);
        if (connection.gone) break;
        if (Date.now() - began >= liveTiming.streamMs) {
          await write(res, event("reconnect", {}));
          break;
        }
        found = await readChanges(db, actor.workspaceId, id, since);
        if (found.news || Date.now() - checked >= liveTiming.accessMs) {
          if (!(await mayWatch(db, actor.workspaceId, request.userId!))) {
            await write(res, event("closed", { reason: "access" }));
            break;
          }
          checked = Date.now();
        }
      }
    } catch (error) {
      if (error instanceof WorkbookV2Error && error.code === "NOT_FOUND") await write(res, event("closed", { reason: "not_found" })).catch(() => {});
      else log.warn("a workbook event stream ended early", { workbookId: id, error: error instanceof Error ? error.name : "unknown" });
    } finally {
      connection.done();
      release();
      res.end();
    }
  });
}

function event(name: string, data: ChangeSet | Record<string, unknown>, id?: string): string {
  return `${id ? `id: ${id}\n` : ""}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Writes, waiting when the connection's buffer is full; gives up on one that stays full or closes. */
function write(res: ServerResponse, text: string): Promise<void> {
  if (res.destroyed || res.writableEnded) return Promise.reject(new Error("closed"));
  if (res.write(text)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      res.off("drain", onDrain);
      res.off("close", onClose);
      if (error) reject(error);
      else resolve();
    };
    const onDrain = () => finish();
    const onClose = () => finish(new Error("closed"));
    const timer = setTimeout(() => {
      res.destroy();
      finish(new Error("too slow"));
    }, liveTiming.drainMs);
    res.once("drain", onDrain);
    res.once("close", onClose);
  });
}
