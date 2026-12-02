import {
  COMPANY_SIGNALS,
  COMPANY_STAGES,
  CONTACT_SIGNALS,
  DEPARTMENTS,
  FUNDING_ROUNDS,
  JOB_FUNCTIONS,
  SENIORITY_OPTIONS,
  type SearchFiltersInput,
} from "@skout/shared";
import { createLogger } from "@skout/observability";

const log = createLogger("nl-search.service");

type Seniority = NonNullable<SearchFiltersInput["seniority"]>;

const SENIORITY_VALUES = new Set<string>(SENIORITY_OPTIONS.map((o) => o.value));
const DEPARTMENT_VALUES = new Set<string>(DEPARTMENTS);
const JOB_FUNCTION_VALUES = new Set<string>(JOB_FUNCTIONS);
const CONTACT_SIGNAL_VALUES = new Set<string>(CONTACT_SIGNALS.map((s) => s.value));
const COMPANY_SIGNAL_VALUES = new Set<string>(COMPANY_SIGNALS.map((s) => s.value));
const COMPANY_STAGE_VALUES = new Set<string>(COMPANY_STAGES.map((s) => s.value));
const FUNDING_ROUND_VALUES = new Set<string>(FUNDING_ROUNDS.map((s) => s.value));

/** Fields free text may fill: everything a person reliably says in a search sentence. */
export type NlTranslatableFilters = Pick<
  SearchFiltersInput,
  | "fullName"
  | "jobTitle"
  | "seniority"
  | "department"
  | "jobFunction"
  | "companyName"
  | "companyDomain"
  | "previousCompany"
  | "keyword"
  | "country"
  | "state"
  | "city"
  | "industry"
  | "minEmployees"
  | "maxEmployees"
  | "currentlyHiring"
  | "contactSignals"
  | "companySignals"
  | "companyStage"
  | "lastFundingRound"
  | "tech"
>;

export interface NlTranslationResult {
  filters: NlTranslatableFilters;
  /** Which path produced these filters — surfaced to the caller/UI so an LLM guess and a
   * keyword-matched guess aren't presented with the same confidence. */
  method: "llm" | "heuristic";
  /** §6.1 — LLM-inferred filters are suggestions, not verified facts. */
  unverified: boolean;
  /**
   * True when the filters fully express the sentence (leftover meaningful words go into
   * `keyword`), so the raw text must not also be searched word-for-word: "VP's at Slice" as
   * free text would match anyone whose profile merely contains "at" or "VP".
   */
  queryConsumed: boolean;
}

// ---------------------------------------------------------------------------
// Normalisation shared by both paths
// ---------------------------------------------------------------------------

/** A job title that is only a level ("VP", "Directors") is a seniority, not a title. */
const PURE_SENIORITY: [RegExp, Seniority][] = [
  [/^(?:s|e|a)?vps?$|^vice[- ]presidents?$/i, "vp"],
  [/^directors?$/i, "director"],
  [/^heads?$/i, "head"],
  [/^managers?$/i, "manager"],
  [/^co-?founders?$/i, "co_founder"],
  [/^founders?$/i, "founder"],
  [/^ceos?$|^chief executives?(?: officers?)?$/i, "ceo"],
  [/^c-?level$|^cxos?$|^c-?suite$|^execs?$|^executives?$|^leadership$/i, "c_level"],
  [/^individual contributors?$|^ics?$/i, "individual_contributor"],
];

/** "VP's" → "VP", "CTOs" → "CTO", "Heads of Sales" → "Head of Sales". */
export function cleanTitle(raw: string): string {
  return raw
    .replace(/[’']s\b/g, "")
    .replace(/\b([A-Z]{2,5})s\b/g, "$1")
    .replace(/\bHeads of\b/gi, "Head of")
    .replace(/\bDirectors of\b/gi, "Director of")
    .replace(/\bManagers of\b/gi, "Manager of")
    .replace(/\s+/g, " ")
    .trim();
}

const GENERIC_COMPANY = /\b(?:compan(?:y|ies)|startups?|firms?|businesses|orgs?|organi[sz]ations?|agencies|enterprises|brands|teams)\s*$/i;
const DOMAIN_RE = /^(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})(?:\/.*)?$/i;

function cleanCompany(raw: string): { companyName?: string; companyDomain?: string } {
  const v = raw.replace(/^["'“”‘’]+|["'“”‘’.,;:!?]+$/g, "").replace(/\s+/g, " ").trim();
  if (!v || GENERIC_COMPANY.test(v)) return {};
  const domain = v.match(DOMAIN_RE);
  if (domain && !/\s/.test(v)) return { companyDomain: domain[1]!.toLowerCase() };
  return { companyName: v.replace(/[’']s$/, "") };
}

/** Final pass over either path's output, so both obey the same rules. */
export function normalizeFilters(f: NlTranslatableFilters): NlTranslatableFilters {
  const out: NlTranslatableFilters = { ...f };

  if (out.jobTitle) {
    const title = cleanTitle(out.jobTitle);
    const level = PURE_SENIORITY.find(([re]) => re.test(title))?.[1];
    if (level) {
      out.seniority ??= level;
      delete out.jobTitle;
    } else if (title) {
      out.jobTitle = title;
    } else {
      delete out.jobTitle;
    }
  }

  if (out.companyName) {
    const c = cleanCompany(out.companyName);
    delete out.companyName;
    if (c.companyName) out.companyName = c.companyName;
    if (c.companyDomain && !out.companyDomain) out.companyDomain = c.companyDomain;
  }
  if (out.companyDomain) {
    const d = out.companyDomain.trim().match(DOMAIN_RE);
    if (d) out.companyDomain = d[1]!.toLowerCase();
    else delete out.companyDomain;
  }
  if (out.previousCompany) {
    const c = cleanCompany(out.previousCompany);
    if (c.companyName ?? c.companyDomain) out.previousCompany = c.companyName ?? c.companyDomain;
    else delete out.previousCompany;
  }
  // A company the person is at now is never also their previous company.
  if (out.previousCompany && out.companyName && out.previousCompany.toLowerCase() === out.companyName.toLowerCase()) {
    delete out.previousCompany;
  }
  if (out.minEmployees != null && out.maxEmployees != null && out.minEmployees > out.maxEmployees) {
    [out.minEmployees, out.maxEmployees] = [out.maxEmployees, out.minEmployees];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Heuristic path (no API key, or the LLM call failed)
// ---------------------------------------------------------------------------

const COUNTRY_ALIASES: Record<string, string> = {
  us: "United States", usa: "United States", "united states": "United States", america: "United States",
  uk: "United Kingdom", "united kingdom": "United Kingdom", britain: "United Kingdom",
  germany: "Germany", france: "France", canada: "Canada", australia: "Australia",
  india: "India", spain: "Spain", italy: "Italy", netherlands: "Netherlands",
  brazil: "Brazil", mexico: "Mexico", japan: "Japan", singapore: "Singapore",
  uae: "United Arab Emirates", "united arab emirates": "United Arab Emirates",
};

/** Common industry names worth matching by keyword — not exhaustive, just the frequently-searched ones. */
const INDUSTRY_KEYWORDS = [
  "SaaS", "Fintech", "Healthcare", "E-commerce", "Biotech", "Manufacturing",
  "Insurance", "Real Estate", "Logistics", "Retail", "Education", "Cybersecurity",
  "Marketing", "Legal", "Hospitality", "Telecom", "Media", "Gaming",
];

/** C-suite titles kept as the job title itself ("CTO at Stripe" means the CTO, not any exec). */
const CSUITE_TITLE = /\b(CEO|CTO|CFO|COO|CMO|CIO|CRO|CPO|CISO|CHRO|CCO)s?\b/i;

/** Words that end a company name in a sentence: "at Slice in India", "at Slice, hiring". */
const COMPANY_STOP = String.raw`(?=\s+(?:in|with|who|that|which|and|or|based|located|hiring|from|for|working|having|using)\b|[,;!?()]|\.(?:\s|$)|$)`;

function heuristicCompanies(query: string): Pick<NlTranslatableFilters, "companyName" | "companyDomain" | "previousCompany"> {
  const out: Pick<NlTranslatableFilters, "companyName" | "companyDomain" | "previousCompany"> = {};

  const prev = query.match(
    new RegExp(
      String.raw`(?:\bex-|\bformer(?:ly)?\s+(?:at\s+)?|\bused to work (?:at|for)\s+|\bpreviously (?:at|with)\s+|\balumni of\s+|\bwho left\s+)([^\s,;].*?)${COMPANY_STOP}`,
      "i"
    )
  );
  if (prev?.[1]) {
    // "ex-Google product managers": the company is the first word after "ex-".
    const name = prev[0].toLowerCase().startsWith("ex-") ? prev[1].split(/\s+/)[0]! : prev[1];
    const c = cleanCompany(name);
    if (c.companyName ?? c.companyDomain) out.previousCompany = c.companyName ?? c.companyDomain;
  }

  // "at Slice", "@Slice", "working at Slice", "people at slice.com". The previous-company phrase
  // is removed first so "used to work at Google" is not also read as the current company.
  const rest = prev ? query.replace(prev[0], " ") : query;
  const cur = rest.match(
    new RegExp(String.raw`(?:\bat|@|\bworks? (?:at|for)|\bemployees of|\bteam at|\bpeople at)\s*([^\s,;].*?)${COMPANY_STOP}`, "i")
  );
  if (cur?.[1]) {
    const candidate = cur[1].trim();
    const lower = candidate.toLowerCase();
    const isIndustry = INDUSTRY_KEYWORDS.some((i) => lower === i.toLowerCase() || lower.startsWith(`${i.toLowerCase()} `));
    const isPlace = Object.keys(COUNTRY_ALIASES).includes(lower);
    if (!isIndustry && !isPlace) Object.assign(out, cleanCompany(candidate));
  }

  if (!out.companyName && !out.companyDomain) {
    const domain = rest.match(/\b([a-z0-9-]+\.(?:com|io|ai|co|net|org|app|dev|in|de|uk|so|xyz|tech))\b/i);
    if (domain?.[1]) out.companyDomain = domain[1].toLowerCase();
  }
  return out;
}

function heuristicTranslate(query: string): NlTranslatableFilters {
  const q = query.toLowerCase();
  const filters: NlTranslatableFilters = {};

  const csuite = query.match(CSUITE_TITLE);
  if (csuite?.[1]) {
    filters.jobTitle = csuite[1].toUpperCase();
    filters.seniority = filters.jobTitle === "CEO" ? "ceo" : "c_level";
  }

  if (!filters.seniority) {
    for (const { value } of SENIORITY_OPTIONS) {
      const spaced = value.replace(/_/g, " ");
      if (new RegExp(`\\b${spaced}(?:s|'s|’s)?\\b`).test(q) || new RegExp(`\\b${value}\\b`).test(q)) {
        filters.seniority = value;
        break;
      }
    }
  }
  if (!filters.seniority && /\bvice presidents?\b/.test(q)) filters.seniority = "vp";
  if (!filters.seniority && /\bc-level\b|\bc level\b|\bexec(utive)?s?\b|\bc-suite\b/.test(q)) filters.seniority = "c_level";
  if (!filters.seniority && /\bheads? of\b/.test(q)) filters.seniority = "head";
  if (!filters.seniority && /\bic\b|\bindividual contributor\b/.test(q)) filters.seniority = "individual_contributor";

  for (const dept of DEPARTMENT_VALUES) {
    if (new RegExp(`\\b${dept.toLowerCase()}\\b`).test(q)) {
      filters.department = dept;
      break;
    }
  }

  const employeeMatch = q.match(/(\d[\d,]*)\+?\s*(?:(?:to|-|–)\s*(\d[\d,]*))?\s*(?:employees|people|staff|headcount)/);
  if (employeeMatch) {
    const min = Number(employeeMatch[1]!.replace(/,/g, ""));
    if (Number.isFinite(min)) filters.minEmployees = min;
    if (employeeMatch[2]) {
      const max = Number(employeeMatch[2].replace(/,/g, ""));
      if (Number.isFinite(max)) filters.maxEmployees = max;
    }
  }

  if (/\bhiring\b|\bgrowing (their|the)?\s*team\b|\bexpanding (their|the)?\s*team\b/.test(q)) {
    filters.currentlyHiring = true;
  }

  for (const [alias, country] of Object.entries(COUNTRY_ALIASES)) {
    if (new RegExp(`\\b${alias}\\b`).test(q)) {
      filters.country = country;
      break;
    }
  }

  for (const industry of INDUSTRY_KEYWORDS) {
    if (q.includes(industry.toLowerCase())) {
      filters.industry = industry;
      break;
    }
  }

  const contactSignals: string[] = [];
  for (const { value, label } of CONTACT_SIGNALS) {
    if (q.includes(label.toLowerCase()) || q.includes(value.replace(/_/g, " "))) contactSignals.push(value);
  }
  if (contactSignals.length > 0) filters.contactSignals = contactSignals;

  const companySignals: string[] = [];
  if (/\brecent(ly)? (raised|funded|funding)\b|\bjust raised\b/.test(q)) companySignals.push("recent_funding");
  if (/\bnew ceo\b|\bleadership change\b|\bnew leadership\b/.test(q)) companySignals.push("leadership_change");
  if (/\bnew product\b|\bproduct launch\b/.test(q)) companySignals.push("new_product_launch");
  if (/\bexpanding into\b|\bnew market\b/.test(q)) companySignals.push("expansion_new_markets");
  if (companySignals.length > 0) filters.companySignals = companySignals.filter((s) => COMPANY_SIGNAL_VALUES.has(s));

  for (const { value } of COMPANY_STAGES) {
    const spaced = value.replace(/_/g, " ");
    if (q.includes(spaced)) {
      filters.companyStage = value;
      break;
    }
  }

  Object.assign(filters, heuristicCompanies(query));
  return filters;
}

// ---------------------------------------------------------------------------
// LLM path
// ---------------------------------------------------------------------------

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function sanitizeLlmFilters(raw: Record<string, unknown>): NlTranslatableFilters {
  const filters: NlTranslatableFilters = {};
  for (const key of [
    "fullName",
    "jobTitle",
    "companyName",
    "companyDomain",
    "previousCompany",
    "keyword",
    "country",
    "state",
    "city",
    "industry",
    "tech",
  ] as const) {
    const v = str(raw[key]);
    if (v) filters[key] = v;
  }
  if (typeof raw.seniority === "string" && SENIORITY_VALUES.has(raw.seniority)) {
    filters.seniority = raw.seniority as Seniority;
  }
  if (typeof raw.department === "string" && DEPARTMENT_VALUES.has(raw.department)) filters.department = raw.department;
  if (typeof raw.jobFunction === "string" && JOB_FUNCTION_VALUES.has(raw.jobFunction)) filters.jobFunction = raw.jobFunction;
  if (typeof raw.minEmployees === "number" && raw.minEmployees >= 0) filters.minEmployees = Math.round(raw.minEmployees);
  if (typeof raw.maxEmployees === "number" && raw.maxEmployees >= 0) filters.maxEmployees = Math.round(raw.maxEmployees);
  if (typeof raw.currentlyHiring === "boolean") filters.currentlyHiring = raw.currentlyHiring;
  if (Array.isArray(raw.contactSignals)) {
    const signals = raw.contactSignals.filter((s): s is string => typeof s === "string" && CONTACT_SIGNAL_VALUES.has(s));
    if (signals.length > 0) filters.contactSignals = signals;
  }
  if (Array.isArray(raw.companySignals)) {
    const signals = raw.companySignals.filter((s): s is string => typeof s === "string" && COMPANY_SIGNAL_VALUES.has(s));
    if (signals.length > 0) filters.companySignals = signals;
  }
  if (typeof raw.companyStage === "string" && COMPANY_STAGE_VALUES.has(raw.companyStage)) filters.companyStage = raw.companyStage;
  if (typeof raw.lastFundingRound === "string" && FUNDING_ROUND_VALUES.has(raw.lastFundingRound)) {
    filters.lastFundingRound = raw.lastFundingRound;
  }
  return filters;
}

export function buildSystemPrompt(): string {
  return [
    "You turn a sales prospecting search sentence into structured filters for a people database.",
    "Return ONLY a JSON object. Omit every key you cannot infer with confidence. Never invent values.",
    "",
    "Keys:",
    "- fullName: a specific person's name, only when the user names a person.",
    '- jobTitle: the role as people write it on LinkedIn ("CTO", "VP Sales", "Head of Marketing"). Singular, no possessive.',
    `- seniority: one of ${[...SENIORITY_VALUES].join(", ")}.`,
    `- department: one of ${[...DEPARTMENT_VALUES].join(", ")}.`,
    `- jobFunction: one of ${[...JOB_FUNCTION_VALUES].join(", ")}.`,
    '- companyName: the company the person works at NOW, exactly as named ("Slice", "Stripe", "Zepto").',
    '- companyDomain: a website the user typed ("stripe.com").',
    '- previousCompany: a company they USED to work at ("ex-Google", "formerly at Meta").',
    '- industry: the industry of their company ("Fintech", "SaaS", "Healthcare").',
    '- country, state, city: where the person is. Use full country names ("India", "United States").',
    "- minEmployees, maxEmployees: company headcount numbers.",
    "- currentlyHiring: true when they ask for companies that are hiring.",
    `- contactSignals: array from ${[...CONTACT_SIGNAL_VALUES].join(", ")}.`,
    `- companySignals: array from ${[...COMPANY_SIGNAL_VALUES].join(", ")}.`,
    `- companyStage: one of ${[...COMPANY_STAGE_VALUES].join(", ")}.`,
    `- lastFundingRound: one of ${[...FUNDING_ROUND_VALUES].join(", ")}.`,
    '- tech: a technology their company uses ("Salesforce", "HubSpot").',
    '- keyword: any remaining meaningful topic words not captured above ("payments", "AI agents"). Never filler words.',
    "",
    "Rules:",
    '1. "at X", "@X", "from X" (when not "ex-"/"formerly"), "working at X", "X\'s <role>" mean companyName X. A capitalised or unknown word after "at" is a company, even if you have never heard of it.',
    '2. "at fintech companies", "at SaaS startups" describe an industry, not a company.',
    '3. A bare level ("VP", "VPs", "directors", "heads", "founders", "execs", "C-level") is seniority, not jobTitle.',
    '   A level with a function is both: "VP of Sales" → jobTitle "VP Sales", seniority "vp", department "Sales".',
    '4. C-suite acronyms (CTO, CFO, CMO, COO, CRO, CPO, CISO) are jobTitle with seniority "c_level"; CEO is jobTitle "CEO" with seniority "ceo".',
    '5. Ignore typos, plurals and possessives: "VP\'s" = "VP", "CTOs" = "CTO".',
    "6. Do not put a company, place, title or industry into keyword when it already has its own key.",
  ].join("\n");
}

/** Worked examples, given to the model as prior turns. */
export const FEW_SHOT: [string, NlTranslatableFilters][] = [
  ["VP's at Slice", { seniority: "vp", companyName: "Slice" }],
  ["CTO at Stripe", { jobTitle: "CTO", seniority: "c_level", companyName: "Stripe" }],
  [
    "Head of Sales at SaaS companies in Germany with 50-200 employees",
    { jobTitle: "Head of Sales", seniority: "head", department: "Sales", industry: "SaaS", country: "Germany", minEmployees: 50, maxEmployees: 200 },
  ],
  [
    "engineering directors at fintech startups in Bangalore that are hiring",
    { seniority: "director", department: "Engineering", industry: "Fintech", city: "Bangalore", country: "India", currentlyHiring: true },
  ],
  [
    "ex-Google product managers in London",
    { jobTitle: "Product Manager", seniority: "manager", department: "Product", previousCompany: "Google", city: "London", country: "United Kingdom" },
  ],
  ["Sarah Chen from notion.so", { fullName: "Sarah Chen", companyDomain: "notion.so" }],
  ["founders of series A AI startups working on payments", { seniority: "founder", companyStage: "series_a", industry: "AI", keyword: "payments" }],
];

async function llmTranslate(query: string, apiKey: string, timeoutMs: number): Promise<NlTranslatableFilters> {
  const { default: OpenAI } = await import("openai");
  const client = new OpenAI({
    apiKey,
    baseURL: "https://openrouter.ai/api/v1",
    timeout: timeoutMs,
    defaultHeaders: { "HTTP-Referer": "https://skoutai.io", "X-Title": "Skout AI" },
  });
  const model = process.env.NL_SEARCH_MODEL ?? process.env.AI_MODEL ?? "openai/gpt-4o-mini";

  const res = await client.chat.completions.create({
    model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: buildSystemPrompt() },
      ...FEW_SHOT.flatMap(([q, f]) => [
        { role: "user" as const, content: q },
        { role: "assistant" as const, content: JSON.stringify(f) },
      ]),
      { role: "user", content: query },
    ],
  });

  const raw = JSON.parse(res.choices[0]?.message?.content ?? "{}") as Record<string, unknown>;
  return sanitizeLlmFilters(raw);
}

/**
 * 8.2 Ask — "natural-language search and structured filters as one query model". Translates
 * free text into the SAME SearchFilters shape the structured-filter UI produces, so a caller
 * merges the result straight into an existing filter object rather than running a second,
 * separate search path. LLM path when OPENROUTER_API_KEY is configured; deterministic keyword
 * heuristic otherwise or on any LLM failure.
 */
export async function translateNaturalLanguageQuery(
  query: string,
  opts: { openrouterApiKey?: string; timeoutMs?: number } = {}
): Promise<NlTranslationResult> {
  const trimmed = query.trim();
  if (!trimmed) return { filters: {}, method: "heuristic", unverified: false, queryConsumed: false };

  if (opts.openrouterApiKey) {
    try {
      const filters = normalizeFilters(await llmTranslate(trimmed, opts.openrouterApiKey, opts.timeoutMs ?? 8000));
      // The model puts leftovers in `keyword`, so a non-empty result stands for the whole sentence.
      return { filters, method: "llm", unverified: true, queryConsumed: Object.keys(filters).length > 0 };
    } catch (err) {
      log.error("NL query LLM translation failed, falling back to heuristic", err);
    }
  }

  // The heuristic can miss words, so the raw text stays in the search alongside what it found.
  return { filters: normalizeFilters(heuristicTranslate(trimmed)), method: "heuristic", unverified: false, queryConsumed: false };
}

/** Merges translated filters into a caller's existing structured filters — explicit,
 * already-set values always win over an inferred guess from free text. */
export function mergeTranslatedFilters(
  existing: SearchFiltersInput,
  translated: NlTranslatableFilters
): SearchFiltersInput {
  const merged: SearchFiltersInput = { ...existing };
  for (const [key, value] of Object.entries(translated) as [keyof NlTranslatableFilters, unknown][]) {
    if (merged[key] === undefined && value !== undefined) {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}
