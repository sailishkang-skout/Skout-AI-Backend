/**
 * WB2-113: find rate of the old fixed waterfall against the new default waterfall, on the same rows.
 *
 *   tsx scripts/find-rate-benchmark.ts generate --rows 1000 --seed 1 --out sample.csv
 *   tsx scripts/find-rate-benchmark.ts plan --sample real.csv [--fields company,email,phone]       # no lookups
 *   tsx scripts/find-rate-benchmark.ts run --sample sample.csv --mode simulated --repeats 3 --out ./find-rate-results
 *   tsx scripts/find-rate-benchmark.ts run --sample real.csv --mode live --approved-by "<name>" --max-calls <n> --out <dir>
 *
 * `plan` checks the sample, lists the configured providers and bounds the lookups, without making any.
 * `simulated` uses deterministic fake providers: it checks the harness and the accounting, and says nothing about real
 * find rates. `live` calls the real providers with the keys in the environment (the server's own configuration), so use
 * a test account: every lookup is charged by the provider. Both modes give each engine the providers in its own order:
 * the old engine's registry as the server builds it, and the new waterfall in the managed default order.
 *
 * A live run is refused for a sample that is not what it should be (reserved domains, repeats, ids that say who someone
 * is, a file kept in this repository) and for a field either engine has no real provider for: without a key the server's
 * registry puts in a stub that invents answers. Every lookup is written to the output folder as it happens, no more are
 * started than --max-calls allows, and --resume carries a stopped run on without asking again.
 *
 * CSV columns: id, full_name, company_domain, company_name, linkedin_url.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  boundCalls,
  checkSample,
  compareWaterfalls,
  counted,
  createRegistryFromConfig,
  diagnoseEmail,
  liveProviders,
  meetsGoal,
  runFingerprint,
  summarize,
  type BenchProviders,
  type BenchRow,
  type ComparedField,
  type EmailDiagnosis,
  type EmailFinder,
  type EmailVerifier,
  type FieldComparison,
  type FirmographicsProvider,
  type Lookup,
  type PhoneProvider,
  type ProviderRegistry,
  type RowResult,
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

// ---- lookups and cost ----------------------------------------------------------------------------------------------------

const jsonLines = <T>(file: string): T[] => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : []);

interface LookupLine {
  engine: string;
  operation: string;
  provider: string;
  calls: number;
  answered: number;
  empty: number;
  errors: number;
  /** From the rates given with --unit-costs; null where there is none for this provider and operation. */
  estimatedCost: number | null;
}

function tallyLookups(lookups: Lookup[], rates: Record<string, number>): LookupLine[] {
  const lines = new Map<string, LookupLine>();
  for (const l of lookups) {
    const key = `${l.engine}|${l.operation}|${l.provider}`;
    const line = lines.get(key) ?? { engine: l.engine, operation: l.operation, provider: l.provider, calls: 0, answered: 0, empty: 0, errors: 0, estimatedCost: null };
    line.calls += 1;
    line[l.outcome === "error" ? "errors" : l.outcome] += 1;
    lines.set(key, line);
  }
  return [...lines.values()]
    .map((line) => {
      const rate = rates[`${line.provider}:${line.operation}`];
      return { ...line, estimatedCost: rate === undefined ? null : Math.round(rate * line.calls * 100) / 100 };
    })
    .sort((a, z) => `${a.operation}${a.provider}${a.engine}`.localeCompare(`${z.operation}${z.provider}${z.engine}`));
}

function lookupTable(lines: LookupLine[]): string {
  const head = "| Operation | Provider | Engine | Calls | Answered | Empty | Errors | Estimated cost |\n|---|---|---|--:|--:|--:|--:|--:|";
  return [head, ...lines.map((l) => `| ${l.operation} | ${l.provider} | ${l.engine} | ${l.calls} | ${l.answered} | ${l.empty} | ${l.errors} | ${l.estimatedCost ?? "no rate given"} |`)].join("\n");
}

const emailWhy = (d: EmailDiagnosis) =>
  [
    "| Email difference | Rows |",
    "|---|--:|",
    `| Found by the old engine only | ${d.onlyOld.total} |`,
    `| … by its pattern guess | ${d.onlyOld.patternGuess} |`,
    ...Object.entries(d.onlyOld.byProvider).map(([provider, n]) => `| … by ${provider} | ${n} |`),
    ...Object.entries(d.onlyOld.newOutcome).map(([outcome, n]) => `| … where the new engine said ${outcome} | ${n} |`),
    `| Found by the new engine only | ${d.onlyNew.total} |`,
    `| … after turning down an earlier address | ${d.onlyNew.afterTurnedDown} |`,
    `| … otherwise (another verifier, or a different answer) | ${d.onlyNew.other} |`,
  ].join("\n");

function fieldList(value: string | undefined): ComparedField[] {
  const all: ComparedField[] = ["company", "email", "phone"];
  const asked = value ? value.split(",").map((f) => f.trim()) : all;
  const unknown = asked.filter((f) => !all.includes(f as ComparedField));
  if (unknown.length) throw new Error(`Unknown field: ${unknown.join(", ")}. Use company, email, phone.`);
  return all.filter((f) => asked.includes(f));
}

/** What would stop a live run, and what it could cost in calls. */
async function prepareLive(sample: string, rows: BenchRow[], fields: ComparedField[]) {
  const configured = await live();
  const ready = liveProviders(configured.providers);
  const check = checkSample(rows);
  const eligible = Object.fromEntries((["company", "email", "phone"] as const).map((f) => [f, fields.includes(f) ? check.eligible[f] : 0])) as Record<ComparedField, number>;
  const blockers = [
    ...check.problems.map((p) => `sample: ${p}`),
    ...fields.flatMap((f) => (ready.missing[f] ?? []).map((m) => `${f}: ${m}`)),
    ...(path.resolve(sample).startsWith(path.resolve(import.meta.dirname, "../../..") + path.sep) ? ["sample: keep a file of real people outside the repository"] : []),
  ];
  const names = (list: Array<{ name: string }>) => list.map((p) => p.name);
  const used: Record<string, string[]> = {
    old_company_data: names(ready.providers.old.firmographics),
    new_company_data: names(ready.providers.new.companyData),
    old_find_email: names(ready.providers.old.emailFinders),
    new_find_email: names(ready.providers.new.findEmail),
    old_verify_email: names(ready.providers.old.emailVerifiers),
    new_verify_email: names(ready.providers.new.verifyEmail),
    old_find_phone: names(ready.providers.old.phone),
    new_find_phone: names(ready.providers.new.findPhone),
  };
  return { providers: ready.providers, used, differences: ready.differences, check, blockers, bound: boundCalls(ready.providers, eligible) };
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      rows: { type: "string" }, seed: { type: "string" }, out: { type: "string" }, sample: { type: "string" }, mode: { type: "string" }, repeats: { type: "string" }, concurrency: { type: "string" },
      fields: { type: "string" }, "max-calls": { type: "string" }, "approved-by": { type: "string" }, "unit-costs": { type: "string" }, resume: { type: "boolean" },
    },
  });
  const command = positionals[0];
  if (command === "generate") {
    const file = values.out ?? "find-rate-sample.csv";
    writeFileSync(file, toCsv(generate(Number(values.rows ?? 1000), Number(values.seed ?? 1))));
    console.log(`wrote ${file}`);
    return;
  }
  if ((command !== "run" && command !== "plan") || !values.sample) throw new Error("usage: find-rate-benchmark.ts generate | plan --sample <csv> | run --sample <csv> --mode simulated|live [...]");
  const rows = readSample(values.sample);
  const fields = fieldList(values.fields);

  if (command === "plan") {
    const plan = await prepareLive(values.sample, rows, fields);
    console.log(JSON.stringify({ lookupsMade: 0, sample: plan.check, fields, providers: plan.used, differencesBetweenEngines: plan.differences, callsForOneRun: plan.bound, blockers: plan.blockers }, null, 2));
    return;
  }

  const mode = values.mode === "live" ? "live" : "simulated";
  const repeats = Number(values.repeats ?? (mode === "live" ? 1 : 3));
  const concurrency = Math.max(1, Number(values.concurrency ?? 4));
  const outDir = values.out ?? "find-rate-results";
  const sampleBytes = readFileSync(values.sample);
  const rates = values["unit-costs"] ? (JSON.parse(readFileSync(values["unit-costs"], "utf8")) as Record<string, number>) : {};

  let providers: BenchProviders;
  let used: Record<string, string[]> = {};
  let differences: string[] = [];
  let maxCalls = Number.POSITIVE_INFINITY;
  let mostPerRow = 0;
  if (mode === "live") {
    const plan = await prepareLive(values.sample, rows, fields);
    maxCalls = Number(values["max-calls"]);
    if (!values["approved-by"]?.trim()) plan.blockers.push("approval: say who approved these paid lookups with --approved-by");
    if (!Number.isInteger(maxCalls) || maxCalls <= 0) plan.blockers.push("approval: give the most lookups approved with --max-calls");
    if (plan.blockers.length) throw new Error(`A live run can't start:\n- ${plan.blockers.join("\n- ")}`);
    ({ providers, used, differences } = plan);
    mostPerRow = plan.bound.mostPerRow;
  } else {
    const s = simulated(rows);
    providers = { old: s.old, new: s.sim };
    used = { all: ["simulated providers (deterministic, no network)"] };
    if (values["max-calls"]) maxCalls = Number(values["max-calls"]);
    mostPerRow = boundCalls(providers, checkSample(rows).eligible).mostPerRow;
  }

  mkdirSync(outDir, { recursive: true });
  const fingerprint = runFingerprint(`${mode}|${fields.join(",")}|${sampleBytes.toString("utf8")}`, providers);
  const marker = path.join(outDir, "run.json");
  if (existsSync(marker)) {
    if (!values.resume) throw new Error(`${outDir} already holds a run. Add --resume to carry it on, or choose another --out; saved lookups were paid for.`);
    if ((JSON.parse(readFileSync(marker, "utf8")) as { fingerprint: string }).fingerprint !== fingerprint) throw new Error(`${outDir} holds a run of another sample, mode, fields or providers.`);
  } else writeFileSync(marker, JSON.stringify({ fingerprint, createdAt: new Date().toISOString() }));

  const lookupsFile = (run: number) => path.join(outDir, `lookups-run${run}.jsonl`);
  let calls = Array.from({ length: repeats }, (_, i) => jsonLines<Lookup>(lookupsFile(i + 1)).length).reduce((a, z) => a + z, 0);
  // Rows already under way may each still cost the most a row can, so no new one starts once that would not fit.
  const full = () => calls + mostPerRow * concurrency > maxCalls;

  const runs: Array<{ run: number; startedAt: string; finishedAt: string; rowsMeasured: number; complete: boolean; comparison: FieldComparison[]; emailDiagnosis: EmailDiagnosis; lookups: LookupLine[]; regressions: string[] }> = [];
  for (let run = 1; run <= repeats; run++) {
    const startedAt = new Date().toISOString();
    const rowsFile = path.join(outDir, `rows-run${run}.jsonl`);
    const completed = new Map(jsonLines<RowResult>(rowsFile).map((r) => [r.id, r]));
    const watched = counted(providers, (lookup) => {
      calls += 1;
      appendFileSync(lookupsFile(run), `${JSON.stringify(lookup)}\n`);
    });
    const results = await compareWaterfalls(rows, watched, {
      concurrency,
      fields,
      completed,
      stop: full,
      onResult: (r) => appendFileSync(rowsFile, `${JSON.stringify(r)}\n`),
      onRow: (n, total) => n % 100 === 0 && console.log(`run ${run}: ${n}/${total} rows, ${calls} lookups`),
    });
    const comparison = summarize(results).filter((c) => fields.includes(c.field));
    runs.push({ run, startedAt, finishedAt: new Date().toISOString(), rowsMeasured: results.length, complete: results.length === rows.length, comparison, emailDiagnosis: diagnoseEmail(results), lookups: tallyLookups(jsonLines<Lookup>(lookupsFile(run)), rates), regressions: comparison.filter((c) => c.diffPoints < 0).map((c) => c.field) });
    if (results.length < rows.length) break;
  }
  const complete = runs.length === repeats && runs.every((r) => r.complete);
  const report = {
    mode,
    environment: { node: process.version, platform: process.platform, executedAt: new Date().toISOString() },
    approvedBy: mode === "live" ? values["approved-by"] : null,
    maxCalls: Number.isFinite(maxCalls) ? maxCalls : null,
    lookupsMade: calls,
    rows: rows.length,
    fields,
    repeats,
    complete,
    sample: checkSample(rows),
    sampleSha256: createHash("sha256").update(sampleBytes).digest("hex"),
    providers: used,
    differencesBetweenEngines: differences,
    unitCostsGiven: Boolean(values["unit-costs"]),
    runs,
    // Only a finished run can say the goal is met.
    meetsGoalEveryRun: complete && runs.every((r) => meetsGoal(r.comparison)),
  };
  writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(report, null, 2));
  const md = [
    `# Find-rate run (${mode})${mode === "simulated" ? " — checks the tool only; not real find rates" : ""}`,
    "",
    `Executed ${report.environment.executedAt}, Node ${process.version}. Rows: ${rows.length}; sample sha256 ${report.sampleSha256}. Lookups: ${calls}.${complete ? "" : " **Incomplete: stopped at the lookup limit; do not read as a result.**"}`,
    "",
    ...runs.flatMap((r) => [
      `## Run ${r.run} (${r.rowsMeasured} of ${rows.length} rows)`,
      "",
      table(r.comparison),
      "",
      ...(fields.includes("email") ? [emailWhy(r.emailDiagnosis), ""] : []),
      lookupTable(r.lookups),
      "",
    ]),
    `Meets goal in every run: ${report.meetsGoalEveryRun}`,
  ].join("\n");
  writeFileSync(path.join(outDir, "summary.md"), md);
  console.log(md);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
