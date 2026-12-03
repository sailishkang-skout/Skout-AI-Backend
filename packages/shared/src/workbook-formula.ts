/**
 * Workbooks V2 formulas (WB2-061; Workbooks PRD FX-1 to FX-4, SEC-10), run by the server over every row and by the
 * browser over the rows on screen.
 *
 * THIS FILE IS COPIED UNCHANGED INTO THE FRONTEND (`src/lib/workbook-formula.ts`). It imports nothing, and both
 * copies are tested against the same cases (`workbook-formula.vectors.json`), which carry this file's hash: change
 * the file and both copies and the vectors change with it.
 *
 * A formula is data, never code: a named function and its settings. Nothing here evaluates text as JavaScript,
 * reaches the network, the filesystem or the environment, or reads anything but the cells it is given. Regular
 * expressions are not handed to the JavaScript engine, which can take exponential time; they run on the small matcher
 * below, whose work grows with pattern length times input length and stops at a fixed budget. The limits count work,
 * not time, so both sides stop at the same place and give the same answer.
 */

export const FORMULA_LIMITS = {
  /** Characters in one value a formula reads or writes. */
  value: 10_000,
  pattern: 200,
  /** `{n,m}` counts. */
  repeat: 100,
  /** Instructions one pattern may compile to. */
  program: 2_000,
  /** Matcher steps for one cell. */
  steps: 1_000_000,
} as const;

export type FormulaError =
  | "invalid_formula"
  | "invalid_reference"
  | "dependency_cycle"
  | "upstream_error"
  | "value_too_large"
  | "not_a_number"
  | "not_a_date"
  | "pattern_unsupported"
  | "pattern_too_complex";

export const FORMULA_ERRORS: Record<FormulaError, string> = {
  invalid_formula: "This formula's settings aren't valid",
  invalid_reference: "The formula refers to a column that isn't there",
  dependency_cycle: "The formula depends on its own result",
  upstream_error: "A formula it reads has an error",
  value_too_large: "The text is too long for a formula",
  not_a_number: "This isn't a number",
  not_a_date: "This isn't a date",
  pattern_unsupported: "The pattern uses something formulas don't support",
  pattern_too_complex: "The pattern takes too long on this text",
};

export type FormulaValue = string | number | boolean | null;
export type FormulaResult = { ok: true; value: FormulaValue } | { ok: false; error: FormulaError };

/** One cell as a formula or a condition reads it. */
export interface FormulaCell {
  value: unknown;
}

class Stop {
  constructor(readonly error: FormulaError) {}
}

// ── Values and conditions ─────────────────────────────────────────────────────

/** The value a reference points at, or null when it holds nothing. */
export function referencedValue(cell: FormulaCell | undefined, field?: string): unknown {
  let value = cell?.value;
  if (field) {
    value = value && typeof value === "object" && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, field) ? (value as Record<string, unknown>)[field] : undefined;
  }
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value.trim() === "" ? null : value;
}

export interface ConditionRule {
  columnId: string;
  field?: string;
  op: string;
  value?: unknown;
}
export type ConditionNode = ConditionRule | { match: "all" | "any"; rules: ConditionNode[] };

function equals(actual: unknown, wanted: unknown): boolean {
  if (typeof wanted === "number") return typeof actual === "number" && actual === wanted;
  if (typeof wanted === "boolean") return actual === wanted;
  return (typeof actual === "string" || typeof actual === "number" || typeof actual === "boolean") && String(actual).toLowerCase() === String(wanted).toLowerCase();
}

/**
 * Seniority from lowest to highest, with the words a seniority column may hold for each, so that "Seniority is VP or
 * above" (PRD D8) can be asked. Compared without case, spaces, hyphens or underscores.
 */
export const SENIORITY_LEVELS = [
  { level: "entry", label: "Entry", words: ["entry", "intern", "junior", "associate", "individual contributor"] },
  { level: "senior", label: "Senior", words: ["senior", "lead", "principal", "staff"] },
  { level: "manager", label: "Manager", words: ["manager"] },
  { level: "director", label: "Director", words: ["director", "head"] },
  { level: "vp", label: "VP", words: ["vp", "vice president", "svp", "evp"] },
  { level: "c_level", label: "C-level or owner", words: ["c level", "c suite", "cxo", "chief", "owner", "founder", "partner", "president"] },
] as const;

/** Where a seniority stands among SENIORITY_LEVELS, or null for one it doesn't know. */
export function seniorityRank(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const text = value.toLowerCase().replace(/[-_\s]+/g, " ").trim();
  const at = SENIORITY_LEVELS.findIndex((l) => l.level === text.replace(/ /g, "_") || (l.words as readonly string[]).includes(text));
  return at < 0 ? null : at;
}

/**
 * Empty means no cell, null or blank text. As in the grid's filters, "is not", "does not contain" and "is not in" hold
 * for an empty cell; every other comparison does not. Text compares without regard to case; a number compares with
 * numbers, true or false with true or false, and dates as ISO text.
 */
export function ruleHolds(rule: ConditionRule, cell: FormulaCell | undefined): boolean {
  const actual = referencedValue(cell, rule.field);
  if (rule.op === "is_empty") return actual === null;
  if (rule.op === "has_value") return actual !== null;
  const negative = rule.op === "not_equals" || rule.op === "not_contains" || rule.op === "not_in";
  if (actual === null) return negative;
  switch (rule.op) {
    case "equals":
      return equals(actual, rule.value);
    case "not_equals":
      return !equals(actual, rule.value);
    case "contains":
    case "not_contains": {
      const contains = typeof actual === "string" && actual.toLowerCase().includes(String(rule.value).toLowerCase());
      return rule.op === "contains" ? contains : !contains;
    }
    case "seniority_at_least": {
      // A seniority it doesn't know is not "at least" anything.
      const mine = seniorityRank(actual);
      const wanted = seniorityRank(rule.value);
      return mine !== null && wanted !== null && mine >= wanted;
    }
    case "in":
    case "not_in": {
      const listed = Array.isArray(rule.value) && rule.value.some((wanted) => equals(actual, wanted));
      return rule.op === "in" ? listed : !listed;
    }
    default: {
      // gt, gte, lt, lte. A value of the wrong kind (text in a number column) meets none of them.
      const wanted = rule.value;
      let order: number;
      if (typeof wanted === "number") {
        if (typeof actual !== "number") return false;
        order = Math.sign(actual - wanted);
      } else {
        if (typeof actual !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(actual)) return false;
        order = actual > String(wanted) ? 1 : actual < String(wanted) ? -1 : 0;
      }
      return rule.op === "gt" ? order > 0 : rule.op === "gte" ? order >= 0 : rule.op === "lt" ? order < 0 : rule.op === "lte" ? order <= 0 : false;
    }
  }
}

/** True when there is no condition. */
export function conditionHolds(condition: unknown, cells: ReadonlyMap<string, FormulaCell>): boolean {
  if (!condition) return true;
  const holds = (node: ConditionNode): boolean =>
    "rules" in node ? (node.match === "any" ? node.rules.some(holds) : node.rules.every(holds)) : ruleHolds(node, cells.get(node.columnId));
  return holds(condition as ConditionNode);
}

// ── Regular expressions ───────────────────────────────────────────────────────

type CharTest = (code: number) => boolean;
type Instruction =
  | { op: "char"; test: CharTest }
  | { op: "split"; first: number; second: number }
  | { op: "jump"; to: number }
  | { op: "save"; slot: number }
  | { op: "assert"; kind: "start" | "end" | "word" | "not_word" }
  | { op: "match" };

type Node =
  /** `negated` is applied after the case is ignored, so that [^a] with `i` excludes both cases. */
  | { type: "char"; test: CharTest; negated?: boolean }
  | { type: "assert"; kind: "start" | "end" | "word" | "not_word" }
  | { type: "sequence"; items: Node[] }
  | { type: "either"; options: Node[] }
  | { type: "group"; index: number | null; item: Node }
  | { type: "repeat"; item: Node; min: number; max: number | null; lazy: boolean };

const isDigit: CharTest = (c) => c >= 48 && c <= 57;
const isWord: CharTest = (c) => isDigit(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const SPACES = [9, 10, 11, 12, 13, 32, 160, 5760, 8232, 8233, 8239, 8287, 12288, 65279];
const isSpace: CharTest = (c) => SPACES.includes(c) || (c >= 8192 && c <= 8202);
const isLineBreak = (c: number) => c === 10 || c === 13 || c === 8232 || c === 8233;
const not = (test: CharTest): CharTest => (c) => !test(c);

/** The other cases of a character, as the JavaScript `i` flag treats them. */
function casings(code: number): number[] {
  const text = String.fromCharCode(code);
  return [code, ...[text.toUpperCase(), text.toLowerCase()].filter((t) => t.length === 1 && !(code >= 128 && t.charCodeAt(0) < 128)).map((t) => t.charCodeAt(0))];
}

function parsePattern(pattern: string): { node: Node; groups: number } {
  let at = 0;
  let groups = 0;
  let depth = 0;
  const unsupported = (): never => {
    throw new Stop("pattern_unsupported");
  };
  const peek = () => pattern[at];
  const take = (): string => (at < pattern.length ? pattern[at++]! : unsupported());
  const literal = (code: number): CharTest => (c) => c === code;
  const hex = (length: number): number => {
    const digits = pattern.slice(at, at + length);
    if (digits.length !== length || !/^[0-9a-fA-F]+$/.test(digits)) return unsupported();
    at += length;
    return parseInt(digits, 16);
  };

  /** After a backslash: a class such as \d, or one character. */
  function escape(inClass: boolean): { test: CharTest } | { code: number } {
    const c = take();
    const classes: Record<string, CharTest> = { d: isDigit, D: not(isDigit), w: isWord, W: not(isWord), s: isSpace, S: not(isSpace) };
    if (classes[c]) return { test: classes[c]! };
    const controls: Record<string, number> = { n: 10, r: 13, t: 9, f: 12, v: 11 };
    if (Object.prototype.hasOwnProperty.call(controls, c)) return { code: controls[c]! };
    if (c === "x") return { code: hex(2) };
    if (c === "u") return { code: hex(4) };
    if (c === "0" && !isDigit(pattern.charCodeAt(at))) return { code: 0 };
    if (inClass && c === "b") return { code: 8 };
    // Backreferences, named references, \p and any other letter are not offered.
    if (/[a-zA-Z0-9]/.test(c)) return unsupported();
    return { code: c.charCodeAt(0) };
  }

  function characterClass(): Node {
    const negated = peek() === "^";
    if (negated) at++;
    const ranges: Array<[number, number]> = [];
    const tests: CharTest[] = [];
    const member = (): { test: CharTest } | { code: number } => {
      const c = take();
      return c === "\\" ? escape(true) : { code: c.charCodeAt(0) };
    };
    while (peek() !== "]") {
      if (at >= pattern.length) unsupported();
      const from = member();
      if (peek() === "-" && pattern[at + 1] !== "]" && at + 1 < pattern.length) {
        at++;
        const to = member();
        if (!("code" in from) || !("code" in to) || to.code < from.code) return unsupported();
        ranges.push([from.code, to.code]);
      } else if ("code" in from) ranges.push([from.code, from.code]);
      else tests.push(from.test);
    }
    at++;
    const has: CharTest = (c) => ranges.some(([a, b]) => c >= a && c <= b) || tests.some((t) => t(c));
    return { type: "char", test: has, negated };
  }

  function atom(): Node {
    const c = take();
    if (c === ".") return { type: "char", test: not(isLineBreak) };
    if (c === "^") return { type: "assert", kind: "start" };
    if (c === "$") return { type: "assert", kind: "end" };
    if (c === "[") return characterClass();
    if (c === "(") {
      let index: number | null = null;
      if (peek() === "?") {
        at++;
        const kind = take();
        if (kind === "<" && peek() !== "=" && peek() !== "!") {
          const end = pattern.indexOf(">", at);
          if (end < 0 || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(pattern.slice(at, end))) unsupported();
          at = end + 1;
          index = ++groups;
        } else if (kind !== ":") unsupported(); // lookahead and lookbehind
      } else index = ++groups;
      if (++depth > 20) unsupported();
      const item = either();
      depth--;
      if (take() !== ")") unsupported();
      return { type: "group", index, item };
    }
    if (c === "\\") {
      if (peek() === "b" || peek() === "B") return { type: "assert", kind: take() === "b" ? "word" : "not_word" };
      const found = escape(false);
      return { type: "char", test: "test" in found ? found.test : literal(found.code) };
    }
    if ("*+?)|".includes(c)) return unsupported();
    if (c === "{" && /^\d*,?\d*\}/.test(pattern.slice(at))) return unsupported();
    return { type: "char", test: literal(c.charCodeAt(0)) };
  }

  function repeated(): Node {
    const item = atom();
    let min = 0;
    let max: number | null = null;
    const c = peek();
    if (c === "*") at++;
    else if (c === "+") {
      at++;
      min = 1;
    } else if (c === "?") {
      at++;
      max = 1;
    } else {
      const counted = c === "{" ? /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(at)) : null;
      if (!counted) return item;
      at += counted[0].length;
      min = Number(counted[1]);
      max = counted[2] === undefined ? min : counted[3] ? Number(counted[3]) : null;
      if (min > FORMULA_LIMITS.repeat || (max !== null && (max > FORMULA_LIMITS.repeat || max < min))) unsupported();
    }
    if (item.type === "assert") unsupported();
    let lazy = false;
    if (peek() === "?") {
      at++;
      lazy = true;
    }
    if (peek() !== undefined && "*+?".includes(peek()!)) unsupported();
    return { type: "repeat", item, min, max, lazy };
  }

  function sequence(): Node {
    const items: Node[] = [];
    while (at < pattern.length && peek() !== "|" && peek() !== ")") items.push(repeated());
    return { type: "sequence", items };
  }

  function either(): Node {
    const options = [sequence()];
    while (peek() === "|") {
      at++;
      options.push(sequence());
    }
    return options.length === 1 ? options[0]! : { type: "either", options };
  }

  const node = either();
  if (at !== pattern.length) unsupported();
  return { node, groups };
}

export interface Pattern {
  program: Instruction[];
  groups: number;
  ignoreCase: boolean;
}

function compile(pattern: string, ignoreCase: boolean): Pattern {
  if (pattern.length > FORMULA_LIMITS.pattern) throw new Stop("pattern_too_complex");
  const { node, groups } = parsePattern(pattern);
  const program: Instruction[] = [];
  const emit = (instruction: Instruction) => {
    if (program.length >= FORMULA_LIMITS.program) throw new Stop("pattern_too_complex");
    program.push(instruction);
    return program.length - 1;
  };
  const split = () => emit({ op: "split", first: 0, second: 0 });
  const aim = (at: number, preferred: number, other: number, lazy: boolean) => {
    program[at] = { op: "split", first: lazy ? other : preferred, second: lazy ? preferred : other };
  };
  const write = (n: Node): void => {
    switch (n.type) {
      case "char": {
        const either: CharTest = ignoreCase ? (c) => casings(c).some(n.test) : n.test;
        emit({ op: "char", test: n.negated ? not(either) : either });
        return;
      }
      case "assert":
        emit({ op: "assert", kind: n.kind });
        return;
      case "sequence":
        n.items.forEach(write);
        return;
      case "group":
        if (n.index !== null) emit({ op: "save", slot: n.index * 2 });
        write(n.item);
        if (n.index !== null) emit({ op: "save", slot: n.index * 2 + 1 });
        return;
      case "either": {
        const ends: number[] = [];
        n.options.forEach((option, i) => {
          if (i === n.options.length - 1) return write(option);
          const at = split();
          write(option);
          ends.push(emit({ op: "jump", to: 0 }));
          aim(at, at + 1, program.length, false);
        });
        for (const end of ends) program[end] = { op: "jump", to: program.length };
        return;
      }
      case "repeat": {
        for (let i = 0; i < n.min; i++) write(n.item);
        if (n.max === null) {
          const at = split();
          write(n.item);
          emit({ op: "jump", to: at });
          aim(at, at + 1, program.length, n.lazy);
        } else {
          const skips: number[] = [];
          for (let i = n.min; i < n.max; i++) {
            skips.push(split());
            write(n.item);
          }
          for (const at of skips) aim(at, at + 1, program.length, n.lazy);
        }
      }
    }
  };
  emit({ op: "save", slot: 0 });
  write(node);
  emit({ op: "save", slot: 1 });
  emit({ op: "match" });
  return { program, groups, ignoreCase };
}

/** Compiles a pattern, or says why formulas can't run it. */
export function compilePattern(pattern: string, ignoreCase = false): { ok: true; pattern: Pattern } | { ok: false; error: FormulaError } {
  try {
    return { ok: true, pattern: compile(pattern, ignoreCase) };
  } catch (error) {
    if (error instanceof Stop) return { ok: false, error: error.error };
    throw error;
  }
}

/**
 * The first match of a compiled pattern: the matched text and its groups, or null. All possible matches are followed
 * together, one character at a time, so nothing is ever tried twice from the same place.
 */
function search(pattern: Pattern, text: string): Array<string | null> | null {
  const { program } = pattern;
  let steps = 0;
  const seen = new Int32Array(program.length).fill(-1);
  const slots = (pattern.groups + 1) * 2;
  type Thread = { at: number; saved: number[] };
  const wordAt = (i: number) => i >= 0 && i < text.length && isWord(text.charCodeAt(i));

  /** Follows everything that consumes no character, most preferred first. */
  const add = (list: Thread[], start: number, saved: number[], position: number) => {
    const pending: Thread[] = [{ at: start, saved }];
    while (pending.length) {
      const thread = pending.pop()!;
      if (seen[thread.at] === position) continue;
      seen[thread.at] = position;
      if (++steps > FORMULA_LIMITS.steps) throw new Stop("pattern_too_complex");
      const instruction = program[thread.at]!;
      if (instruction.op === "jump") pending.push({ at: instruction.to, saved: thread.saved });
      else if (instruction.op === "split") pending.push({ at: instruction.second, saved: thread.saved }, { at: instruction.first, saved: thread.saved });
      else if (instruction.op === "save") {
        const copy = thread.saved.slice();
        copy[instruction.slot] = position;
        steps += slots;
        pending.push({ at: thread.at + 1, saved: copy });
      } else if (instruction.op === "assert") {
        const holds =
          instruction.kind === "start" ? position === 0
          : instruction.kind === "end" ? position === text.length
          : (wordAt(position - 1) !== wordAt(position)) === (instruction.kind === "word");
        if (holds) pending.push({ at: thread.at + 1, saved: thread.saved });
      } else list.push(thread);
    }
  };

  let current: Thread[] = [];
  let found: number[] | null = null;
  for (let position = 0; position <= text.length; position++) {
    // A match starting here is wanted only while none that starts earlier has been found.
    if (!found) add(current, 0, new Array<number>(slots).fill(-1), position);
    if (!current.length) {
      if (found) break;
      continue;
    }
    const next: Thread[] = [];
    for (const thread of current) {
      if (++steps > FORMULA_LIMITS.steps) throw new Stop("pattern_too_complex");
      const instruction = program[thread.at]!;
      if (instruction.op === "match") {
        found = thread.saved;
        break; // Anything after this thread is less preferred.
      }
      if (instruction.op === "char" && position < text.length && instruction.test(text.charCodeAt(position))) add(next, thread.at + 1, thread.saved, position + 1);
    }
    current = next;
  }
  if (!found) return null;
  const saved = found;
  return Array.from({ length: pattern.groups + 1 }, (_, i) => (saved[i * 2]! >= 0 && saved[i * 2 + 1]! >= 0 ? text.slice(saved[i * 2], saved[i * 2 + 1]) : null));
}

export function matchPattern(pattern: Pattern, text: string): { ok: true; match: Array<string | null> | null } | { ok: false; error: FormulaError } {
  if (text.length > FORMULA_LIMITS.value) return { ok: false, error: "value_too_large" };
  try {
    return { ok: true, match: search(pattern, text) };
  } catch (error) {
    if (error instanceof Stop) return { ok: false, error: error.error };
    throw error;
  }
}

// ── Functions ─────────────────────────────────────────────────────────────────

type Config = Record<string, unknown>;
interface Ref {
  columnId: string;
  field?: string;
}

const record = (value: unknown): Config => (value && typeof value === "object" && !Array.isArray(value) ? (value as Config) : fail("invalid_formula"));
function fail(error: FormulaError): never {
  throw new Stop(error);
}
const isRef = (value: unknown): value is Ref => {
  const r = value as Ref | null;
  return !!r && typeof r === "object" && typeof r.columnId === "string" && (r.field === undefined || typeof r.field === "string");
};
const refOf = (value: unknown): Ref => (isRef(value) ? value : fail("invalid_formula"));
const listOf = (value: unknown, max: number): unknown[] => (Array.isArray(value) && value.length > 0 && value.length <= max ? value : fail("invalid_formula"));
const stringOf = (value: unknown, max: number, fallback?: string): string =>
  value === undefined && fallback !== undefined ? fallback : typeof value === "string" && value.length <= max ? value : fail("invalid_formula");
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T => (allowed.includes(value as T) ? (value as T) : fail("invalid_formula"));
const wholeOf = (value: unknown, max: number, fallback: number): number =>
  value === undefined ? fallback : typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : fail("invalid_formula");

/** A value a formula can read: text, a number or true/false. Anything else, such as an unnamed set of fields, is empty. */
function scalar(value: unknown): FormulaValue {
  if (typeof value === "string") return value.length > FORMULA_LIMITS.value ? fail("value_too_large") : value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  return typeof value === "boolean" ? value : null;
}
const asText = (value: FormulaValue): string | null => (value === null ? null : String(value));

function domainOf(text: string): string | null {
  let host = text.trim();
  const email = /^[^\s/@]+@([^\s/@]+)$/.exec(host);
  if (email) host = email[1]!;
  else {
    host = host.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "").replace(/^\/\//, "");
    host = host.split(/[/?#]/)[0]!;
    host = host.slice(host.lastIndexOf("@") + 1).replace(/:\d*$/, "");
  }
  host = host.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
  const labels = host.split(".");
  const sound = labels.length > 1 && labels.every((l) => l.length > 0 && !/[\s!"#$%&'()*+,/:;<=>?@[\\\]^`{|}~_]/.test(l) && !l.startsWith("-") && !l.endsWith("-"));
  return sound && !/^\d+$/.test(labels[labels.length - 1]!) ? host : null;
}

function nameParts(text: string): { first: string | null; last: string | null } {
  const clean = text.replace(/\s+/g, " ").trim();
  const comma = /^([^,]+),\s*([^,]+)$/.exec(clean);
  if (comma) return { first: comma[2]!, last: comma[1]!.trim() };
  const space = clean.indexOf(" ");
  if (space < 0) return { first: clean || null, last: null };
  return { first: clean.slice(0, space), last: clean.slice(space + 1) };
}

const CASES = ["upper", "lower", "title", "sentence"] as const;
function changeCase(text: string, to: (typeof CASES)[number]): string {
  if (to === "upper") return text.toUpperCase();
  const lower = text.toLowerCase();
  if (to === "lower") return lower;
  const starts = to === "title" ? /(^|[\s\-/("])([^\s\-/("])/g : /(^\s*|[.!?]\s+)(\S)/g;
  return lower.replace(starts, (_, before: string, first: string) => before + first.toUpperCase());
}

function cleaned(text: string): string {
  // Control and invisible characters go; every run of spacing becomes one space.
  return text
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f​-‍⁠﻿]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function replaceAll(text: string, find: string, replacement: string, matchCase: boolean): string {
  // Compared one character at a time, so that lowering the case can never shift positions.
  const fold = (s: string) => (matchCase ? s : s.split("").map((c) => (c.toLowerCase().length === 1 ? c.toLowerCase() : c)).join(""));
  const haystack = fold(text);
  const needle = fold(find);
  let out = "";
  let from = 0;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, from)) {
    out += text.slice(from, at) + replacement;
    from = at + needle.length;
    if (out.length > FORMULA_LIMITS.value) fail("value_too_large");
  }
  return out + text.slice(from);
}

function formatNumber(value: FormulaValue, config: Config): string | null {
  if (value === null) return null;
  let n: number;
  if (typeof value === "number") n = value;
  else {
    const text = String(value).trim();
    if (!/^[+-]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?([eE][+-]?\d+)?$/.test(text) || !/\d/.test(text)) fail("not_a_number");
    n = Number(text.replace(/,/g, ""));
  }
  if (!Number.isFinite(n) || Math.abs(n) >= 1e21) fail("not_a_number");
  const fixed = Math.abs(n).toFixed(wholeOf(config.decimals, 10, 2));
  const [whole, fraction] = fixed.split(".") as [string, string | undefined];
  const grouped = config.thousandsSeparator === false ? whole : whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const sign = n < 0 && /[1-9]/.test(fixed) ? "-" : "";
  return `${sign}${stringOf(config.prefix, 10, "")}${grouped}${fraction === undefined ? "" : `.${fraction}`}${stringOf(config.suffix, 10, "")}`;
}

const DATE_PARTS = ["year", "quarter", "month", "day", "weekday"] as const;
/** Read from the text as written, never through the machine's time zone. Weekdays are 1 (Monday) to 7. */
function datePart(value: FormulaValue, part: (typeof DATE_PARTS)[number]): number | null {
  if (value === null) return null;
  const found = /^(\d{4})-(\d{2})-(\d{2})([T ].*)?$/.exec(String(value).trim());
  if (!found) fail("not_a_date");
  const [year, month, day] = [Number(found[1]), Number(found[2]), Number(found[3])];
  const date = new Date(Date.UTC(2000, 0, 1));
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) fail("not_a_date");
  if (part === "year") return year;
  if (part === "quarter") return Math.floor((month - 1) / 3) + 1;
  if (part === "month") return month;
  if (part === "day") return day;
  return ((date.getUTCDay() + 6) % 7) + 1;
}

function conditionColumns(node: unknown, depth = 0): string[] {
  const n = record(node) as { rules?: unknown; columnId?: unknown };
  if (n.rules !== undefined) return depth > 3 ? fail("invalid_formula") : listOf(n.rules, 10).flatMap((r) => conditionColumns(r, depth + 1));
  return [refOf(n).columnId];
}

/** The columns a formula reads. A formula that isn't valid reads none. */
export function formulaReads(config: unknown): string[] {
  try {
    const c = record(config);
    const refs = [c.source, ...(Array.isArray(c.sources) ? c.sources : []), ...(Array.isArray(c.parts) ? c.parts : []), c.then, c.else].filter(isRef).map((r) => r.columnId);
    const all = [...refs, ...(c.fn === "if_then_else" ? conditionColumns(c.condition) : [])];
    return all.filter((id, i) => all.indexOf(id) === i);
  } catch {
    return [];
  }
}

function apply(config: Config, cells: ReadonlyMap<string, FormulaCell>): FormulaValue {
  const read = (ref: unknown): FormulaValue => {
    const r = refOf(ref);
    return scalar(referencedValue(cells.get(r.columnId), r.field));
  };
  const source = () => asText(read(config.source));
  const withSource = (fn: (text: string) => string | null): string | null => {
    const text = source();
    return text === null ? null : fn(text);
  };
  switch (config.fn) {
    case "extract_domain":
      return withSource(domainOf);
    case "split_name": {
      const part = oneOf(config.part, ["first", "last"] as const);
      return withSource((text) => nameParts(text)[part]);
    }
    case "join": {
      const separator = stringOf(config.separator, 20, " ");
      let columns = 0;
      const pieces = listOf(config.parts, 20).flatMap((part) => {
        if (!isRef(part)) return [stringOf(record(part).text, 200)];
        const text = asText(read(part));
        if (text === null) return [];
        columns++;
        return [text];
      });
      return columns ? pieces.join(separator) : null;
    }
    case "change_case": {
      const to = oneOf(config.case, CASES);
      return withSource((text) => changeCase(text, to));
    }
    case "trim_clean":
      return withSource(cleaned);
    case "find_replace": {
      const find = stringOf(config.find, 500);
      if (!find) fail("invalid_formula");
      const replacement = stringOf(config.replace, 500);
      return withSource((text) => replaceAll(text, find, replacement, config.matchCase === true));
    }
    case "if_then_else": {
      conditionColumns(config.condition);
      const branch = record(conditionHolds(config.condition, cells) ? config.then : config.else);
      return isRef(branch) ? read(branch) : "value" in branch ? scalar(branch.value) : fail("invalid_formula");
    }
    case "number_format":
      return formatNumber(read(config.source), config);
    case "date_part": {
      const part = oneOf(config.part, DATE_PARTS);
      return datePart(read(config.source), part);
    }
    case "first_non_empty": {
      for (const ref of listOf(config.sources, 20)) {
        const value = read(ref);
        if (value !== null) return value;
      }
      return null;
    }
    case "regex_extract": {
      const pattern = compile(stringOf(config.pattern, FORMULA_LIMITS.pattern), config.ignoreCase === true);
      const group = wholeOf(config.group, 20, 0);
      if (group > pattern.groups) fail("invalid_formula");
      return withSource((text) => search(pattern, text)?.[group] ?? null);
    }
    default:
      return fail("invalid_formula");
  }
}

/**
 * One formula over one row. `cells` are the row's cells by column id; `columns`, when given, are the columns that
 * exist, so a reference to any other is an error rather than an empty value.
 */
export function evaluateFormula(config: unknown, cells: ReadonlyMap<string, FormulaCell>, columns?: ReadonlySet<string>): FormulaResult {
  try {
    const c = record(config);
    if (columns && formulaReads(c).some((id) => !columns.has(id))) fail("invalid_reference");
    const value = apply(c, cells);
    if (typeof value === "string" && value.length > FORMULA_LIMITS.value) fail("value_too_large");
    return { ok: true, value: typeof value === "string" && value.trim() === "" ? null : value };
  } catch (error) {
    if (error instanceof Stop) return { ok: false, error: error.error };
    throw error;
  }
}

/**
 * Every formula column of one row, each after the ones it reads. `cells` hold the row's other columns; what a formula
 * column holds there is ignored and worked out again.
 */
export function evaluateRow(
  formulas: ReadonlyArray<{ id: string; config: unknown }>,
  cells: ReadonlyMap<string, FormulaCell>,
  columns?: ReadonlySet<string>
): Map<string, FormulaResult> {
  const byId = new Map(formulas.map((f) => [f.id, f]));
  const values = new Map<string, FormulaCell>(cells);
  const results = new Map<string, FormulaResult>();
  const visiting = new Set<string>();
  const visit = (id: string): FormulaResult => {
    const done = results.get(id);
    if (done) return done;
    if (visiting.has(id)) return { ok: false, error: "dependency_cycle" };
    visiting.add(id);
    const { config } = byId.get(id)!;
    let failed: FormulaError | null = null;
    for (const read of formulaReads(config)) {
      if (!byId.has(read)) continue;
      const upstream = visit(read);
      if (!upstream.ok) failed = upstream.error === "dependency_cycle" ? "dependency_cycle" : "upstream_error";
    }
    visiting.delete(id);
    const result: FormulaResult = failed ? { ok: false, error: failed } : evaluateFormula(config, values, columns);
    results.set(id, result);
    values.set(id, { value: result.ok ? result.value : null });
    return result;
  };
  for (const formula of formulas) visit(formula.id);
  return results;
}

/**
 * An old `derived` column's template ("{{first}} {{last}}") as a join formula (FX-4). `columnFor` says which new
 * column holds each old key. One difference remains: the old column failed a row with any value missing; a join leaves
 * the missing one out and is empty only when every value is.
 */
export function derivedTemplateToJoin(
  template: string,
  columnFor: (key: string) => string | undefined
): { ok: true; config: { fn: "join"; parts: Array<{ columnId: string } | { text: string }>; separator: "" } } | { ok: false; reason: string } {
  const parts: Array<{ columnId: string } | { text: string }> = [];
  const text = (value: string) => {
    for (let i = 0; i < value.length; i += 200) parts.push({ text: value.slice(i, i + 200) });
  };
  const placeholder = /\{\{(\w+)\}\}/g;
  let from = 0;
  for (let found = placeholder.exec(template); found; found = placeholder.exec(template)) {
    text(template.slice(from, found.index));
    const columnId = columnFor(found[1]!);
    if (!columnId) return { ok: false, reason: `No column holds "${found[1]}"` };
    parts.push({ columnId });
    from = found.index + found[0].length;
  }
  text(template.slice(from));
  if (!parts.some((p) => "columnId" in p)) return { ok: false, reason: "The template reads no column" };
  if (parts.length > 20) return { ok: false, reason: "The template has more parts than a join takes (20)" };
  return { ok: true, config: { fn: "join", parts, separator: "" } };
}
