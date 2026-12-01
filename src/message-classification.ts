/**
 * Message-classification guard: rejects Rust code that decides what an error
 * means by reading its rendered text.
 *
 * Rewording a message, or user data that ends up inside one (an object key
 * containing `429`, a column name containing `unique`), silently changes the
 * behaviour that depends on it, such as retryability or the HTTP status.
 * Clippy cannot express the rule because `str::contains` is fine almost
 * everywhere, so this is a dependency-free source scanner instead of a
 * parser: each file is lexed just enough to blank out comments and the
 * contents of string and character literals (keeping every offset and line),
 * and the remaining code is matched with patterns that span lines, so
 * formatting, method chains and macro arguments do not hide a match.
 *
 * A finding is a rendered-text expression followed or preceded by a text
 * test:
 *
 * - rendered text: `<error>.to_string()`, `.unwrap_err().to_string()`,
 *   `.message()` (and `*_message()` accessors), `format!` of an error, a
 *   variable or field named like a message (`message`, `msg`, `err_msg`,
 *   `error_message`, `*_message`, `*_msg`), or a local bound from one of
 *   those (`let marker = error.to_string();`), each optionally followed by
 *   case or view conversions such as `.to_ascii_lowercase()` or `.as_str()`;
 * - text test: `.contains(`, `.starts_with(`, `.ends_with(`, `.find(`,
 *   `.rfind(`, `.strip_prefix(`, `.strip_suffix(`, `==` / `!=` against a
 *   string literal (either side) or, unless the text is only named like a
 *   message, against any value, `matches!(text, "…")`, `match text { "…" }`,
 *   or passing the text to an `infer*` / `classify*` function.
 *
 * Test code is skipped: files under a `tests` or `test_support` directory,
 * `tests.rs`, `*_tests.rs` and `test_support.rs` files, files starting with
 * `#![cfg(test)]`, items whose attributes require a test build (a `cfg` that
 * needs `test`, or a `#[…test]` attribute), and files only test code
 * declares (a test-only `mod x;`, resolved like rustc and honouring
 * `#[path]`, or any `mod` in a test file). A production declaration keeps a
 * file in the scan.
 *
 * An exception is a plain line comment
 * `// aster-allow(message-classification): <reason>` on a line of the
 * finding, in the comment lines directly above it or above the statement
 * that contains it (up to the statement's first `{` or `;`), or in the
 * comment and attribute lines directly above the enclosing `fn` (covering
 * its body). A
 * marker without a reason, and a marker that covers no finding, fail.
 */

import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";

import { globToRegex } from "./automation-core.ts";

/** README section describing the rule; included in every report. */
export const MESSAGE_CLASSIFICATION_RULE_URL = "https://github.com/AsterCommunity/aster-automation/blob/main/README.md#message-classification-guard";

/** Name inside `aster-allow(...)` that exempts a finding. */
export const MESSAGE_CLASSIFICATION_MARKER = "aster-allow(message-classification)";

/** One place where code branches on rendered error text. */
export interface MessageClassificationFinding {
  /** Repository-relative path. */
  file: string;
  /** 1-based line of the text test. */
  line: number;
  /** The rendered-text form and the test, such as `.to_string() .contains(`. */
  form: string;
  /** The matched source, whitespace collapsed. */
  snippet: string;
}

/** A `// aster-allow(message-classification)` comment. */
export interface MessageClassificationMarker {
  file: string;
  line: number;
  /** Text after the colon, trimmed; empty when the marker has no reason. */
  reason: string;
  /** Findings this marker exempts. */
  uses: number;
}

/** Everything the guard found in a set of files. */
export interface MessageClassificationReport {
  files: number;
  /** Findings no marker covers. */
  findings: MessageClassificationFinding[];
  /** Findings covered by a marker. */
  allowed: MessageClassificationFinding[];
  /** Markers without a reason. */
  emptyReasons: MessageClassificationMarker[];
  /** Markers with a reason that cover no finding. */
  unusedMarkers: MessageClassificationMarker[];
}

/** Result of a passing guard, reported by `validate-repository`. */
export interface MessageClassificationValidation {
  outcome: "validated_message_classification";
  files: number;
  /** Findings covered by a marker. */
  allowed: number;
}

// ---------------------------------------------------------------------------
// Lexing

interface LineComment {
  /** 0-based line. */
  line: number;
  /** Text after `//`. */
  text: string;
  /** `///` or `//!` documentation, which never holds a marker. */
  doc: boolean;
}

/** A Rust source with comments and literal contents blanked out. */
export interface SanitizedSource {
  /** Same length as the input; comments and literal contents are spaces, line breaks are kept. */
  code: string;
  /** Line comments, documentation included, in source order. */
  comments: LineComment[];
}

function isIdentChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_]/.test(char);
}

/**
 * Blanks out comments and the contents of string, raw string, byte string
 * and character literals, keeping delimiters, offsets and line breaks.
 * Lifetimes and labels (`'a`) are left alone.
 */
export function sanitizeRust(source: string): SanitizedSource {
  const out = source.split("");
  const comments: LineComment[] = [];
  let line = 0;
  const blank = (from: number, to: number): void => {
    for (let index = from; index < to; index += 1) {
      const char = source[index];
      if (char !== "\n" && char !== "\r") out[index] = " ";
    }
  };
  const countLines = (from: number, to: number): void => {
    for (let index = from; index < to; index += 1) if (source[index] === "\n") line += 1;
  };
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "\n") {
      line += 1;
      index += 1;
    } else if (char === "/" && next === "/") {
      let end = source.indexOf("\n", index);
      if (end < 0) end = source.length;
      // A CRLF file leaves `\r` before the line feed; it is not comment text.
      const text = source.slice(index + 2, end).replace(/\r$/, "");
      // `///` and `//!` are documentation, not markers; `////` is a plain comment.
      const doc = (text.startsWith("/") && !text.startsWith("//")) || text.startsWith("!");
      comments.push({ line, text, doc });
      blank(index, end);
      index = end;
    } else if (char === "/" && next === "*") {
      let depth = 1;
      let end = index + 2;
      while (end < source.length && depth > 0) {
        if (source[end] === "/" && source[end + 1] === "*") {
          depth += 1;
          end += 2;
        } else if (source[end] === "*" && source[end + 1] === "/") {
          depth -= 1;
          end += 2;
        } else {
          end += 1;
        }
      }
      blank(index, end);
      countLines(index, end);
      index = end;
    } else if (/[rbc]/.test(char ?? "") && !isIdentChar(source[index - 1])) {
      // Raw (`r"…"`, `r#"…"#`, `br`, `cr`) and prefixed (`b"…"`, `c"…"`, `b'…'`) literals.
      const raw = /^(?:br|cr|r)(#*)"/.exec(source.slice(index, index + 260));
      const prefixed = /^[bc]["']/.exec(source.slice(index, index + 2));
      if (raw) {
        const hashes = raw[1] ?? "";
        const open = index + raw[0].length;
        let close = source.indexOf(`"${hashes}`, open);
        if (close < 0) close = source.length;
        blank(open, close);
        countLines(open, close);
        index = Math.min(source.length, close + 1 + hashes.length);
      } else if (prefixed) {
        index += 1;
      } else {
        index += 1;
        while (isIdentChar(source[index])) index += 1;
      }
    } else if (char === "\"") {
      let end = index + 1;
      while (end < source.length && source[end] !== "\"") end += source[end] === "\\" ? 2 : 1;
      blank(index + 1, end);
      countLines(index + 1, end);
      index = end + 1;
    } else if (char === "'") {
      // A character literal is `'\…'` or one code point between quotes;
      // anything else is a lifetime or a label.
      if (next === "\\") {
        // Skip the escaped character itself (`'\\'`, `'\''`), then find the closing quote.
        let end = index + 3;
        while (end < source.length && source[end] !== "'" && source[end] !== "\n") end += 1;
        blank(index + 1, end);
        index = end + 1;
      } else {
        const codePoint = source.codePointAt(index + 1);
        const width = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
        if (next !== undefined && next !== "\n" && source[index + 1 + width] === "'") {
          blank(index + 1, index + 1 + width);
          index += 2 + width;
        } else {
          index += 1;
        }
      }
    } else if (isIdentChar(char)) {
      while (isIdentChar(source[index])) index += 1;
    } else {
      index += 1;
    }
  }
  return { code: out.join(""), comments };
}

// Offset → 0-based line.
function lineIndex(code: string): (offset: number) => number {
  const starts = [0];
  for (let index = 0; index < code.length; index += 1) if (code[index] === "\n") starts.push(index + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((starts[middle] ?? 0) <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  };
}

// Offset just past the bracket that closes the one at `open`, or the end of
// the code when it is unbalanced. Only the bracket kind at `open` counts.
function closingBracket(code: string, open: number): number {
  const opener = code[open];
  const closer = opener === "(" ? ")" : opener === "[" ? "]" : "}";
  let depth = 0;
  for (let index = open; index < code.length; index += 1) {
    if (code[index] === opener) depth += 1;
    else if (code[index] === closer) {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return code.length;
}

// ---------------------------------------------------------------------------
// Test code

/** Whether a repository-relative path is test code by location alone. */
export function isTestPath(path: string): boolean {
  const segments = path.split("/");
  const file = segments.at(-1) ?? "";
  if (segments.slice(0, -1).some((segment) => segment === "tests" || segment === "test_support")) return true;
  return file === "tests.rs" || file === "test_support.rs" || file.endsWith("_tests.rs");
}

// Splits `a, b(c, d), e` at its top-level commas.
function topLevelArguments(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of text) {
    if (char === "(" || char === "[") depth += 1;
    else if (char === ")" || char === "]") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim() !== "") parts.push(current.trim());
  return parts;
}

// Whether a `cfg` predicate can only hold in a test build: `test`, an `all`
// with a test-only argument, or an `any` whose arguments all are.
function cfgRequiresTest(predicate: string): boolean {
  const text = predicate.trim();
  if (text === "test") return true;
  const call = /^(all|any)\s*\(([\s\S]*)\)$/.exec(text);
  if (!call) return false;
  const args = topLevelArguments(call[2] ?? "");
  return call[1] === "all" ? args.some(cfgRequiresTest) : args.length > 0 && args.every(cfgRequiresTest);
}

/**
 * Whether an attribute (`[…]`, without the `#`) makes its item test-only:
 * a `cfg` that requires `test`, or a test attribute such as `test`,
 * `tokio::test` or `sqlx::test(…)`.
 */
export function isTestAttribute(attribute: string): boolean {
  const body = attribute.trim().replace(/^\[/, "").replace(/\]$/, "").trim();
  if (/^(?:[A-Za-z_]\w*\s*::\s*)*test(?:\s*\([\s\S]*\))?$/.test(body)) return true;
  const cfg = /^cfg\s*\(([\s\S]*)\)$/.exec(body);
  return cfg !== null && cfgRequiresTest(cfg[1] ?? "");
}

/** Test-only regions of one file and the modules it declares. */
interface ModuleLayout {
  /** Offset ranges `[start, end)` of test-only items. */
  testRanges: [number, number][];
  /** Whole file is test-only (`#![cfg(test)]`). */
  testFile: boolean;
  /** `mod name;` declarations: the files they may resolve to, and whether they are test-only. */
  modules: { candidates: string[]; test: boolean }[];
}

// The files a `mod name;` declared in `file` resolves to. A crate root or a
// `mod.rs` declares siblings; any other file declares children in the
// directory named after it. `#[path]` is relative to the declaring file's
// directory.
function moduleCandidates(file: string, name: string, pathAttribute: string | undefined): string[] {
  const directory = posix.dirname(file);
  if (pathAttribute !== undefined) return [posix.normalize(posix.join(directory, pathAttribute))];
  const base = posix.basename(file);
  const owner = ["mod.rs", "lib.rs", "main.rs", "build.rs"].includes(base) || posix.basename(directory) === "bin"
    ? directory
    : posix.join(directory, base.replace(/\.rs$/, ""));
  return [posix.join(owner, `${name}.rs`), posix.join(owner, name, "mod.rs")];
}

function moduleLayout(file: string, source: string, code: string): ModuleLayout {
  const testRanges: [number, number][] = [];
  const modules: ModuleLayout["modules"] = [];
  const testFile = /^\s*#!\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(code);
  // Outer attributes, grouped when only whitespace separates them, so a
  // `#[path]` before or after `#[cfg(test)]` belongs to the same item.
  const groups: { start: number; end: number; test: boolean; path: string | undefined }[] = [];
  for (const match of code.matchAll(/#\s*\[/g)) {
    const open = match.index + match[0].length - 1;
    const close = closingBracket(code, open);
    const test = isTestAttribute(code.slice(open, close));
    const path = /^\[\s*path\s*=\s*"([^"]*)"\s*\]$/.exec(source.slice(open, close))?.[1];
    const previous = groups.at(-1);
    if (previous && previous.end <= match.index && code.slice(previous.end, match.index).trim() === "") {
      previous.end = close;
      previous.test ||= test;
      previous.path ??= path;
    } else if (!previous || previous.end <= match.index) {
      groups.push({ start: match.index, end: close, test, path });
    }
  }
  const declared = new Set<number>();
  for (const group of groups) {
    // The item ends at its body's closing brace or at a top-level `;`.
    let depth = 0;
    let end = code.length;
    for (let index = group.end; index < code.length; index += 1) {
      const char = code[index];
      if (char === "(" || char === "[") depth += 1;
      else if (char === ")" || char === "]") depth -= 1;
      else if (depth === 0 && char === "{") {
        end = closingBracket(code, index);
        break;
      } else if (depth === 0 && char === ";") {
        end = index + 1;
        const declaration = /^(\s*(?:pub(?:\s*\([^)]*\))?\s+)?)mod\s+([A-Za-z_]\w*)\s*;$/.exec(code.slice(group.end, end));
        if (declaration?.[2]) {
          declared.add(group.end + (declaration[1] ?? "").length);
          modules.push({ candidates: moduleCandidates(file, declaration[2], group.path), test: group.test });
        }
        break;
      }
    }
    if (group.test) testRanges.push([group.start, end]);
  }
  for (const match of code.matchAll(/(?<![\w])mod\s+([A-Za-z_]\w*)\s*;/g)) {
    if (declared.has(match.index)) continue;
    const test = testRanges.some(([from, to]) => match.index >= from && match.index < to);
    modules.push({ candidates: moduleCandidates(file, match[1] ?? "", undefined), test });
  }
  return { testRanges, testFile, modules };
}

// ---------------------------------------------------------------------------
// Detection

const ERROR_NAME = String.raw`(?:e|err|error|errors|source|cause|[A-Za-z0-9_]*_err|[A-Za-z0-9_]*_error|err_[A-Za-z0-9_]+|error_[A-Za-z0-9_]+)`;
const MESSAGE_NAME = String.raw`(?:message|msg|errmsg|[A-Za-z0-9_]*_message|[A-Za-z0-9_]*_msg|(?:[A-Za-z0-9_]*_)?(?:err|error)_(?:text|str|string))`;
// Conversions that keep the text: case folding and borrowing views.
const CONVERSIONS = /^(?:\s*\.\s*(?:to_ascii_lowercase|to_lowercase|to_ascii_uppercase|to_uppercase|as_str|as_ref|trim|trim_start|trim_end|to_owned|to_string|borrow|deref)\s*\(\s*\))*/;
const TEST_METHOD = /^\s*\.\s*(contains|starts_with|ends_with|find|rfind|strip_prefix|strip_suffix)\s*\(/;
// A string literal starts here: `"`, `r"`, `r#"`, `b"`, `br"`, `c"`.
const LITERAL_START = String.raw`(?:[bc]?r#*|[bc])?"`;
const EQUALS_LITERAL = new RegExp(String.raw`^\s*(==|!=)\s*${LITERAL_START}`);
const EQUALS_ANY = /^\s*(==|!=)(?!=)\s*/;
const LITERAL_EQUALS = /"#*\s*(==|!=)\s*$/;
const ANY_EQUALS = /(?<![=!<>])(==|!=)\s*$/;

/** A rendered-text expression: where it starts and ends and what it is. */
interface RenderedText {
  start: number;
  end: number;
  form: string;
  /**
   * Certainly an error's text (not just named like a message), so comparing
   * it with anything, not only a literal, is a finding.
   */
  certain: boolean;
}

// The rendered-text expressions of a sanitized file, before conversions.
function renderedTexts(source: string, code: string): RenderedText[] {
  const texts: RenderedText[] = [];
  const add = (start: number, end: number, form: string, certain = true): void => {
    texts.push({ start, end, form, certain });
  };
  // The receiver path is part of the expression (`self.last_error.to_string()`).
  for (const match of code.matchAll(new RegExp(String.raw`(?<![\w.])(?:[A-Za-z_]\w*\s*\.\s*)*${ERROR_NAME}\s*\.\s*to_string\s*\(\s*\)`, "g"))) {
    add(match.index, match.index + match[0].length, ".to_string()");
  }
  for (const match of code.matchAll(/\.\s*(?:unwrap_err\s*\(\s*\)|expect_err\s*\([^()]*\))\s*\.\s*to_string\s*\(\s*\)/g)) {
    add(match.index, match.index + match[0].length, ".unwrap_err().to_string()");
  }
  // The receiver is part of the expression, so `infer_kind(error.message())` is a call on it.
  for (const match of code.matchAll(/(?:(?<![\w.])[A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*\s*)?\.\s*([A-Za-z0-9_]*message)\s*\(\s*\)/g)) {
    add(match.index, match.index + match[0].length, `.${match[1] ?? "message"}()`);
  }
  // A helper that renders an error: `format_sdk_error(&err)`, `error_chain(err)`.
  for (const match of code.matchAll(/(?<![\w:])(?:[A-Za-z_]\w*\s*::\s*)*(?:(?:format|render|display|describe)_[A-Za-z0-9_]*err[A-Za-z0-9_]*|error_chain)\s*\(/g)) {
    if (/fn\s+$/.test(code.slice(Math.max(0, match.index - 10), match.index))) continue;
    const name = /(\w+)\s*\($/.exec(match[0])?.[1] ?? "format_error";
    add(match.index, closingBracket(code, match.index + match[0].length - 1), `${name}(…)`);
  }
  // `format!` of an error, inline (`"{error}"`, `"{err:?}"`) or positional.
  const inline = new RegExp(String.raw`\{${ERROR_NAME}(?:[:}])`);
  const positional = new RegExp(String.raw`,\s*&?\s*${ERROR_NAME}\s*[,)]`);
  for (const match of code.matchAll(/(?<![\w])format!\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const end = closingBracket(code, open);
    const original = source.slice(open, end);
    if (inline.test(original) || positional.test(code.slice(open, end))) add(match.index, end, "format!");
  }
  // A variable or field named like a message, not a call, macro, path or
  // type annotation; a field keeps its receiver (`status.error_message`).
  for (const match of code.matchAll(new RegExp(String.raw`(?<![\w.])(?:[A-Za-z_]\w*\s*\.\s*)*(${MESSAGE_NAME})(?![\w])(?!\s*[(!])(?!\s*::)(?!\s*:[^:])`, "g"))) {
    add(match.index, match.index + match[0].length, `${match[1] ?? "message"} variable`, false);
  }
  // A local bound from rendered text (`let marker = error.to_string();`),
  // up to the end of the enclosing block.
  const bound: RenderedText[] = [];
  for (const binding of code.matchAll(/(?<![\w])let\s+(?:mut\s+)?([A-Za-z_]\w*)\s*(?::[^=;]+)?=\s*/g)) {
    const name = binding[1] ?? "";
    const valueStart = binding.index + binding[0].length;
    const text = texts.find((candidate) => candidate.start === valueStart);
    if (!text || new RegExp(String.raw`^${MESSAGE_NAME}$`).test(name)) continue;
    const valueEnd = text.end + (CONVERSIONS.exec(code.slice(text.end))?.[0].length ?? 0);
    if (!/^\s*;/.test(code.slice(valueEnd))) continue;
    let depth = 0;
    let scopeEnd = code.length;
    for (let index = valueEnd; index < code.length; index += 1) {
      if (code[index] === "{") depth += 1;
      else if (code[index] === "}") {
        depth -= 1;
        if (depth < 0) {
          scopeEnd = index;
          break;
        }
      }
    }
    // A later `let name` or `name = …` rebinds the name; uses after it are
    // not this text (conservatively, even when an inner block shadows it).
    const rebind = new RegExp(String.raw`(?<![\w.])(?:let\s+(?:mut\s+)?${name}(?![\w])|${name}\s*=(?!=))`, "g");
    rebind.lastIndex = valueEnd;
    const rebound = rebind.exec(code);
    const until = rebound ? Math.min(scopeEnd, rebound.index) : scopeEnd;
    const use = new RegExp(String.raw`(?<![\w.])${name}(?![\w])(?!\s*[(!])`, "g");
    use.lastIndex = valueEnd;
    for (let found = use.exec(code); found && found.index < until; found = use.exec(code)) {
      bound.push({ start: found.index, end: found.index + name.length, form: `${name} (bound to ${text.form})`, certain: text.certain });
    }
  }
  return [...texts, ...bound];
}

// Whether `matches!` patterns (before any `if` guard) contain a string literal.
function patternsHaveLiteral(patterns: string): boolean {
  const guard = /(?<![\w])if(?![\w])/.exec(patterns);
  return new RegExp(LITERAL_START).test(guard ? patterns.slice(0, guard.index) : patterns);
}

// Whether any arm pattern of the `match` body opening at `open` contains a
// string literal. Arms end at a top-level `,` or at the block that is their body.
function matchArmsHaveLiteral(code: string, open: number): boolean {
  const close = closingBracket(code, open);
  let depth = 0;
  let armStart = open + 1;
  let inBody = false;
  for (let index = open + 1; index < close - 1; index += 1) {
    const char = code[index];
    if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") {
      depth -= 1;
      if (depth === 0 && char === "}" && inBody) {
        inBody = false;
        armStart = index + 1;
      }
    } else if (depth === 0 && char === "=" && code[index + 1] === ">" && !inBody) {
      if (patternsHaveLiteral(code.slice(armStart, index))) return true;
      inBody = true;
      index += 1;
    } else if (depth === 0 && char === "," && inBody) {
      inBody = false;
      armStart = index + 1;
    }
  }
  return false;
}

function collapse(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 100 ? `${flat.slice(0, 97)}...` : flat;
}

/** A finding with the 0-based line span its expression covers. */
interface LocatedFinding extends MessageClassificationFinding {
  firstLine: number;
  lastLine: number;
  offset: number;
}

function findingsIn(file: string, source: string, code: string, lineOf: (offset: number) => number): LocatedFinding[] {
  const found = new Map<number, LocatedFinding>();
  const record = (start: number, testAt: number, end: number, form: string): void => {
    if (found.has(testAt)) return;
    found.set(testAt, {
      file,
      line: lineOf(testAt) + 1,
      form,
      snippet: collapse(source.slice(start, end)),
      firstLine: lineOf(start),
      lastLine: lineOf(end),
      offset: testAt,
    });
  };
  for (const text of renderedTexts(source, code)) {
    const converted = text.end + (CONVERSIONS.exec(code.slice(text.end))?.[0].length ?? 0);
    const after = code.slice(converted, converted + 200);
    const method = TEST_METHOD.exec(after);
    if (method) {
      const testAt = converted + after.indexOf(method[1] ?? "");
      record(text.start, testAt, closingBracket(code, converted + method[0].length - 1), `${text.form} .${method[1]}(`);
      continue;
    }
    const equals = EQUALS_LITERAL.exec(after);
    if (equals) {
      const testAt = converted + after.indexOf(equals[1] ?? "");
      const literalEnd = source.indexOf("\"", converted + equals[0].length);
      record(text.start, testAt, literalEnd < 0 ? converted + equals[0].length : literalEnd + 1, `${text.form} ${equals[1]} "…"`);
      continue;
    }
    const compared = text.certain ? EQUALS_ANY.exec(after) : null;
    if (compared) {
      const testAt = converted + after.indexOf(compared[1] ?? "");
      const lineEnd = code.indexOf("\n", testAt);
      record(text.start, testAt, lineEnd < 0 ? code.length : lineEnd, `${text.form} ${compared[1]} …`);
      continue;
    }
    const before = code.slice(Math.max(0, text.start - 200), text.start);
    const reversed = LITERAL_EQUALS.exec(before);
    if (reversed) {
      const literalStart = code.lastIndexOf("\"", text.start - reversed[0].length - 1);
      record(literalStart < 0 ? text.start : literalStart, text.start, converted, `"…" ${reversed[1]} ${text.form}`);
      continue;
    }
    const reversedAny = text.certain ? ANY_EQUALS.exec(before) : null;
    if (reversedAny) {
      const lineStart = code.lastIndexOf("\n", text.start) + 1;
      record(lineStart, text.start, converted, `… ${reversedAny[1]} ${text.form}`);
      continue;
    }
    const macro = /matches!\s*\(\s*$/.exec(before);
    if (macro && /^\s*,/.test(after)) {
      const close = closingBracket(code, text.start - macro[0].length + macro[0].indexOf("("));
      const patterns = code.slice(converted + (after.indexOf(",") + 1), close - 1);
      if (patternsHaveLiteral(patterns)) {
        record(text.start - macro[0].length, text.start, close, `matches!(${text.form}, "…")`);
        continue;
      }
    }
    const matchExpression = /(?<![\w])match\s+$/.exec(before);
    const open = /^\s*\{/.exec(after);
    if (matchExpression && open && matchArmsHaveLiteral(code, converted + open[0].length - 1)) {
      record(text.start - matchExpression[0].length, text.start, converted, `match ${text.form} { "…" }`);
      continue;
    }
    // Rendered text handed to a classifier: `infer_kind(&error.to_string())`.
    const call = /(?<![\w])(?<!fn\s+)((?:infer|classify)[A-Za-z0-9_]*)\s*\(\s*&?\s*$/.exec(before);
    if (call && /^\s*[,)]/.test(after)) {
      record(text.start - call[0].length, text.start, converted, `${call[1]}(${text.form})`);
    }
  }
  return [...found.values()].sort((left, right) => left.offset - right.offset);
}

// ---------------------------------------------------------------------------
// Markers

const MARKER = /^\s*aster-allow\(message-classification\)(?:\s*:(.*))?$/;

type LocatedMarker = MessageClassificationMarker;

/** Scans one file. */
export function scanRustSource(file: string, source: string, testFile = false): { findings: LocatedFinding[]; markers: LocatedMarker[]; covered: Set<LocatedFinding> } {
  const { code, comments } = sanitizeRust(source);
  const lineOf = lineIndex(code);
  const lines = code.split("\n");
  const layout = moduleLayout(file, source, code);
  const markers: LocatedMarker[] = comments.flatMap(({ line, text, doc }) => {
    const match = doc ? null : MARKER.exec(text);
    return match ? [{ file, line: line + 1, reason: (match[1] ?? "").trim(), uses: 0 }] : [];
  });
  if (testFile || layout.testFile) return { findings: [], markers, covered: new Set() };
  const findings = findingsIn(file, source, code, lineOf)
    .filter((finding) => !layout.testRanges.some(([from, to]) => finding.offset >= from && finding.offset < to));
  const commentLines = new Set(comments.map(({ line }) => line));
  const blankCode = (line: number): boolean => (lines[line] ?? "").trim() === "";
  // 0-based lines of the comment block directly above `line`.
  const commentBlockAbove = (line: number, alsoAttributes: boolean): Set<number> => {
    const block = new Set<number>();
    for (let current = line - 1; current >= 0; current -= 1) {
      const comment = blankCode(current) && commentLines.has(current);
      const attribute = alsoAttributes && /^\s*#\s*\[.*\]\s*$/.test(lines[current] ?? "");
      if (!comment && !attribute) break;
      if (comment) block.add(current);
    }
    return block;
  };
  // Function bodies with the comment and attribute block above their signature.
  const functions: { from: number; to: number; header: Set<number> }[] = [];
  for (const match of code.matchAll(/(?<![\w])fn\s+[A-Za-z_]\w*/g)) {
    let depth = 0;
    for (let index = match.index; index < code.length; index += 1) {
      const char = code[index];
      if (char === "(" || char === "[") depth += 1;
      else if (char === ")" || char === "]") depth -= 1;
      else if (depth === 0 && char === ";") break;
      else if (depth === 0 && char === "{") {
        // The signature may start on an earlier line (`pub async fn`) but not
        // before the line that holds `fn`.
        functions.push({ from: index, to: closingBracket(code, index), header: commentBlockAbove(lineOf(match.index), true) });
        break;
      }
    }
  }
  const lineStarts = [0];
  for (let index = 0; index < code.length; index += 1) if (code[index] === "\n") lineStarts.push(index + 1);
  // The statement head below a marker's comment block: from the first code
  // line after the block to the first `{` or `;` outside brackets, so one
  // marker covers a whole `if a || b {` condition or `let x = …;`.
  const statementBelow = (line: number): [number, number] | null => {
    let next = line + 1;
    while (next < lines.length && blankCode(next) && commentLines.has(next)) next += 1;
    if (!blankCode(line) || next >= lines.length || blankCode(next)) return null;
    const from = lineStarts[next] ?? code.length;
    let depth = 0;
    for (let index = from; index < code.length; index += 1) {
      const char = code[index];
      if (char === "(" || char === "[") depth += 1;
      else if (char === ")" || char === "]") depth -= 1;
      else if (depth <= 0 && (char === "{" || char === ";" || char === "}")) return [from, index];
    }
    return [from, code.length];
  };
  const covered = new Set<LocatedFinding>();
  for (const marker of markers) {
    const line = marker.line - 1;
    const statement = statementBelow(line);
    for (const finding of findings) {
      const inside = line >= finding.firstLine && line <= finding.lastLine;
      const above = commentBlockAbove(finding.firstLine, false).has(line)
        || commentBlockAbove(finding.line - 1, false).has(line)
        || (statement !== null && finding.offset >= statement[0] && finding.offset < statement[1]);
      const enclosing = functions.some((fn) => finding.offset > fn.from && finding.offset < fn.to && fn.header.has(line));
      if (inside || above || enclosing) {
        marker.uses += 1;
        covered.add(finding);
      }
    }
  }
  return { findings, markers, covered };
}

/**
 * Scans the given files and applies their markers.
 *
 * @param files - Repository-relative Rust paths with their contents; every
 *   tracked Rust file, so module declarations outside the scope are seen.
 * @param inScope - Which of them to check and report.
 */
export function scanRustFiles(
  files: readonly { path: string; source: string }[],
  inScope: (path: string) => boolean = () => true,
): MessageClassificationReport {
  // Module declarations are read from every file, so a test-only `mod x;` in
  // a file outside the scope still marks `x.rs` as test code.
  const layouts = new Map(files.map(({ path, source }) => {
    const { code } = sanitizeRust(source);
    return [path, moduleLayout(path, source, code)] as const;
  }));
  const base = files.filter(({ path }) => isTestPath(path) || layouts.get(path)?.testFile).map(({ path }) => path);
  // A file is test code when only test code declares it: a test-only
  // `mod x;`, or any `mod x;` in a test file. One production declaration
  // keeps it in the scan. Repeated until stable, as test files declare more.
  let testFiles = new Set(base);
  for (let round = 0; round <= files.length; round += 1) {
    const testDeclared = new Set<string>();
    const productionDeclared = new Set<string>();
    for (const [path, layout] of layouts) {
      for (const module of layout.modules) {
        const target = module.test || testFiles.has(path) ? testDeclared : productionDeclared;
        for (const candidate of module.candidates) target.add(candidate);
      }
    }
    const next = new Set([...base, ...[...testDeclared].filter((candidate) => !productionDeclared.has(candidate))]);
    if (next.size === testFiles.size && [...next].every((path) => testFiles.has(path))) break;
    testFiles = next;
  }
  const scoped = files.filter(({ path }) => inScope(path));
  const report: MessageClassificationReport = { files: scoped.length, findings: [], allowed: [], emptyReasons: [], unusedMarkers: [] };
  const strip = ({ file, line, form, snippet }: LocatedFinding): MessageClassificationFinding => ({ file, line, form, snippet });
  const stripMarker = ({ file, line, reason, uses }: LocatedMarker): MessageClassificationMarker => ({ file, line, reason, uses });
  for (const { path, source } of scoped) {
    const { findings, markers, covered } = scanRustSource(path, source, testFiles.has(path));
    for (const finding of findings) (covered.has(finding) ? report.allowed : report.findings).push(strip(finding));
    for (const marker of markers) {
      if (marker.reason === "") report.emptyReasons.push(stripMarker(marker));
      else if (marker.uses === 0) report.unusedMarkers.push(stripMarker(marker));
    }
  }
  return report;
}

/**
 * Renders the problems of a report, one per line, or an empty array when it
 * passes.
 */
export function messageClassificationProblems(report: MessageClassificationReport): string[] {
  return [
    ...report.findings.map(({ file, line, form, snippet }) => `${file}:${line}: classifies an error by its message text: ${snippet} [${form}]`),
    ...report.emptyReasons.map(({ file, line }) => `${file}:${line}: ${MESSAGE_CLASSIFICATION_MARKER} marker has no reason`),
    ...report.unusedMarkers.map(({ file, line }) => `${file}:${line}: unused ${MESSAGE_CLASSIFICATION_MARKER} marker (it covers no finding; remove it)`),
  ];
}

/**
 * Runs the guard over the tracked Rust files matching `patterns`.
 *
 * @param input.workspace - Repository checkout.
 * @param input.patterns - Repository-relative globs.
 * @param input.trackedFiles - Tracked repository files.
 * @throws Error listing every unexempted finding, marker without a reason
 *   and unused marker, with a link to the rule; or naming patterns that
 *   match no tracked Rust file.
 */
export async function validateMessageClassification({ workspace, patterns, trackedFiles }: { workspace: string; patterns: readonly string[]; trackedFiles: readonly string[] }): Promise<MessageClassificationValidation> {
  const rust = trackedFiles.filter((file) => file.endsWith(".rs"));
  const matchers = patterns.map((pattern) => ({ pattern, regex: globToRegex(pattern) }));
  const dead = matchers.filter(({ regex }) => !rust.some((file) => regex.test(file))).map(({ pattern }) => pattern);
  if (dead.length > 0) throw new Error(`messageClassificationGuard paths match no tracked Rust files: ${dead.join(", ")}`);
  const files = await Promise.all(rust.map(async (path) => ({ path, source: await readFile(join(workspace, path), "utf8") })));
  const report = scanRustFiles(files, (path) => matchers.some(({ regex }) => regex.test(path)));
  const problems = messageClassificationProblems(report);
  if (problems.length > 0) {
    throw new Error(`message classification guard failed (${MESSAGE_CLASSIFICATION_RULE_URL}):\n${problems.join("\n")}`);
  }
  return { outcome: "validated_message_classification", files: report.files, allowed: report.allowed.length };
}
