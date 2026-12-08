import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const cdk = readFileSync(path.join(root, "infra/lib/stacks/compute-stack.ts"), "utf8");
const caddy = readFileSync(path.join(root, "deploy/hetzner/swarm/Caddyfile"), "utf8");

// Every "/api/v1/..." path the ALB sends to the CRM service lives between the CRM service definition
// and the api JWKS rule. Caddy must send exactly those to `crm`, or they fall through to `api` and 404.
function crmPathsFromCdk() {
  const start = cdk.indexOf('const crmEcs = new SkoutEcsService(this, "CrmService"');
  const end = cdk.indexOf("if (apiEcs.targetGroup)", start);
  assert.ok(start > 0 && end > start, "could not locate the CRM routing block in compute-stack.ts");
  const block = cdk.slice(start, end);
  return [...new Set(block.match(/"\/api\/v1\/[^"]+"/g)?.map((s) => s.slice(1, -1)) ?? [])];
}

function crmMatcherPaths() {
  const line = caddy.split("\n").find((l) => l.trim().startsWith("@crm path"));
  assert.ok(line, "Caddyfile has no `@crm path` matcher");
  return line.trim().split(/\s+/).slice(2);
}

test("Caddy routes every CRM path the ALB routed to the crm service", () => {
  const expected = crmPathsFromCdk();
  assert.ok(expected.length >= 15, `expected many CRM paths from the CDK, found ${expected.length}`);
  const actual = new Set(crmMatcherPaths());
  const missing = expected.filter((p) => !actual.has(p));
  assert.deepEqual(missing, [], `Caddyfile @crm is missing: ${missing.join(", ")}`);
});

test("Caddy does not send api-owned paths to crm", () => {
  const actual = crmMatcherPaths();
  assert.ok(!actual.includes("/api/v1/dashboard/summary*"), "dashboard/summary belongs to the api service");
  assert.ok(!actual.includes("/api/*"));
});

// PAPI-001 / public API PRD §9.3: /api/public/* goes to the api service with cookies stripped on the way in,
// and CORS and Set-Cookie headers stripped on the way out. It must come before the general /api/* rule.
function publicApiBlock() {
  const start = caddy.indexOf("handle /api/public/* {");
  assert.ok(start > 0, "Caddyfile has no `handle /api/public/*` block");
  const end = caddy.indexOf("\n\t}\n", start);
  return { start, body: caddy.slice(start, end) };
}

test("Caddy sends the public API to the api service without cookies or CORS", () => {
  const { start, body } = publicApiBlock();
  assert.ok(start < caddy.indexOf("handle /api/* {"), "the public API rule must come before /api/*");
  assert.match(body, /request_header -Cookie/);
  assert.match(body, /reverse_proxy api:3001/);
  assert.match(body, /header_down -Access-Control-\*/);
  assert.match(body, /header_down -Set-Cookie/);
});

// Vercel sits in front, so the peer address Caddy sees is Vercel's. Only a caller holding the shared secret may say
// what the client address is; everyone else is refused, or they could forge it on the direct host.
test("Caddy only accepts the public API from the website, and forwards the client address it reports", () => {
  const { body } = publicApiBlock();
  assert.match(body, /@edge header X-Skout-Edge-Secret \{\$EDGE_SHARED_SECRET\}/);
  assert.match(body, /handle @edge \{/);
  assert.match(body, /header_up X-Forwarded-For \{header\.X-Skout-Client-Ip\}/);
  assert.match(body, /header_up -X-Skout-Edge-Secret/);
  assert.match(body, /header_up -X-Skout-Client-Ip/);
  // PAPI-094: the country travels the same trusted way as the client address.
  assert.match(body, /header_up X-Skout-Country \{header\.X-Skout-Client-Country\}/);
  assert.match(body, /header_up -X-Skout-Client-Country/);
  assert.match(body, /handle \{\s+respond 403\s+\}/);
});

test("the stack and the deploy workflow pass the edge secret to Caddy", () => {
  const stack = readFileSync(path.join(root, "deploy/hetzner/swarm/stack.yml"), "utf8");
  const workflow = readFileSync(path.join(root, ".github/workflows/deploy-hetzner.yml"), "utf8");
  assert.match(stack, /EDGE_SHARED_SECRET: \$\{EDGE_SHARED_SECRET/);
  assert.match(workflow, /EDGE_SHARED_SECRET: \$\{\{ secrets\.EDGE_SHARED_SECRET \}\}/);
});

test("Caddy refuses upgrade requests to the web app, and only to it", () => {
  const web = caddy.slice(caddy.lastIndexOf("handle {", caddy.indexOf("reverse_proxy web:3000")), caddy.indexOf("reverse_proxy web:3000"));
  assert.match(web, /@upgrade header Upgrade \*\n\t\trespond @upgrade 400\n/);
  assert.equal(caddy.match(/@upgrade/g).length, 2, "one matcher and its response: nothing else is refused");
});

function block(opening) {
  const start = caddy.indexOf(opening);
  assert.ok(start > 0, `Caddyfile has no \`${opening}\``);
  let depth = 0;
  for (let i = caddy.indexOf("{", start); i < caddy.length; i++) {
    if (caddy[i] === "{") depth++;
    else if (caddy[i] === "}" && --depth === 0) return caddy.slice(start, i + 1);
  }
  throw new Error(`unclosed ${opening}`);
}

test("the app's /api/* and CRM calls take the user's address from the website only with the edge secret", () => {
  // Live test 2026-12-08: behind the website's proxy every user had Vercel's address (a new key's allowlist,
  // rate limits, audit logs).
  for (const [opening, name] of [["handle /api/* {", "edge_api"], ["handle @crm {", "edge_crm"]]) {
    const body = block(opening);
    assert.ok(body.includes("@" + name + " header X-Skout-Edge-Secret {$EDGE_SHARED_SECRET}"), opening);
    const edgeHandle = body.indexOf("handle @" + name + " {");
    assert.ok(edgeHandle > 0 && body.indexOf("import edge_client", edgeHandle) > edgeHandle, opening);
    assert.match(body, /handle \{[\s\S]*?import no_edge_client/, opening);
  }
  const edge = block("(edge_client) {");
  assert.match(edge, /header_up X-Forwarded-For \{header\.X-Skout-Client-Ip\}/);
  for (const snippet of [edge, block("(no_edge_client) {")]) {
    assert.match(snippet, /header_up -X-Skout-Edge-Secret/);
    assert.match(snippet, /header_up -X-Skout-Client-Ip/);
  }
});
