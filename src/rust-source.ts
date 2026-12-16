/**
 * Rust source reading shared by the source guards (the message
 * classification guard and the clock reading guard): a lexer that blanks out
 * comments and literal contents while keeping every offset and line, bracket
 * matching, function boundaries, and the classification of test code.
 *
 * Test code is: files under a `tests` or `test_support` directory,
 * `tests.rs`, `*_tests.rs` and `test_support.rs` files, files starting with
 * `#![cfg(test)]`, items whose attributes require a test build (a `cfg` that
 * needs `test`, or a `#[…test]` attribute), and files only test code
 * declares (a test-only `mod x;`, resolved like rustc and honouring
 * `#[path]`, or any `mod` in a test file). A production declaration keeps a
 * file in the scan. `#[cfg(any(test, feature = "…"))]` is production code.
 */

import { posix } from "node:path";

// ---------------------------------------------------------------------------
// Lexing

export interface LineComment {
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

/** Maps an offset to its 0-based line. */
export function lineIndex(code: string): (offset: number) => number {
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

/**
 * Offset just past the bracket that closes the one at `open`, or the end of
 * the code when it is unbalanced. Only the bracket kind at `open` counts.
 */
export function closingBracket(code: string, open: number): number {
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
export interface ModuleLayout {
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

/** The test-only items of a sanitized file and the modules it declares. */
export function moduleLayout(file: string, source: string, code: string): ModuleLayout {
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

/**
 * The files of a set that are test code: by path, by a leading
 * `#![cfg(test)]`, or because only test code declares them (a test-only
 * `mod x;`, or any `mod x;` in a test file). One production declaration
 * keeps a file out.
 *
 * @param files - Every tracked Rust file, so declarations outside a guard's
 *   scope are seen.
 * @returns The test files and the layout of every file, by path.
 */
export function classifyTestFiles(files: readonly { path: string; source: string }[]): { testFiles: Set<string>; layouts: Map<string, ModuleLayout> } {
  const layouts = new Map(files.map(({ path, source }) => {
    const { code } = sanitizeRust(source);
    return [path, moduleLayout(path, source, code)] as const;
  }));
  const base = files.filter(({ path }) => isTestPath(path) || layouts.get(path)?.testFile).map(({ path }) => path);
  // Repeated until stable, as test files declare more.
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
  return { testFiles, layouts };
}

// ---------------------------------------------------------------------------
// Functions

/** A function item with a body. */
export interface RustFunction {
  name: string;
  /** Offset of the `fn` keyword. */
  start: number;
  /** Offset of the body's opening `{`. */
  bodyStart: number;
  /** Offset just past the body's closing `}`. */
  bodyEnd: number;
}

/**
 * The functions of a sanitized file that have a body, in source order:
 * `fn name` up to the first `{` outside brackets. A declaration ending in
 * `;` (a trait method without a default) has no body and is left out.
 */
export function rustFunctions(code: string): RustFunction[] {
  const functions: RustFunction[] = [];
  for (const match of code.matchAll(/(?<![\w])fn\s+([A-Za-z_]\w*)/g)) {
    let depth = 0;
    for (let index = match.index; index < code.length; index += 1) {
      const char = code[index];
      if (char === "(" || char === "[") depth += 1;
      else if (char === ")" || char === "]") depth -= 1;
      else if (depth === 0 && char === ";") break;
      else if (depth === 0 && char === "{") {
        functions.push({ name: match[1] ?? "", start: match.index, bodyStart: index, bodyEnd: closingBracket(code, index) });
        break;
      }
    }
  }
  return functions;
}
