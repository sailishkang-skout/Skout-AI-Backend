import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "release-guard.sh");

/** A stand-in manager: service definitions in a file, a log of rollbacks, and switches to make it fail. */
function cluster(services) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "release-guard-"));
  const state = path.join(dir, "state.json");
  const rolled = path.join(dir, "rolled-back");
  const set = (next) => writeFileSync(state, JSON.stringify(next));
  set({ services });
  writeFileSync(rolled, "");
  writeFileSync(
    path.join(dir, "docker"),
    `#!/usr/bin/env node
const fs = require("fs");
const s = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
const [, verb, name] = process.argv.slice(2);
if (s.down) { console.error("ssh: connect to host port 22: Connection timed out"); process.exit(1); }
if (s.flaky > 0) { s.flaky -= 1; fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(s)); process.exit(1); }
if (verb === "ls") console.log(Object.keys(s.services).join("\\n"));
else if (verb === "inspect") console.log(JSON.stringify(s.services[name]));
else if (verb === "rollback") { if ((s.refuses || []).includes(name)) process.exit(1); fs.appendFileSync(${JSON.stringify(rolled)}, name + "\\n"); }
`
  );
  chmodSync(path.join(dir, "docker"), 0o755);
  // Not every machine that runs these tests has GNU sha256sum.
  writeFileSync(path.join(dir, "sha256sum"), `#!/usr/bin/env node\nconst c = require("crypto").createHash("sha256"); process.stdin.on("data", (d) => c.update(d)).on("end", () => console.log(c.digest("hex") + "  -"));\n`);
  chmodSync(path.join(dir, "sha256sum"), 0o755);
  const file = path.join(dir, "before");
  const run = (mode) => spawnSync("bash", [script, mode, file], { encoding: "utf8", env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, GUARD_RETRY_DELAY_SECS: "0" } });
  return { run, set, file, rolledBack: () => readFileSync(rolled, "utf8").split("\n").filter(Boolean) };
}
const before = { skout_api: { image: "api:1" }, skout_web: { image: "web:1" }, skout_redis: { image: "redis:7" } };

test("rolls back nothing when the stack deploy never started", () => {
  const c = cluster(before);
  const out = c.run("rollback");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /never started/);
  assert.deepEqual(c.rolledBack(), []);
});

test("rolls back only the services whose definition the deploy changed", () => {
  const c = cluster(before);
  assert.equal(c.run("snapshot").status, 0);
  // api updated; web updated and already put back by Swarm; redis never touched; worker new.
  c.set({ services: { ...before, skout_api: { image: "api:2" }, skout_worker: { image: "api:2" } } });
  const out = c.run("rollback");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(c.rolledBack(), ["skout_api"]);
});

test("rolls back nothing when the deploy failed without reaching any service", () => {
  const c = cluster(before);
  c.run("snapshot");
  assert.equal(c.run("rollback").status, 0);
  assert.deepEqual(c.rolledBack(), []);
});

test("asks again when the manager drops a connection", () => {
  const c = cluster(before);
  c.run("snapshot");
  c.set({ services: { ...before, skout_api: { image: "api:2" } }, flaky: 2 });
  assert.equal(c.run("rollback").status, 0);
  assert.deepEqual(c.rolledBack(), ["skout_api"]);
});

test("fails loudly when it cannot reach the manager or a rollback is refused", () => {
  const c = cluster(before);
  c.run("snapshot");
  c.set({ services: before, down: true });
  const unreachable = c.run("rollback");
  assert.equal(unreachable.status, 1);
  assert.match(unreachable.stderr, /ROLLBACK NOT DONE/);
  c.set({ services: { ...before, skout_api: { image: "api:2" } }, refuses: ["skout_api"] });
  const refused = c.run("rollback");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /ROLLBACK NOT DONE for: skout_api/);
});

test("will not let a deploy start without knowing what is running", () => {
  const c = cluster(before);
  c.set({ services: before, down: true });
  assert.equal(c.run("snapshot").status, 1);
  assert.equal(existsSync(c.file), false);
});

test("a first deploy, with no services yet, can be noted", () => {
  const c = cluster({});
  const out = c.run("snapshot");
  assert.equal(out.status, 0, out.stderr);
});
