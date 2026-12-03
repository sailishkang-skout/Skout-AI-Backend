import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { resolvePostgresSsl } from "./database-url.js";
import * as schema from "./schema/index.js";

type Sql = ReturnType<typeof postgres>;

function openPool(connectionString: string, onQuery?: (query: string) => void) {
  const ssl = resolvePostgresSsl();
  const sql = postgres(connectionString, {
    max: poolMax(),
    // Give connections back when idle, and recycle them, so bursts do not pin connections forever.
    idle_timeout: 30,
    max_lifetime: 60 * 30,
    ...(ssl ? { ssl } : {}),
    // Test hook: observe every statement (used to assert query counts on hot routes).
    ...(onQuery ? { debug: (_connection: number, query: string) => onQuery(query) } : {}),
  });
  return { sql, db: drizzle(sql, { schema }) };
}

export type Db = ReturnType<typeof openPool>["db"];

/** Most connections one process keeps to the database. Override with DB_POOL_MAX. */
function poolMax(): number {
  const n = Number(process.env.DB_POOL_MAX);
  return Number.isInteger(n) && n > 0 ? n : 10;
}

interface SharedPool {
  sql: Sql;
  db: Db;
  users: number;
}

/**
 * One pool per database URL per process. The API process starts ~40 background workers and each
 * called createDb(), so each held its own pool of up to 10 connections that never closed when idle.
 * Together with the other services that filled the staging database (about 47 usable connections),
 * and every service then failed with "remaining connection slots are reserved".
 */
const pools = new Map<string, SharedPool>();

/**
 * The shared pool's `sql`, except that `end()` only releases this caller's share: the pool closes
 * when its last user ends it. A caller ending twice releases once.
 */
function handleFor(key: string, entry: SharedPool): Sql {
  let ended = false;
  return new Proxy(entry.sql, {
    get(target, prop, receiver) {
      if (prop === "end") {
        return async (options?: Parameters<Sql["end"]>[0]) => {
          if (ended) return;
          ended = true;
          entry.users -= 1;
          if (entry.users > 0) return;
          if (pools.get(key) === entry) pools.delete(key);
          await target.end(options);
        };
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
}

export function createDb(connectionString: string, options: { onQuery?: (query: string) => void } = {}): { db: Db; sql: Sql } {
  // A query observer is per caller (tests count one app's statements), so it gets its own pool.
  if (options.onQuery) return openPool(connectionString, options.onQuery);

  let entry = pools.get(connectionString);
  if (!entry) {
    entry = { ...openPool(connectionString), users: 0 };
    pools.set(connectionString, entry);
  }
  entry.users += 1;
  return { db: entry.db, sql: handleFor(connectionString, entry) };
}

/** For tests and diagnostics: shared pools open in this process, and how many callers use them. */
export function sharedPoolStats(): { pools: number; users: number } {
  let users = 0;
  for (const p of pools.values()) users += p.users;
  return { pools: pools.size, users };
}
