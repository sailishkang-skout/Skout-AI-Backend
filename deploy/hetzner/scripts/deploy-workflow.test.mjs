import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

test("what is running is noted just before the deploy, and only changes to it are rolled back", () => {
  const deploy = step("Deploy stack");
  assert.ok(deploy.indexOf("release-guard.sh snapshot") > 0 && deploy.indexOf("release-guard.sh snapshot") < deploy.indexOf("docker stack deploy --detach=false"));
  assert.match(step("Roll back on failure"), /release-guard\.sh rollback/);
  assert.doesNotMatch(step("Roll back on failure"), /\|\| true/);
});

test("the manager is checked before anything is asked of it, and the deployed commits are recorded", () => {
  assert.ok(workflow.indexOf("- name: Check the Swarm manager answers") < workflow.indexOf("- name: Registry login on the cluster"));
  assert.match(step("Record what is being deployed"), /backend:\. frontend:frontend/);
});

test("migrations run before the deploy, and the health checks after it", () => {
  const order = ["Run migrations", "Deploy stack", "Wait for services to converge", "Fail if any service rolled back", "Smoke test", "Roll back on failure"].map((name) => workflow.indexOf(`- name: ${name}\n`));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test("SSH goes through an IAP tunnel when Google sign-in is set up, and the host key is still checked", () => {
  assert.match(workflow, /\n  id-token: write\n/);
  for (const name of ["Sign in to Google Cloud for the IAP tunnel", "Open the IAP tunnel to the Swarm manager"]) assert.match(step(name), /if: \$\{\{ vars\.GCP_WORKLOAD_IDENTITY_PROVIDER != '' \}\}/);
  assert.ok(workflow.indexOf("- name: Open the IAP tunnel to the Swarm manager") < workflow.indexOf("- name: Configure SSH to the Swarm manager"));
  assert.match(step("Configure SSH to the Swarm manager"), /HostKeyAlias %s/);
  // Without the variables the runner connects directly, as before.
  assert.match(step("Configure SSH to the Swarm manager"), /DOCKER_HOST=ssh:\/\/\$\{SSH_USER\}@\$\{MANAGER_IP\}/);
  assert.doesNotMatch(workflow, /StrictHostKeyChecking[ =]+no/i);
});

test("no line of a script falls out of the workflow's indentation", () => {
  // A line break typed inside a quoted string does exactly that, and GitHub then refuses the whole file.
  const stray = workflow.split("\n").filter((line) => line && !/^(\s|#|name:|on:|permissions:|concurrency:|env:|jobs:)/.test(line));
  assert.deepEqual(stray, []);
});

test("a disk report that fails does not stop a deploy, and a prune that keeps failing still does", () => {
  const script = step("Free disk on the cluster").split("run: |\n")[1];
  // The step's own script, as the runner runs it, against a stand-in for docker.
  const run = (docker) => spawnSync("bash", ["-e", "-c", `docker() { ${docker}; }\nsleep() { :; }\n${script}`], { encoding: "utf8" });
  const broken = run('if [ "$1 $2" = "system df" ]; then echo "rw layer snapshot not found for container" >&2; return 1; fi');
  assert.equal(broken.status, 0, broken.stderr);
  assert.match(broken.stdout, /::warning::The disk report failed/);
  const healthy = run(":");
  assert.equal(healthy.status, 0, healthy.stderr);
  assert.doesNotMatch(healthy.stdout, /::warning::/);
  assert.notEqual(run("return 1").status, 0);
});

test("Workbooks runs spend Data Credits only where the variable says exactly 'shared'", () => {
  assert.match(workflow, /WORKBOOK_CREDIT_HOLDS: \$\{\{ vars\.WORKBOOK_CREDIT_HOLDS \}\}/);
  assert.match(workflow, /if \[ "\$WORKBOOK_CREDIT_HOLDS" = shared \]; then echo 'WORKBOOK_CREDIT_HOLDS=shared' >> deploy\/hetzner\/env\/api\.env; fi/);
});

test("HubSpot company scopes are asked for only where the variable says exactly 'true'", () => {
  for (const name of ["HUBSPOT_COMPANY_SCOPES", "HUBSPOT_COMPANY_WRITE_SCOPES"]) {
    assert.match(workflow, new RegExp(`${name}: \\$\\{\\{ vars\\.${name} \\}\\}`));
    assert.match(workflow, new RegExp(`if \\[ "\\$${name}" = true \\]; then echo '${name}=true' >> deploy/hetzner/env/api\\.env; fi`));
  }
});
