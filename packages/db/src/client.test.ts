import { afterEach, describe, expect, it } from "vitest";
import { createDb, sharedPoolStats } from "./client.js";

// postgres-js connects lazily, so these pools never open a connection: no database needed.
const URL_A = "postgresql://u:p@127.0.0.1:1/a";
const URL_B = "postgresql://u:p@127.0.0.1:1/b";

describe("createDb shared pool", () => {
  afterEach(() => {
    expect(sharedPoolStats()).toEqual({ pools: 0, users: 0 });
  });

  it("gives every caller in a process the same pool for the same database", async () => {
    const one = createDb(URL_A);
    const two = createDb(URL_A);
    const other = createDb(URL_B);
    expect(one.db).toBe(two.db);
    expect(other.db).not.toBe(one.db);
    expect(sharedPoolStats()).toEqual({ pools: 2, users: 3 });
    await Promise.all([one.sql.end(), two.sql.end(), other.sql.end()]);
  });

  it("keeps the pool open until its last user ends it, and counts a double end once", async () => {
    const one = createDb(URL_A);
    const two = createDb(URL_A);
    await one.sql.end();
    await one.sql.end();
    expect(sharedPoolStats()).toEqual({ pools: 1, users: 1 });
    await two.sql.end();
    expect(sharedPoolStats()).toEqual({ pools: 0, users: 0 });
    // A later caller gets a fresh pool.
    const three = createDb(URL_A);
    expect(three.db).not.toBe(one.db);
    await three.sql.end();
  });

  it("gives a caller that observes queries its own pool", async () => {
    const shared = createDb(URL_A);
    const observed = createDb(URL_A, { onQuery: () => {} });
    expect(observed.db).not.toBe(shared.db);
    expect(sharedPoolStats()).toEqual({ pools: 1, users: 1 });
    await Promise.all([shared.sql.end(), observed.sql.end()]);
  });

  it("still behaves as the postgres tag for other calls", () => {
    const { sql } = createDb(URL_A);
    expect(typeof sql.begin).toBe("function");
    expect(typeof sql.unsafe).toBe("function");
    return sql.end();
  });
});
