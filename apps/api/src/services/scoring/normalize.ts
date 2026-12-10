import { COUNTRY_NAMES } from "../smart-list-countries.js";
import { countryFromPlace } from "../enrichment/company-country.js";

const MISSING_TOKENS = new Set(["", "unknown", "n/a", "na", "none", "null", "-"]);

export function isMissing(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v !== "string") return false;
  return MISSING_TOKENS.has(v.trim().toLowerCase());
}

// ---- Country ----

const ISO_LOOKUP = (() => {
  const map = new Map<string, string>();
  for (const entry of COUNTRY_NAMES) {
    const iso2 = entry[0]!.toUpperCase();
    for (const key of entry) map.set(key.toLowerCase(), iso2);
  }
  const extra: Record<string, string> = { uk: "GB", england: "GB", usa: "US", america: "US", uae: "AE" };
  for (const [k, v] of Object.entries(extra)) map.set(k, v);
  return map;
})();

export function toIso2(v: string | undefined): string | undefined {
  if (isMissing(v)) return undefined;
  return ISO_LOOKUP.get(v!.trim().toLowerCase());
}

export function countryOfPerson(
  s: { country?: string; location?: string; state?: string; city?: string },
  companyHq?: string,
): string | undefined {
  const direct = toIso2(s.country);
  if (direct) return direct;
  for (const place of [s.location, s.state, s.city]) {
    if (isMissing(place)) continue;
    const iso = toIso2(countryFromPlace(place));
    if (iso) return iso;
  }
  if (isMissing(companyHq)) return undefined;
  return toIso2(companyHq) ?? toIso2(countryFromPlace(companyHq));
}

const REGIONS: Record<string, string[]> = {
  NA: ["US", "CA"],
  UKI: ["GB", "IE"],
  EU: ["DE", "FR", "ES", "IT", "NL", "BE", "LU", "AT", "PT", "SE", "DK", "FI", "PL", "CZ", "SK", "HU", "RO", "BG", "HR", "SI", "EE", "LV", "LT", "GR", "CY", "MT", "CH", "NO", "IS"],
  APAC: ["IN", "CN", "JP", "KR", "AU", "NZ", "SG", "MY", "ID", "TH", "VN", "PH", "HK", "TW", "BD", "PK", "LK", "NP"],
  MEA: ["AE", "SA", "QA", "KW", "BH", "OM", "IL", "TR", "EG", "ZA", "NG", "KE", "MA", "JO", "GH"],
  LATAM: ["BR", "MX", "AR", "CL", "CO", "PE", "UY", "EC", "CR", "PA", "DO", "VE", "BO", "PY", "GT"],
};
const REGION_BY_ISO = new Map<string, string>();
for (const [region, codes] of Object.entries(REGIONS)) for (const c of codes) REGION_BY_ISO.set(c, region);

export function regionOf(iso2: string): string | undefined {
  return REGION_BY_ISO.get(iso2.toUpperCase());
}

// ---- Seniority ----

export type SeniorityId = "individual_contributor" | "manager" | "head" | "director" | "vp" | "c_level";

const SENIORITY_ALIASES: Record<string, SeniorityId> = {
  individual_contributor: "individual_contributor",
  ic: "individual_contributor",
  senior: "individual_contributor",
  entry: "individual_contributor",
  junior: "individual_contributor",
  intern: "individual_contributor",
  manager: "manager",
  head: "head",
  director: "director",
  vp: "vp",
  vice_president: "vp",
  c_level: "c_level",
  c_suite: "c_level",
  cxo: "c_level",
  executive: "c_level",
  owner: "c_level",
  founder: "c_level",
  co_founder: "c_level",
  ceo: "c_level",
};

export function toSeniorityId(v: string | undefined): SeniorityId | undefined {
  if (isMissing(v)) return undefined;
  const key = v!.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return SENIORITY_ALIASES[key];
}

export function seniorityFromTitle(title: string | undefined): SeniorityId | undefined {
  if (isMissing(title)) return undefined;
  const t = title!.toLowerCase();
  if (/\b(vp|svp|evp|vice president)\b/.test(t)) return "vp";
  if (/\b(chief|ceo|cto|cfo|coo|cmo|founder|owner|president)\b/.test(t)) return "c_level";
  if (/\bdirector\b/.test(t)) return "director";
  if (/\bhead\b/.test(t)) return "head";
  if (/\b(manager|lead|supervisor)\b/.test(t)) return "manager";
  return undefined;
}

// ---- Industry ----

export function normalizeIndustry(v: string): string {
  return v
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const INDUSTRY_GROUPS: string[][] = [
  ["hr", "human resources", "staffing and recruiting", "human resources services"],
  ["it", "information technology", "it services and it consulting", "information technology and services"],
  ["software", "saas", "software development", "computer software"],
  ["financial services", "fintech", "banking"],
  ["healthcare", "hospital and health care", "health care"],
  ["professional services", "management consulting", "consulting"],
];
const GROUP_BY_INDUSTRY = new Map<string, number>();
INDUSTRY_GROUPS.forEach((group, i) => group.forEach((name) => GROUP_BY_INDUSTRY.set(normalizeIndustry(name), i)));

export function industrySimilarity(a: string, b: string): 100 | 70 | 0 {
  const na = normalizeIndustry(a);
  const nb = normalizeIndustry(b);
  if (na === nb) return 100;
  const ga = GROUP_BY_INDUSTRY.get(na);
  if (ga !== undefined && ga === GROUP_BY_INDUSTRY.get(nb)) return 70;
  return 0;
}

// ---- Title tokens ----

const STOPWORDS = new Set(["of", "and", "the", "for", "at", "in", "a"]);
const TOKEN_EXPANSIONS: Record<string, string> = {
  vp: "vice president",
  svp: "senior vice president",
  cto: "chief technology officer",
  ceo: "chief executive officer",
  cfo: "chief financial officer",
  cmo: "chief marketing officer",
  coo: "chief operating officer",
  hr: "human resources",
  mgr: "manager",
  sr: "senior",
};

export function titleTokens(t: string): string[] {
  const out: string[] = [];
  for (const raw of t.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)) {
    if (!raw || STOPWORDS.has(raw)) continue;
    const expanded = TOKEN_EXPANSIONS[raw];
    if (expanded) out.push(...expanded.split(" "));
    else out.push(raw);
  }
  return out;
}
