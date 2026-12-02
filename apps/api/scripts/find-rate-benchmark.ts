/**
 * WB2-113: find rate of the old fixed waterfall against the new default waterfall, on the same rows.
 *
 *   tsx scripts/find-rate-benchmark.ts generate --rows 1000 --seed 1 --out sample.csv
 *   tsx scripts/find-rate-benchmark.ts run --sample sample.csv --mode simulated --repeats 3 --out ./find-rate-results
 *   tsx scripts/find-rate-benchmark.ts run --sample sample.csv --mode live --repeats 3 --out ./find-rate-results
 *
 * `simulated` uses deterministic fake providers: it checks the harness and the accounting, and says nothing about real
 * find rates. `live` calls the real providers with the keys in the environment (the server's own configuration), so use
 * a test account: every lookup is charged by the provider. Both modes give each engine the providers in its own order:
 * the old engine's registry as the server builds it, and the new waterfall in the managed default order.
 *
 * CSV columns: id, full_name, company_domain, company_name, linkedin_url.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  compareWaterfalls,
  createRegistryFromConfig,
  meetsGoal,
  summarize,
  type BenchProviders,
  type BenchRow,
  type EmailFinder,
  type EmailVerifier,
  type FieldComparison,
  type FirmographicsProvider,
  type PhoneProvider,
  type ProviderRegistry,
} from "@skout/pal";
import { WORKBOOK_PROVIDERS_BY_OPERATION } from "@skout/shared";

const FIRST = ["Ada", "Grace", "Alan", "Linus", "Margaret", "Dennis", "Barbara", "Ken", "Radia", "Tim", "Hedy", "Vint", "Anita", "Guido", "Shafi", "Leslie", "Edsger", "Frances", "Donald", "Karen"];
const LAST = ["Lovelace", "Hopper", "Turing", "Torvalds", "Hamilton", "Ritchie", "Liskov", "Thompson", "Perlman", "Berners", "Lamarr", "Cerf", "Borg", "Rossum", "Goldwasser", "Lamport", "Dijkstra", "Allen", "Knuth", "Jones"];

/** Same seed, same rows. These names and domains are invented: a live run on them will mostly find nothing. */
function generate(rows: number, seed: number): BenchRow[] {
  const pick = <T>(list: T[], key: string) => list[parseInt(createHash("sha256").update(`${seed}|${key}`).digest("hex").slice(0, 8), 16) % list.length]!;
  return Array.from({ length: rows }, (_, i) => {
    const first = pick(FIRST, `f${i}`);
    const last = pick(LAST, `l${i}`);
    const company = `Company ${i}`;
    return { id: `row-${String(i + 1).padStart(4, "0")}`, fullName: `${first} ${last}`, companyName: company, companyDomain: `company-${i}.example`, linkedinUrl: `https://www.linkedin.com/in/${first}-${last}-${i}`.toLowerCase() };
  });
}

const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
const toCsv = (rows: BenchRow[]) =>
  ["id,full_name,company_domain,company_name,linkedin_url", ...rows.map((r) => [r.id, r.fullName, r.companyDomain, r.companyName ?? "", r.linkedinUrl ?? ""].map(csvCell).join(","))].join("\n") + "\n";

function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") (row.push(cell), (cell = ""));
    else if (c === "\n") (row.push(cell), out.push(row), (row = []), (cell = ""));
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) (row.push(cell), out.push(row));
  return out;
}

function readSample(file: string): BenchRow[] {
  const [header, ...lines] = parseCsv(readFileSync(file, "utf8"));
  const col = (name: string) => header!.indexOf(name);
  const need = ["id", "full_name", "company_domain"].map(col);
  if (need.some((i) => i < 0)) throw new Error("The sample needs id, full_name and company_domain columns.");
  const seen = new Set<string>();
  return lines
    .filter((l) => l.length > 1)
    .map((l) => {
      const row: BenchRow = { id: l[col("id")]!, fullName: l[col("full_name")]!, companyDomain: l[col("company_domain")]!, companyName: l[col("company_name")] || undefined, linkedinUrl: l[col("linkedin_url")] || undefined };
      if (seen.has(row.id)) throw new Error(`Duplicate id ${row.id}`);
      seen.add(row.id);
      return row;
    });
}

// ---- simulated providers -----------------------------------------------------------------------------------------------

const h = (...parts: string[]) => parseInt(createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 8), 16) / 0xffffffff;

/**
 * Fake providers with fixed hit rates, the same objects for both engines. They test the harness, not the world.
 * Each person has a true address in one of four patterns (30% first.last, 25% firstlast, 25% flast, 20% first), and
 * the verifiers know it: only the true address is valid.
 */
function simulated(rows: BenchRow[]): { old: ProviderRegistry; sim: BenchProviders["new"] } {
  const patterns = [(f: string, l: string) => `${f}.${l}`, (f: string, l: string) => `${f}${l}`, (f: string, l: string) => `${f[0]}${l}`, (f: string) => f];
  const truth = new Map<string, string>();
  const addressOf = (fullName: string, domain: string) => {
    const [first = "", last = ""] = fullName.toLowerCase().split(/\s+/);
    const r = h("pattern", fullName, domain);
    return `${patterns[r < 0.3 ? 0 : r < 0.55 ? 1 : r < 0.8 ? 2 : 3]!(first, last)}@${domain}`;
  };
  for (const row of rows) truth.set(addressOf(row.fullName, row.companyDomain), row.id);
  const finder = (name: string, hit: number, goodShare: number): EmailFinder => ({
    name,
    async findEmail(fullName, domain) {
      if (h(name, fullName, domain, "hit") > hit) return null;
      return { email: h(name, fullName, domain, "good") < goodShare ? addressOf(fullName, domain) : `${fullName.toLowerCase().replace(/\s+/g, ".")}.old@${domain}`, confidence: 0.8 };
    },
  });
  const verifier = (name: string, unknownShare: number): EmailVerifier => ({
    name,
    async verify(email) {
      if (h(name, email) < unknownShare) return { status: "unknown", deliverabilityScore: 50, catchAll: false, risky: false };
      return truth.has(email) ? { status: "valid", deliverabilityScore: 95, catchAll: false, risky: false } : { status: "invalid", deliverabilityScore: 5, catchAll: false, risky: false };
    },
  });
  const phone = (name: string, hit: number): PhoneProvider => ({ name, async fetchPhone(fullName, domain) { return h(name, fullName, domain) < hit ? { mobile: `+1555${String(Math.floor(h(name, fullName) * 1e7)).padStart(7, "0")}` } : null; } });
  const company = (name: string, hit: number): FirmographicsProvider => ({ name, async fetchCompany(domain) { return h(name, domain) < hit ? { industry: "Software", employeeCount: 50 } : null; } });
  const finders = [finder("sim-a", 0.35, 0.8), finder("sim-b", 0.3, 0.7), finder("sim-c", 0.2, 0.6)];
  const verifiers = [verifier("sim-v1", 0.15), verifier("sim-v2", 0.1), verifier("sim-v3", 0.1)];
  const phones = [phone("sim-p1", 0.2), phone("sim-p2", 0.15), phone("sim-p3", 0.1)];
  const companies = [company("sim-c1", 0.4), company("sim-c2", 0.3)];
  return { old: { emailFinders: finders, emailVerifiers: verifiers, phone: phones, firmographics: companies }, sim: { findEmail: finders, verifyEmail: verifiers, findPhone: phones, companyData: companies } };
}

// ---- live providers ----------------------------------------------------------------------------------------------------

async function live(): Promise<{ providers: BenchProviders; used: Record<string, string[]> }> {
  const { loadEnv } = await import("../src/config/env.js");
  const { palConfigFromEnv } = await import("../src/services/enrichment/index.js");
  const { withEmailIntel } = await import("../src/services/enrichment/email-intel-providers.js");
  const { workbookAdapter } = await import("../src/services/enrichment/provider-adapters.js");
  const config = loadEnv();
  // The old engine's registry exactly as the server builds it.
  const old = withEmailIntel(createRegistryFromConfig(palConfigFromEnv(config), {}), config);
  const ops = { find_email: "findEmail", verify_email: "verifyEmail", find_phone: "findPhone", company_data: "companyData" } as const;
  const lists: Record<string, unknown[]> = {};
  const used: Record<string, string[]> = { old_find_email: old.emailFinders.map((p) => p.name), old_verify_email: old.emailVerifiers.map((p) => p.name), old_find_phone: old.phone.map((p) => p.name), old_company_data: old.firmographics.map((p) => p.name) };
  for (const [operation, key] of Object.entries(ops)) {
    // The managed default order; providers without a platform key are left out, as in a real run.
    const adapters = WORKBOOK_PROVIDERS_BY_OPERATION[operation as keyof typeof ops] ? WORKBOOK_PROVIDERS_BY_OPERATION[operation as keyof typeof ops].flatMap((p) => workbookAdapter(config, operation as never, p, "platform") ?? []) : [];
    lists[key] = adapters;
    used[`new_${operation}`] = adapters.map((a) => a.name);
  }
  return { providers: { old, new: lists as unknown as BenchProviders["new"] }, used };
}

// ---- report ------------------------------------------------------------------------------------------------------------

function table(comparison: FieldComparison[]): string {
  const head = "| Field | Engine | Eligible | Found | Misses | Invalid | Errors | Find rate | Difference |\n|---|---|--:|--:|--:|--:|--:|--:|--:|";
  const rows = comparison.flatMap((c) => [
    `| ${c.field} | old | ${c.old.eligible} | ${c.old.found} | ${c.old.misses} | ${c.old.invalid} | ${c.old.errors} | ${c.old.findRatePct}% | |`,
    `| ${c.field} | new | ${c.new.eligible} | ${c.new.found} | ${c.new.misses} | ${c.new.invalid} | ${c.new.errors} | ${c.new.findRatePct}% | ${c.diffPoints >= 0 ? "+" : ""}${c.diffPoints} pts |`,
  ]);
  return [head, ...rows].join("\n");
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { rows: { type: "string" }, seed: { type: "string" }, out: { type: "string" }, sample: { type: "string" }, mode: { type: "string" }, repeats: { type: "string" }, concurrency: { type: "string" } },
  });
  const command = positionals[0];
  if (command === "generate") {
    const file = values.out ?? "find-rate-sample.csv";
    writeFileSync(file, toCsv(generate(Number(values.rows ?? 1000), Number(values.seed ?? 1))));
    console.log(`wrote ${file}`);
    return;
  }
  if (command !== "run" || !values.sample) throw new Error("usage: find-rate-benchmark.ts generate|run --sample <csv> --mode simulated|live [--repeats 3] [--out dir]");
  const mode = values.mode === "live" ? "live" : "simulated";
  const rows = readSample(values.sample);
  const repeats = Number(values.repeats ?? 3);
  const outDir = values.out ?? "find-rate-results";
  mkdirSync(outDir, { recursive: true });

  let providers: BenchProviders;
  let used: Record<string, string[]> = {};
  if (mode === "live") ({ providers, used } = await live());
  else {
    const s = simulated(rows);
    providers = { old: s.old, new: s.sim };
    used = { all: ["simulated providers (deterministic, no network)"] };
  }

  const runs: Array<{ run: number; startedAt: string; comparison: FieldComparison[]; regressions: string[] }> = [];
  for (let run = 1; run <= repeats; run++) {
    const startedAt = new Date().toISOString();
    const results = await compareWaterfalls(rows, providers, { concurrency: Number(values.concurrency ?? 4), onRow: (n, total) => n % 100 === 0 && console.log(`run ${run}: ${n}/${total}`) });
    const comparison = summarize(results);
    runs.push({ run, startedAt, comparison, regressions: comparison.filter((c) => c.diffPoints < 0).map((c) => c.field) });
    writeFileSync(path.join(outDir, `rows-run${run}.json`), JSON.stringify(results, null, 1));
  }
  const report = { mode, rows: rows.length, repeats, sampleSha256: createHash("sha256").update(readFileSync(values.sample)).digest("hex"), providers: used, runs, meetsGoalEveryRun: runs.every((r) => meetsGoal(r.comparison)) };
  writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(report, null, 2));
  const md = [`# Find-rate run (${mode})`, "", `Rows: ${rows.length}; sample sha256 ${report.sampleSha256}`, "", ...runs.flatMap((r) => [`## Run ${r.run}`, "", table(r.comparison), ""]), `Meets goal in every run: ${report.meetsGoalEveryRun}`].join("\n");
  writeFileSync(path.join(outDir, "summary.md"), md);
  console.log(md);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
