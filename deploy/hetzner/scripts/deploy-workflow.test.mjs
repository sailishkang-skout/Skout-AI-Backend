import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const workflow = readFileSync(path.join(root, ".github/workflows/deploy-hetzner.yml"), "utf8");

/** The text of one step, from its name to the next step. */
function step(name) {
  const start = workflow.indexOf(`      - name: ${name}\n`);
  assert.ok(start >= 0, `no step named ${name}`);
  const next = workflow.indexOf("\n      - name: ", start + 1);
  return workflow.slice(start, next < 0 ? undefined : next);
}

test("services are rolled back only after the stack deploy was attempted", () => {
  assert.match(step("Deploy stack"), /\n {8}id: deploy\n/);
  assert.match(step("Roll back on failure"), /\n {8}if: failure\(\) && steps\.deploy\.outcome != 'skipped'\n/);
  // Every step that can fail before the deploy comes before it.
  for (const name of ["Free disk on the cluster", "Run migrations"]) assert.ok(workflow.indexOf(`- name: ${name}`) < workflow.indexOf("- name: Deploy stack"), name);
});

test("a slow or dropped connection to the manager is retried", () => {
  assert.match(step("Configure SSH to the Swarm manager"), /ServerAliveInterval 15\\n/);
  assert.match(step("Configure SSH to the Swarm manager"), /ConnectionAttempts 3\\n/);
  assert.match(step("Free disk on the cluster"), /for attempt in 1 2 3 4; do\s+docker image prune -a -f && break/);
});
