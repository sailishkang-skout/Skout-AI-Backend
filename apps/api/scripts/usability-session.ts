/**
 * WB2-114: a local environment for a usability session, so that a run really fills cells without any real provider,
 * customer or charge. Runs can't start where NODE_ENV is production, staging included, so sessions use this.
 *
 *   export DATABASE_URL=postgresql://…@localhost:…/wb_usability REDIS_URL=redis://localhost:…   # throwaway, migrated
 *   pnpm build
 *   tsx scripts/usability-session.ts serve                      # stand-in providers, then the built API on :3301
 *   tsx scripts/usability-session.ts participant P1             # a new account with an empty workspace
 *
 * The stand-in answers for the people in docs/reports/data/wb2-114-session-prospects.csv (invented): of every ten, seven
 * have a good address, one has none, one has an address that fails verification and one makes the lookup fail, so a
 * participant meets each kind of cell. It refuses a database that isn't local and named for this.
 */
import { spawn } from "node:child_process";
import { createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createDb, schema } from "@skout/db";
import { eq, sql } from "drizzle-orm";

const API_PORT = Number(process.env.USABILITY_API_PORT ?? 3301);
const PROVIDER_PORT = Number(process.env.USABILITY_PROVIDER_PORT ?? 3400);
const WEB_URL = process.env.USABILITY_WEB_URL ?? "http://127.0.0.1:3300/app";
const here = import.meta.dirname;

function localDatabase(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL to a throwaway local database.");
  const { hostname, pathname } = new URL(url);
  if (!["localhost", "127.0.0.1"].includes(hostname) || !pathname.includes("usability")) throw new Error("Only a local database with 'usability' in its name: this creates accounts and credits.");
  return url;
}

const people = () =>
  readFileSync(path.resolve(here, "../../../docs/reports/data/wb2-114-session-prospects.csv"), "utf8")
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => {
      const [fullName, , domain] = line.split(",");
      const [first, ...rest] = fullName!.toLowerCase().split(" ");
      return { first: first!, last: rest.join(" "), domain: domain! };
    });

type Kind = "good" | "none" | "bad" | "fails";
const kindOf = (index: number): Kind => (index % 10 === 7 ? "none" : index % 10 === 8 ? "bad" : index % 10 === 9 ? "fails" : "good");

/** Speaks just enough of Hunter's finder and MillionVerifier. */
function standIn() {
  const list = people();
  const answer = (res: http.ServerResponse, status: number, body: unknown) => setTimeout(() => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)), 250 + Math.random() * 500);
  return http.createServer((req, res) => {
    const url = new URL(req.url!, "http://stand-in");
    if (url.pathname.endsWith("/email-finder")) {
      const index = list.findIndex((p) => p.domain === url.searchParams.get("domain") && p.first === url.searchParams.get("first_name")?.toLowerCase());
      if (index < 0 || kindOf(index) === "none") return answer(res, 200, { data: {} });
      if (kindOf(index) === "fails") return answer(res, 500, {});
      const p = list[index]!;
      return answer(res, 200, { data: { email: `${kindOf(index) === "bad" ? "old." : ""}${p.first}.${p.last}@${p.domain}`, score: 90 } });
    }
    if (url.pathname.includes("/api/v3")) return answer(res, 200, { result: url.searchParams.get("email")?.startsWith("old.") ? "invalid" : "ok" });
    return answer(res, 404, {});
  });
}

function serve() {
  const database = localDatabase();
  const kid = "usability";
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const provider = `http://127.0.0.1:${PROVIDER_PORT}`;
  // Set, even when empty, so that nothing in a local .env file reaches a real service.
  const blank = Object.fromEntries(
    ["WIZA", "PDL", "REVENUEBASE", "EXPLORIUM", "CORESIGNAL", "DATAGMA", "KASPR", "LUSHA", "CONTACTOUT", "COGNISM", "ZEROBOUNCE", "NEVERBOUNCE"].map((p) => [`${p}_API_KEY`, ""])
  );
  const env = {
    ...process.env,
    ...blank,
    EMAIL_INTEL_SERVICE_URL: "",
    OPENROUTER_API_KEY: "",
    RESEND_API_KEY: "",
    SMTP_HOST: "",
    NODE_ENV: "development",
    DATABASE_URL: database,
    PORT: String(API_PORT),
    HUNTER_API_KEY: "stand-in",
    HUNTER_BASE_URL: `${provider}/v2`,
    MILLIONVERIFIER_API_KEY: "stand-in",
    MILLIONVERIFIER_BASE_URL: `${provider}/api/v3`,
    AUTH_MODE: "dual",
    AUTH_CUSTOM_ENABLED: "true",
    CLERK_SECRET_KEY: "sk_test_local_session_not_real",
    CLERK_JWT_ISSUER: "https://session.clerk.accounts.dev",
    AUTH_JWT_KID: kid,
    AUTH_JWT_PRIVATE_KEY: privateKey,
    AUTH_JWT_PUBLIC_KEY_SET: JSON.stringify({ keys: [{ ...createPublicKey(publicKey).export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }] }),
    AUTH_REFRESH_TOKEN_PEPPER: randomBytes(32).toString("base64"),
    CORS_ORIGIN: new URL(WEB_URL).origin,
    FRONTEND_URL: WEB_URL,
    RATE_LIMIT_MAX: "100000",
  };
  standIn().listen(PROVIDER_PORT, "127.0.0.1", () => console.log(`stand-in providers on ${provider}`));
  const api = spawn("node", ["dist/index.js"], { cwd: path.resolve(here, ".."), env, stdio: "inherit" });
  api.on("exit", (code) => process.exit(code ?? 1));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => api.kill(signal));
}

/** A new person's account: signed up, verified, with an empty workspace that has Workbooks V2 and test credits. */
async function participant(label: string) {
  if (!/^P\d{1,2}$|^PILOT\d?$/.test(label)) throw new Error("Label participants P1, P2, … or PILOT: no names.");
  const { db, sql: client } = createDb(localDatabase());
  try {
    const email = `${label.toLowerCase()}-${randomBytes(3).toString("hex")}@usability.test`;
    const password = `Session-${randomBytes(6).toString("base64url")}!7a`;
    const res = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/auth/signup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password, name: `Participant ${label}` }) });
    if (!res.ok) throw new Error(`sign-up answered ${res.status}; is 'serve' running?`);
    await db.execute(sql`UPDATE auth_identities SET email_verified_at = now() WHERE email_at_link = ${email}`);
    const [user] = await db.select().from(schema.users).where(eq(schema.users.email, email));
    const [member] = await db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, user!.id));
    const workspaceId = member!.workspaceId;
    await db.update(schema.workspaces).set({ accessStatus: "active" }).where(eq(schema.workspaces.id, workspaceId));
    await db.insert(schema.entitlements).values({ workspaceId, key: "feature.workbooks_v2", value: true, source: "usability" }).onConflictDoNothing();
    await db.insert(schema.creditBalances).values({ workspaceId, balance: 500 }).onConflictDoUpdate({ target: schema.creditBalances.workspaceId, set: { balance: 500 } });
    const onboarding = { onboarding: { completedAt: new Date().toISOString(), company: { name: "Session Co", industry: "Software", size: "11-50" }, goals: ["pipeline"], icp: { industries: ["Software"] }, people: { titles: ["VP"] }, market: ["US"], leadVolume: "100" } };
    await db.execute(sql`INSERT INTO workspace_icp (workspace_id, config) VALUES (${workspaceId}::uuid, ${JSON.stringify(onboarding)}::jsonb) ON CONFLICT (workspace_id) DO UPDATE SET config = excluded.config`);
    console.log(JSON.stringify({ participant: label, signIn: `${WEB_URL}/sign-in`, email, password }, null, 2));
  } finally {
    await client.end();
  }
}

const [command, label] = process.argv.slice(2);
if (command === "serve") serve();
else if (command === "participant" && label)
  participant(label).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
else {
  console.error("usage: usability-session.ts serve | participant <P1…|PILOT>");
  process.exit(1);
}
