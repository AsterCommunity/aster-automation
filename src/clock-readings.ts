/**
 * Clock reading guard: reports wall-clock readings taken outside the lock
 * they date, where the compiler cannot see it.
 *
 * AsterForge's `Clock` reads either after a lock (`now(&held)`, which takes
 * the lock's witness) or with a named wait bound (`now_unlocked(WaitBound)`),
 * and lock-taking code gets a `TxnClock` that only has the first
 * (AsterCommunity/AsterForge#849). What types cannot stop is a reading taken
 * somewhere else and carried in as a value. A reading taken before a lock
 * wait is older than the write it dates by that wait, so a deletion grace
 * period, an expiry or an ordering decided under the lock is off by however
 * long the lock was contended.
 *
 * Three rules, each a source pattern over the same lexer the message
 * classification guard uses (comments and literal contents blanked out,
 * offsets kept), with functions found by their `fn` item and closures by
 * the arguments of a `with_transaction*` call:
 *
 * - G1: `now_unlocked(` in transaction code: in a function with a
 *   transaction parameter (a type headed by `InTransaction`,
 *   `DatabaseTransaction`, a configured alias, or a generic bounded by one),
 *   inside a closure passed to a `with_transaction*` call, or after
 *   `begin_write(` and before the next `commit(` / `rollback(` in the same
 *   function.
 * - G2: a function with a `DateTime<Utc>` parameter named `now` (or a
 *   configured name) whose body calls a lock-family function: Forge's by
 *   exact name, or a configured helper glob. A SKIP LOCKED call never waits,
 *   so it is not one.
 * - G3: a `let` bound from `now_unlocked(` and used inside a later
 *   `with_transaction*` closure in the binding's block: a reading taken
 *   before the transaction, reused by every retry.
 *
 * Precision comes before recall, as every false positive costs a product an
 * allowlist entry: only these literal shapes are findings. Test code is
 * skipped as in the message classification guard (see `rust-source.ts`).
 * The guard applies once the repository locks `aster_forge_db`
 * `0.1.0-beta.1` or later, or has a copy without a source (AsterForge
 * itself, a path dependency or a `[patch]` to a local checkout).
 *
 * An exception is a configuration entry naming the file, the function and the
 * rule, with its reason; an entry that matches no finding fails as stale.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { globToRegex } from "./automation-core.ts";
import { compareVersions, lockedVersions, readLockfile, readOptional } from "./clippy-contract.ts";
import type { LockedPackage } from "./clippy-contract.ts";
import { classifyTestFiles, closingBracket, lineIndex, rustFunctions, sanitizeRust } from "./rust-source.ts";
import type { RustFunction } from "./rust-source.ts";

/** README section describing the rules; included in every report. */
export const CLOCK_READING_RULE_URL = "https://github.com/AsterCommunity/aster-automation/blob/main/README.md#clock-reading-guard";

/** The crate and first release whose clock the rules describe. */
export const CLOCK_READING_GATE = { crate: "aster_forge_db", since: "0.1.0-beta.1" } as const;

/** Rule identifiers, as in AsterCommunity/aster-automation#48. */
export const CLOCK_READING_RULES = ["G1", "G2", "G3"] as const;

/** One of {@link CLOCK_READING_RULES}. */
export type ClockReadingRule = typeof CLOCK_READING_RULES[number];

const RULE_TEXT: Record<ClockReadingRule, string> = {
  G1: "unlocked clock reading in transaction code",
  G2: "clock reading passed into a function that takes a lock",
  G3: "clock reading taken before a transaction and used inside it",
};

/** Transaction parameter types every repository has. */
const TRANSACTION_TYPES: readonly string[] = ["InTransaction", "DatabaseTransaction"];

/**
 * Forge's lock family, by exact name: a glob such as `*_for_update` would also
 * match `validate_for_update`, which takes no lock.
 */
const LOCK_FUNCTIONS: readonly string[] = ["one_for_update", "all_for_update", "touch_one_for_update", "one_for_share", "all_for_share", "ensure_locked", "insert_locked"];

/** Names of the clock reading parameter every repository has. */
const NOW_PARAMETERS: readonly string[] = ["now"];

// A SKIP LOCKED read passes a held row instead of waiting for it, by its
// name (`one_for_update_skip_locked`) or its argument (`LockBehavior::SkipLocked`).
const NON_WAITING = /skip_?locked/i;

/** Repository additions to the built-in names. */
export interface ClockReadingVocabulary {
  /** Product transaction types or aliases, such as `AuthTxn`. */
  transactionTypes?: readonly string[] | undefined;
  /** Product lock helpers, as globs over the function name, such as `lock_*`. */
  lockFunctions?: readonly string[] | undefined;
  /** Further names of a clock reading parameter. */
  nowParameters?: readonly string[] | undefined;
}

/** An exempted finding: every finding of `rule` in function `function` of `path`. */
export interface ClockReadingAllowance {
  path: string;
  function: string;
  rule: ClockReadingRule;
  reason: string;
}

/** One reading taken outside the lock it dates. */
export interface ClockReadingFinding {
  /** Repository-relative path. */
  file: string;
  /** 1-based line. */
  line: number;
  rule: ClockReadingRule;
  /** The innermost enclosing function. */
  function: string;
  /** What makes it a finding, such as "inside a `with_transaction` closure". */
  detail: string;
  /** The source line, whitespace collapsed. */
  snippet: string;
}

/** Everything the guard found in a set of files. */
export interface ClockReadingReport {
  files: number;
  /** Findings no allowance covers. */
  findings: ClockReadingFinding[];
  /** Findings an allowance covers. */
  allowed: ClockReadingFinding[];
  /** Allowances that cover no finding. */
  stale: ClockReadingAllowance[];
}

/** How the repository locks the gate crate. */
export interface ClockReadingGate {
  crate: string;
  since: string;
  /** The oldest registry version, `local` for a workspace or path copy, `git` for a git copy, or null when it is not locked. */
  version: string | null;
  applies: boolean;
}

/** Result of a passing guard, reported by `validate-repository`. */
export interface ClockReadingValidation {
  outcome: "validated_clock_readings";
  gate: ClockReadingGate;
  /** Files scanned; 0 when the gate does not apply. */
  files: number;
  /** Findings covered by an allowance. */
  allowed: number;
}

// ---------------------------------------------------------------------------
// Gate

/**
 * Whether the rules apply to a repository: a copy of the gate crate is a
 * source checkout that is not from a registry (AsterForge's own workspace, a
 * path dependency, a `[patch]` to a local checkout or a git dependency), or
 * its oldest registry copy in Cargo.lock is at or above
 * {@link CLOCK_READING_GATE}'s `since`, as for the clippy contract.
 *
 * @param packages - The packages of the repository's Cargo.lock, from
 *   {@link readLockfile}; empty without a Cargo.lock.
 */
export function clockReadingGate(packages: ReadonlyMap<string, readonly LockedPackage[]>): ClockReadingGate {
  const { crate, since } = CLOCK_READING_GATE;
  const copies = packages.get(crate) ?? [];
  const local = copies.some((copy) => copy.local);
  const git = copies.some((copy) => copy.git);
  if (local || git) return { crate, since, version: local ? "local" : "git", applies: true };
  const version = lockedVersions(copies)[0];
  return { crate, since, version: version ?? null, applies: version !== undefined && compareVersions(since, version) <= 0 };
}

// ---------------------------------------------------------------------------
// Signatures

// Whether a type or a bound list names one of `names` at its head: the
// last path segment of a top-level `+` item, after `&`, a lifetime, `mut`,
// `impl` or `dyn`. A name inside generic arguments (`Store<Txn = DatabaseTransaction>`)
// or a closure signature (`FnOnce(&DatabaseTransaction)`) is not the type itself.
function namesAtHead(type: string, names: ReadonlySet<string>): boolean {
  let text = type.trim();
  for (let previous = ""; previous !== text;) {
    previous = text;
    text = text.replace(/^&\s*/, "").replace(/^'\w+\s+/, "").replace(/^(?:mut|impl|dyn)\s+/, "").trim();
  }
  const items: string[] = [];
  let depth = 0;
  let current = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (char === "(" || char === "[" || char === "<") depth += 1;
    else if (char === ")" || char === "]" || (char === ">" && text[index - 1] !== "-")) depth -= 1;
    if (char === "+" && depth === 0) {
      items.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  items.push(current);
  return items.some((item) => {
    const head = /^(?:(?:impl|dyn)\s+)?(?:[A-Za-z_]\w*\s*::\s*)*([A-Za-z_]\w*)/.exec(item.trim().replace(/^\?/, ""))?.[1];
    return head !== undefined && names.has(head);
  });
}

// Offset just past the `>` that closes the `<` at `open`; `->` is not a bracket.
function closingAngle(code: string, open: number): number {
  let depth = 0;
  for (let index = open; index < code.length; index += 1) {
    const char = code[index];
    if (char === "<") depth += 1;
    else if (char === ">" && code[index - 1] !== "-") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return code.length;
}

// The `[start, end)` ranges of the top-level comma-separated items of
// `code[from, to)`, trimmed, empty ones left out. With `angles`, `<…>` nests
// too (types); call arguments leave it out, where `<` may be a comparison.
function topLevelItems(code: string, from: number, to: number, angles: boolean): [number, number][] {
  const items: [number, number][] = [];
  let depth = 0;
  let start = from;
  const push = (end: number): void => {
    const text = code.slice(start, end);
    const leading = text.length - text.trimStart().length;
    const trimmed = text.trim();
    if (trimmed !== "") items.push([start + leading, start + leading + trimmed.length]);
  };
  for (let index = from; index < to; index += 1) {
    const char = code[index];
    if (char === "(" || char === "[" || char === "{" || (angles && char === "<")) depth += 1;
    else if (char === ")" || char === "]" || char === "}" || (angles && char === ">" && code[index - 1] !== "-")) depth -= 1;
    else if (char === "," && depth === 0) {
      push(index);
      start = index + 1;
    }
  }
  push(to);
  return items;
}

// `name: Type` split at its first top-level single colon.
function splitAscription(text: string): { pattern: string; type: string } | undefined {
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "(" || char === "[" || char === "<") depth += 1;
    else if (char === ")" || char === "]" || (char === ">" && text[index - 1] !== "-")) depth -= 1;
    else if (char === ":" && depth === 0) {
      if (text[index + 1] === ":") {
        index += 1;
        continue;
      }
      return { pattern: text.slice(0, index).trim(), type: text.slice(index + 1).trim() };
    }
  }
  return undefined;
}

interface Parameter {
  name: string;
  type: string;
  /** Offset of the parameter in the code. */
  offset: number;
}

interface Signature {
  parameters: Parameter[];
  /** Generic parameters bounded by a transaction type, in `<…>` or `where`. */
  transactionGenerics: string[];
}

function signature(code: string, fn: RustFunction, transactionNames: ReadonlySet<string>): Signature {
  const head = /^fn\s+[A-Za-z_]\w*\s*/.exec(code.slice(fn.start, fn.bodyStart));
  let at = fn.start + (head?.[0].length ?? 0);
  const bounds: string[] = [];
  if (code[at] === "<") {
    const close = closingAngle(code, at);
    for (const [from, to] of topLevelItems(code, at + 1, close - 1, true)) bounds.push(code.slice(from, to));
    at = close;
  }
  const open = code.indexOf("(", at);
  if (open < 0 || open >= fn.bodyStart) return { parameters: [], transactionGenerics: [] };
  const close = closingBracket(code, open);
  const where = /(?<![\w])where(?![\w])([\s\S]*)$/.exec(code.slice(close, fn.bodyStart));
  if (where) {
    const from = close + where.index + where[0].length - (where[1] ?? "").length;
    for (const [start, end] of topLevelItems(code, from, fn.bodyStart, true)) bounds.push(code.slice(start, end));
  }
  const transactionGenerics = bounds.flatMap((bound) => {
    const match = /^([A-Za-z_]\w*)\s*:(?!:)([\s\S]*)$/.exec(bound.trim());
    return match?.[1] && namesAtHead(match[2] ?? "", transactionNames) ? [match[1]] : [];
  });
  const parameters = topLevelItems(code, open + 1, close - 1, true).flatMap(([from, to]): Parameter[] => {
    const parts = splitAscription(code.slice(from, to));
    const name = /^(?:&\s*)?(?:mut\s+)?([A-Za-z_]\w*)$/.exec(parts?.pattern ?? "")?.[1];
    return parts && name && name !== "self" ? [{ name, type: parts.type.replace(/\s+/g, " "), offset: from }] : [];
  });
  return { parameters, transactionGenerics };
}

// ---------------------------------------------------------------------------
// Detection

/** A closure passed to a `with_transaction*` call. */
interface TransactionClosure {
  call: string;
  start: number;
  end: number;
  /** The text between the closure's `|`s. */
  parameters: string;
  /** Offset just past the closing `|` of the parameters. */
  bodyStart: number;
}

// A call of `name` (any name matching), after `.`, `::` or nothing, not its
// definition; with an optional turbofish.
function calls(code: string, name: string, from = 0, to = code.length): { name: string; index: number; open: number }[] {
  const found: { name: string; index: number; open: number }[] = [];
  const pattern = new RegExp(String.raw`(?<![\w])(${name})\s*(?:::\s*<[^;{}()]*?>\s*)?\(`, "g");
  pattern.lastIndex = from;
  for (let match = pattern.exec(code); match && match.index < to; match = pattern.exec(code)) {
    if (/(?<![\w])fn\s+$/.test(code.slice(Math.max(0, match.index - 12), match.index))) continue;
    found.push({ name: match[1] ?? name, index: match.index, open: match.index + match[0].length - 1 });
  }
  return found;
}

// Offset of the first top-level `,` in `code[from, to)`, or `to`. A
// turbofish (`::<A, B>`) is skipped whole; any other `<` may be a comparison.
function argumentEnd(code: string, from: number, to: number): number {
  let depth = 0;
  for (let index = from; index < to; index += 1) {
    const char = code[index];
    const turbofish = char === ":" && code[index + 1] === ":" ? /^::\s*</.exec(code.slice(index, index + 20)) : null;
    if (turbofish) index = closingAngle(code, index + turbofish[0].length - 1) - 1;
    else if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") depth -= 1;
    else if (char === "," && depth === 0) return index;
  }
  return to;
}

// The closures among the arguments of every `with_transaction*` call. A
// closure's parameters (`|txn, effects|`) and return type
// (`-> Result<T, E>`) hold commas of their own, so the arguments are walked
// rather than split.
function transactionClosures(code: string): TransactionClosure[] {
  const closures: TransactionClosure[] = [];
  for (const call of calls(code, String.raw`with_transaction(?:_\w+)?`)) {
    const close = closingBracket(code, call.open) - 1;
    let at = call.open + 1;
    while (at < close) {
      while (/\s/.test(code[at] ?? "")) at += 1;
      const head = /^(?:async(?![\w]))?\s*(?:move(?![\w]))?\s*\|/.exec(code.slice(at, close));
      const paramsEnd = head ? code.indexOf("|", at + head[0].length) : -1;
      if (!head || paramsEnd < 0 || paramsEnd >= close) {
        at = argumentEnd(code, at, close) + 1;
        continue;
      }
      // A return type ends at the body block.
      const returns = /^\s*->/.test(code.slice(paramsEnd + 1, paramsEnd + 40));
      const block = returns ? code.indexOf("{", paramsEnd) : -1;
      const end = block >= 0 && block < close ? argumentEnd(code, closingBracket(code, block), close) : argumentEnd(code, paramsEnd + 1, close);
      closures.push({ call: call.name, start: at, end, parameters: code.slice(at + head[0].length, paramsEnd), bodyStart: paramsEnd + 1 });
      at = end + 1;
    }
  }
  return closures;
}

// Offset of the `{` of the innermost block holding `offset`.
function enclosingBrace(code: string, offset: number): number {
  let depth = 0;
  for (let index = offset - 1; index >= 0; index -= 1) {
    if (code[index] === "}") depth += 1;
    else if (code[index] === "{") {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return 0;
}

// Offset of the first place in `code[from, to)` that binds `name` in a
// pattern, or `to`: a `let` (with `if let`, `while let` and `let … else`), a
// closure parameter, a `for` pattern or a `match` arm. Deliberately broad:
// a binding found where there is none only drops a finding.
function firstBinding(code: string, name: string, from: number, to: number): number {
  const word = String.raw`(?<![\w.])${name}(?![\w])`;
  const forms = [
    String.raw`(?<![\w])let\s[^=;]*?${word}[^=;]*=(?!=)`,
    String.raw`\|[^|;{}]*?${word}[^|;{}]*\|`,
    String.raw`(?<![\w])for\s[^{;]*?${word}[^{;]*?\sin\s`,
    String.raw`${word}[^,;{}]*?=>`,
  ];
  let first = to;
  for (const form of forms) {
    const pattern = new RegExp(form, "g");
    pattern.lastIndex = from;
    const match = pattern.exec(code);
    if (match && match.index < first) first = match.index;
  }
  return first;
}

function collapse(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

interface LocatedFinding extends ClockReadingFinding {
  offset: number;
}

/**
 * The findings of one file, before test code and allowances are applied.
 *
 * @param vocabulary - The repository's additions to the built-in names.
 */
function scanClockSource(file: string, source: string, vocabulary: ClockReadingVocabulary = {}): LocatedFinding[] {
  const { code } = sanitizeRust(source);
  const lineOf = lineIndex(code);
  const sourceLines = source.split("\n");
  const transactionNames = new Set([...TRANSACTION_TYPES, ...(vocabulary.transactionTypes ?? [])]);
  const lockGlobs = [...LOCK_FUNCTIONS, ...(vocabulary.lockFunctions ?? [])].map((glob) => globToRegex(glob));
  const nowNames = new Set([...NOW_PARAMETERS, ...(vocabulary.nowParameters ?? [])]);
  const functions = rustFunctions(code);
  // The innermost function whose body holds `offset`.
  const enclosing = (offset: number): RustFunction | undefined => {
    let best: RustFunction | undefined;
    for (const fn of functions) {
      if (offset > fn.bodyStart && offset < fn.bodyEnd && (!best || fn.bodyEnd - fn.bodyStart < best.bodyEnd - best.bodyStart)) best = fn;
    }
    return best;
  };
  const closures = transactionClosures(code);
  // The innermost transaction closure of `fn` holding `offset`.
  const closureAt = (fn: RustFunction, offset: number): TransactionClosure | undefined => closures
    .filter((closure) => offset >= closure.start && offset < closure.end && enclosing(closure.start) === fn)
    .sort((left, right) => (left.end - left.start) - (right.end - right.start))[0];
  const findings: LocatedFinding[] = [];
  const add = (offset: number, rule: ClockReadingRule, fn: RustFunction, detail: string): void => {
    const line = lineOf(offset);
    findings.push({ file, line: line + 1, rule, function: fn.name, detail, snippet: collapse(sourceLines[line] ?? ""), offset });
  };
  const signatures = new Map(functions.map((fn) => [fn, signature(code, fn, transactionNames)] as const));
  // Unlocked readings: `.now_unlocked(` or `Clock::now_unlocked(`.
  const readings = calls(code, "now_unlocked").filter(({ index }) => /(?:\.|::)\s*$/.test(code.slice(Math.max(0, index - 40), index)));

  // G1
  for (const reading of readings) {
    const fn = enclosing(reading.index);
    if (!fn) continue;
    const closure = closureAt(fn, reading.index);
    if (closure) {
      add(reading.index, "G1", fn, `inside a \`${closure.call}\` closure`);
      continue;
    }
    const begin = calls(code, "begin_write", fn.bodyStart, reading.index)
      .filter((call) => enclosing(call.index) === fn)
      .find((call) => calls(code, "commit|rollback", call.index, reading.index).length === 0);
    if (begin) {
      add(reading.index, "G1", fn, `after \`begin_write(\` on line ${lineOf(begin.index) + 1}`);
      continue;
    }
    const { parameters, transactionGenerics } = signatures.get(fn) ?? { parameters: [], transactionGenerics: [] };
    const names = new Set([...transactionNames, ...transactionGenerics]);
    const transaction = parameters.find(({ type }) => namesAtHead(type, names));
    if (transaction) add(reading.index, "G1", fn, `in a function that takes a transaction (\`${transaction.name}: ${transaction.type}\`)`);
  }

  // G2
  for (const fn of functions) {
    const now = signatures.get(fn)?.parameters.find(({ name, type }) => nowNames.has(name) && /^(?:[A-Za-z_]\w*\s*::\s*)*DateTime\s*<\s*(?:[A-Za-z_]\w*\s*::\s*)*Utc\s*>$/.test(type));
    if (!now) continue;
    const lock = calls(code, String.raw`[A-Za-z_]\w*`, fn.bodyStart, fn.bodyEnd)
      .find((call) => lockGlobs.some((glob) => glob.test(call.name))
        && !NON_WAITING.test(code.slice(call.index, closingBracket(code, call.open)))
        && enclosing(call.index) === fn);
    if (lock) add(now.offset, "G2", fn, `\`${now.name}: ${now.type}\` dates the lock \`${lock.name}(\` takes on line ${lineOf(lock.index) + 1}`);
  }

  // G3
  for (const binding of code.matchAll(/(?<![\w])let\s+(?:mut\s+)?([A-Za-z_]\w*)\s*(?::[^=;]+)?=(?!=)/g)) {
    const name = binding[1] ?? "";
    const fn = enclosing(binding.index);
    if (!fn || closureAt(fn, binding.index)) continue;
    // The initializer runs to the first `;` outside brackets.
    let depth = 0;
    let valueEnd = fn.bodyEnd;
    for (let index = binding.index + binding[0].length; index < fn.bodyEnd; index += 1) {
      const char = code[index];
      if (char === "(" || char === "[" || char === "{") depth += 1;
      else if (char === ")" || char === "]" || char === "}") depth -= 1;
      else if (char === ";" && depth === 0) {
        valueEnd = index;
        break;
      }
    }
    const reading = readings.find(({ index }) => index > binding.index && index < valueEnd);
    if (!reading) continue;
    // The binding lives to the end of its block (a body, an inner block, an
    // `async` block), and a later binding of the name ends it.
    const scopeEnd = Math.min(closingBracket(code, enclosingBrace(code, binding.index)), firstBinding(code, name, valueEnd, fn.bodyEnd));
    // A use, not a path (`Instant::now()`), a field, a struct field label, a
    // macro's named argument or an assignment.
    const use = new RegExp(String.raw`(?<![\w.])(?<!::\s*)${name}(?![\w])(?!\s*::)(?!\s*:(?!:))(?!\s*=(?![=>]))`, "g");
    for (const closure of closures) {
      if (closure.start < valueEnd || closure.end > scopeEnd || enclosing(closure.start) !== fn) continue;
      if (new RegExp(String.raw`(?<![\w])${name}(?![\w])`).test(closure.parameters)) continue;
      // A binding of the same name inside the closure shadows it from there on.
      const until = firstBinding(code, name, closure.bodyStart, closure.end);
      use.lastIndex = closure.bodyStart;
      const found = use.exec(code);
      if (found && found.index < until) {
        add(found.index, "G3", fn, `\`${name}\` is read by \`now_unlocked\` on line ${lineOf(reading.index) + 1}, before the \`${closure.call}\` transaction it is used in`);
      }
    }
  }
  return findings.sort((left, right) => left.offset - right.offset);
}

/**
 * Scans the given files and applies the allowances.
 *
 * @param files - Repository-relative Rust paths with their contents; every
 *   tracked Rust file, so module declarations outside the scope are seen.
 * @param inScope - Which of them to check and report.
 */
export function scanClockFiles(
  files: readonly { path: string; source: string }[],
  { inScope = () => true, vocabulary = {}, allow = [] }: {
    inScope?: ((path: string) => boolean) | undefined;
    vocabulary?: ClockReadingVocabulary | undefined;
    allow?: readonly ClockReadingAllowance[] | undefined;
  } = {},
): ClockReadingReport {
  const { testFiles, layouts } = classifyTestFiles(files);
  const scoped = files.filter(({ path }) => inScope(path));
  const report: ClockReadingReport = { files: scoped.length, findings: [], allowed: [], stale: [] };
  const used = new Set<ClockReadingAllowance>();
  for (const { path, source } of scoped) {
    if (testFiles.has(path)) continue;
    const testRanges = layouts.get(path)?.testRanges ?? [];
    for (const { offset, ...finding } of scanClockSource(path, source, vocabulary)) {
      if (testRanges.some(([from, to]) => offset >= from && offset < to)) continue;
      const allowance = allow.find((entry) => entry.path === finding.file && entry.function === finding.function && entry.rule === finding.rule);
      if (allowance) used.add(allowance);
      (allowance ? report.allowed : report.findings).push(finding);
    }
  }
  report.stale = allow.filter((entry) => !used.has(entry));
  return report;
}

/**
 * Renders the problems of a report, one per line, or an empty array when it
 * passes.
 */
export function clockReadingProblems(report: ClockReadingReport): string[] {
  return [
    ...report.findings.map(({ file, line, rule, function: fn, detail, snippet }) => `${file}:${line}: ${rule} ${RULE_TEXT[rule]}: ${detail}, in fn ${fn}: ${snippet}`),
    ...report.stale.map(({ path, function: fn, rule }) => `clockReadingGuard.allow entry ${path} fn ${fn} ${rule} matches no finding; remove it`),
  ];
}

/**
 * Runs the guard over the tracked Rust files matching `patterns`, when the
 * repository's Cargo.lock passes the gate.
 *
 * @param input.workspace - Repository checkout.
 * @param input.patterns - Repository-relative globs.
 * @param input.trackedFiles - Tracked repository files.
 * @throws Error naming patterns that match no tracked Rust file, or listing
 *   every unexempted finding and stale allowance, with a link to the rules.
 */
export async function validateClockReadings({ workspace, patterns, trackedFiles, vocabulary, allow }: {
  workspace: string;
  patterns: readonly string[];
  trackedFiles: readonly string[];
  vocabulary?: ClockReadingVocabulary | undefined;
  allow?: readonly ClockReadingAllowance[] | undefined;
}): Promise<ClockReadingValidation> {
  const rust = trackedFiles.filter((file) => file.endsWith(".rs"));
  const matchers = patterns.map((pattern) => ({ pattern, regex: globToRegex(pattern) }));
  const dead = matchers.filter(({ regex }) => !rust.some((file) => regex.test(file))).map(({ pattern }) => pattern);
  if (dead.length > 0) throw new Error(`clockReadingGuard paths match no tracked Rust files: ${dead.join(", ")}`);
  const lock = await readOptional(join(workspace, "Cargo.lock"));
  const gate = clockReadingGate(lock === undefined ? new Map() : readLockfile(lock));
  if (!gate.applies) return { outcome: "validated_clock_readings", gate, files: 0, allowed: 0 };
  const files = await Promise.all(rust.map(async (path) => ({ path, source: await readFile(join(workspace, path), "utf8") })));
  const report = scanClockFiles(files, { inScope: (path) => matchers.some(({ regex }) => regex.test(path)), vocabulary, allow });
  const problems = clockReadingProblems(report);
  if (problems.length > 0) {
    throw new Error(`clock reading guard failed (${CLOCK_READING_RULE_URL}):\n${problems.join("\n")}`);
  }
  return { outcome: "validated_clock_readings", gate, files: report.files, allowed: report.allowed.length };
}
