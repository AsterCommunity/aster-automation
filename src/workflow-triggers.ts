/**
 * Reads the pull-request trigger of a GitHub Actions workflow file.
 *
 * `PR Gate` waits for every configured workflow whose `paths` match a pull
 * request's changed files, so each rule must describe exactly when GitHub
 * starts that workflow for a pull request. This module extracts that from the
 * workflow's `on:` block.
 *
 * The action stays dependency-free, so workflows are read with a small
 * line-based reader for the YAML subset workflow triggers use: block mappings,
 * block and flow sequences of scalars, plain and quoted scalars, comments, and
 * anchors with aliases defined inside the `on:` block (`paths: &paths` on
 * `push`, `paths: *paths` on `pull_request`). Only the `on:` key and the
 * `pull_request` / `pull_request_target` subtrees are interpreted; anything
 * else in them that the reader cannot interpret is reported as an error
 * rather than guessed, so an unreadable trigger never passes validation.
 *
 * The same reader also lists the `uses:` references of a workflow, so the
 * shared automation pin is checked against actual `uses:` keys rather than
 * comments or text that merely contains `uses:`.
 */

/** The `paths` value a rule uses for a workflow without a paths filter. */
export const ALL_PATHS = "**";

/** Events that start a workflow run for a pull request. */
export const PULL_REQUEST_EVENTS = ["pull_request", "pull_request_target"] as const;

/**
 * How a workflow runs for pull requests:
 * - `none`: it has neither `pull_request` nor `pull_request_target`.
 * - `all`: at least one of them has no `paths` filter, so every pull request
 *   starts it.
 * - `filtered`: the union of the `paths` of its pull-request events.
 */
export type PullRequestPaths =
  | { kind: "none" }
  | { kind: "all" }
  | { kind: "filtered"; paths: string[] };

// One non-blank line with its comment removed.
interface Line {
  indent: number;
  text: string;
  /** Whether a tab follows the indentation spaces. */
  tab: boolean;
}

// A `key: value` entry of a block mapping. `value` is the inline text after
// the colon; the entry's nested lines are `lines[start, end)`.
interface Entry {
  key: string;
  value: string;
  start: number;
  end: number;
}

// The lines of one workflow plus the range of its `on:` block, which bounds
// both the entries this reader interprets and the anchors it resolves.
interface Document {
  lines: Line[];
  on: Entry;
}

// Whether the quote at `text[index]` starts a quoted scalar. Quotes only
// open a scalar at its first character (after indentation, `- `, `: `, `[`
// or `,`); inside a plain scalar such as `it's/**` they are content.
function opensQuote(text: string, index: number): boolean {
  const char = text[index];
  return (char === "'" || char === '"') && (index === 0 || /[\s,[{]/.test(text[index - 1] ?? ""));
}

// Advances the quote state over `text[index]`: a single-quoted scalar ends at
// a `'` that is not an escaped `''`, a double-quoted one at an unescaped `"`.
function nextQuote(text: string, index: number, quote: string | undefined): { quote: string | undefined; skip: number } {
  const char = text[index];
  if (quote === '"' && char === "\\") return { quote, skip: 1 };
  if (quote === "'" && char === "'" && text[index + 1] === "'") return { quote, skip: 1 };
  if (quote) return { quote: char === quote ? undefined : quote, skip: 0 };
  return { quote: opensQuote(text, index) ? char : undefined, skip: 0 };
}

// Removes a `#` comment that starts the line or follows whitespace outside
// quotes; `#` inside a scalar (`a#b`, `'#'`) is content.
function stripComment(line: string): string {
  return stripCommentFrom(line, undefined).text;
}

// `stripComment` for a line that starts inside the quoted scalar `quote` of
// an earlier line; also returns the quote still open at the end of the line.
function stripCommentFrom(line: string, initial: string | undefined): { text: string; quote: string | undefined } {
  let quote = initial;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const inside = quote !== undefined;
    const step = nextQuote(line, index, quote);
    quote = step.quote;
    index += step.skip;
    if (inside || quote) {
      continue;
    } else if (char === "#" && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
      return { text: line.slice(0, index), quote: undefined };
    }
  }
  return { text: line, quote };
}

function logicalLines(source: string): Line[] {
  const lines: Line[] = [];
  for (const raw of source.split(/\r?\n/)) {
    const text = stripComment(raw).trimEnd();
    if (text.trim() === "") continue;
    // Tabs are recorded rather than rejected here: block scalar content such
    // as a `run: |` script may legally contain them. Only lines this reader
    // interprets reject them, and tab-indented lines are never top-level keys.
    const indent = /^ */.exec(text)?.[0].length ?? 0;
    lines.push({ indent, text: text.trimStart(), tab: text[indent] === "\t" });
  }
  return lines;
}

// `key: value` or `key:` with a plain, single- or double-quoted key. The
// separator is the first colon followed by whitespace or the end of line, so
// values such as `https://…` stay intact.
const ENTRY = /^(?:"([^"]*)"|'([^']*)'|([^\s"'#][^:]*?))\s*:(?:\s+(.*))?$/;

function parseEntry(text: string): { key: string; value: string } | undefined {
  // `- key: value` is a sequence item holding a mapping, not an entry.
  if (isSequenceItem(text)) return undefined;
  const match = ENTRY.exec(text);
  if (!match) return undefined;
  return { key: match[1] ?? match[2] ?? match[3] ?? "", value: (match[4] ?? "").trim() };
}

// End of the lines nested under `lines[index]`: deeper lines, plus a block
// sequence written at the key's own indent (`paths:` followed by `- a`). A
// line indented with a tab never ends a block, whatever its space count: a
// tab is not YAML indentation, so it stays inside the block that precedes it
// (where the `on:` check rejects it) instead of silently closing that block,
// for example `\tpaths:` at column 0 under `pull_request:`.
function nestedEnd(lines: readonly Line[], index: number, limit: number): number {
  const indent = lines[index]?.indent ?? 0;
  let end = index + 1;
  while (end < limit) {
    const line = lines[end];
    if (!line) break;
    if (line.indent > indent || line.tab) end += 1;
    else if (line.indent === indent && isSequenceItem(line.text) && !isSequenceItem(lines[index]?.text ?? "")) end += 1;
    else break;
  }
  return end;
}

function isSequenceItem(text: string): boolean {
  return text === "-" || text.startsWith("- ");
}

// Entries of the block mapping in `lines[start, end)`.
function mappingEntries(lines: readonly Line[], start: number, end: number, context: string): Entry[] {
  const entries: Entry[] = [];
  const indent = lines[start]?.indent ?? 0;
  for (let index = start; index < end;) {
    const line = lines[index];
    if (!line) break;
    const entry = line.indent === indent ? parseEntry(line.text) : undefined;
    if (!entry) throw new Error(`${context} is not a block mapping the reader supports: "${line.text}"`);
    const next = nestedEnd(lines, index, end);
    entries.push({ ...entry, start: index + 1, end: next });
    index = next;
  }
  return entries;
}

function unquote(text: string, context: string): string {
  if (text.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(text)) throw new Error(`${context} has an unterminated quoted scalar: ${text}`);
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (text.startsWith('"')) {
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value === "string") return value;
    } catch {
      // Reported below together with other unreadable scalars.
    }
    throw new Error(`${context} has a double-quoted scalar the reader cannot decode: ${text}`);
  }
  if (/^[&*!|>[{]/.test(text)) throw new Error(`${context} uses YAML syntax the reader does not support: ${text}`);
  return text;
}

// Items of a flow sequence `[a, 'b', "c"]` of scalars.
function flowSequence(text: string, context: string): string[] {
  const inner = text.slice(1, -1);
  const items: string[] = [];
  let quote: string | undefined;
  let current = "";
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index] ?? "";
    const inside = quote !== undefined;
    const step = nextQuote(inner, index, quote);
    quote = step.quote;
    if (step.skip > 0) {
      current += inner.slice(index, index + 2);
      index += 1;
      continue;
    }
    if (inside || quote) {
      // Quoted content, including the quotes, is kept for `unquote`.
    } else if (char === "[" || char === "]" || char === "{" || char === "}") {
      throw new Error(`${context} nests flow collections: ${text}`);
    } else if (char === ",") {
      items.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (quote) throw new Error(`${context} has an unterminated quoted scalar: ${text}`);
  items.push(current.trim());
  // A trailing comma (`[a, b,]`) leaves one empty item.
  return items.filter((item, index) => item !== "" || index < items.length - 1).map((item) => {
    if (item === "") throw new Error(`${context} has an empty flow sequence item: ${text}`);
    return unquote(item, context);
  });
}

function isNull(value: string): boolean {
  return value === "" || value === "~" || value === "null" || value === "Null" || value === "NULL";
}

// The sequence of scalars that `entry` holds, resolving an anchor or alias.
function sequenceValue(document: Document, entry: Entry, context: string): string[] {
  const anchored = /^&([^\s]+)(?:\s+(.*))?$/.exec(entry.value);
  const value = anchored ? (anchored[2] ?? "").trim() : entry.value;
  const alias = /^\*([^\s]+)$/.exec(value);
  if (alias) {
    if (entry.start < entry.end) throw new Error(`${context} has both an alias and nested lines`);
    return sequenceValue(document, anchorEntry(document, alias[1] ?? "", entry.start - 1, context), context);
  }
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) throw new Error(`${context} has an unterminated flow sequence: ${value}`);
    if (entry.start < entry.end) throw new Error(`${context} has both a flow sequence and nested lines`);
    return flowSequence(value, context);
  }
  if (!isNull(value)) {
    if (entry.start < entry.end) throw new Error(`${context} has both a scalar and nested lines`);
    return [unquote(value, context)];
  }
  const items: string[] = [];
  const indent = document.lines[entry.start]?.indent;
  for (let index = entry.start; index < entry.end; index += 1) {
    const line = document.lines[index];
    if (!line) break;
    if (line.indent !== indent || !isSequenceItem(line.text)) {
      throw new Error(`${context} must be a sequence of scalars, found "${line.text}"`);
    }
    const item = line.text.slice(1).trim();
    if (item === "" || parseEntry(item)) throw new Error(`${context} must be a sequence of scalars, found "${line.text}"`);
    items.push(unquote(item, context));
  }
  return items;
}

// The entry inside the `on:` block whose value starts with `&name`. As in
// YAML, an alias refers to the closest preceding anchor of that name.
function anchorEntry(document: Document, name: string, before: number, context: string): Entry {
  const { lines, on } = document;
  for (let index = Math.min(before, on.end) - 1; index >= on.start; index -= 1) {
    const line = lines[index];
    const entry = line ? parseEntry(line.text) : undefined;
    if (!entry) continue;
    if (entry.value === `&${name}` || entry.value.startsWith(`&${name} `)) {
      return { ...entry, start: index + 1, end: nestedEnd(lines, index, on.end) };
    }
  }
  throw new Error(`${context} uses alias *${name}, which is not anchored earlier inside on:`);
}

// The paths filter of one `pull_request` or `pull_request_target` event.
function eventPaths(document: Document, event: Entry): PullRequestPaths {
  const context = `on.${event.key}`;
  if (event.start === event.end) {
    if (isNull(event.value) || event.value === "{}") return { kind: "all" };
    throw new Error(`${context} has an inline value the reader does not support: ${event.value}`);
  }
  if (!isNull(event.value)) throw new Error(`${context} has both an inline value and nested lines`);
  const filters = mappingEntries(document.lines, event.start, event.end, context);
  if (filters.some((filter) => filter.key === "paths-ignore")) {
    throw new Error(`${context} uses paths-ignore, which a rule's paths cannot express; use paths`);
  }
  const paths = filters.find((filter) => filter.key === "paths");
  if (!paths) return { kind: "all" };
  return { kind: "filtered", paths: sequenceValue(document, paths, `${context}.paths`) };
}

/**
 * Finds the top-level `on:` entry. GitHub accepts the key bare or quoted.
 *
 * @returns The entry, or undefined when the file has no `on:` key.
 */
function onEntry(lines: readonly Line[]): Entry | undefined {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line || line.indent !== 0 || line.tab) continue;
    const entry = parseEntry(line.text);
    if (entry?.key === "on") return { ...entry, start: index + 1, end: nestedEnd(lines, index, lines.length) };
  }
  return undefined;
}

/**
 * The top-level `name:` of a workflow file, unquoted.
 *
 * @param source - Workflow file contents.
 * @returns The name, or undefined when the file has none.
 */
export function workflowName(source: string): string | undefined {
  for (const line of logicalLines(source)) {
    if (line.indent !== 0 || line.tab) continue;
    const entry = parseEntry(line.text);
    if (entry?.key === "name" && !isNull(entry.value)) return unquote(entry.value, "name");
  }
  return undefined;
}

/**
 * Reads when a workflow runs for pull requests.
 *
 * `pull_request` and `pull_request_target` both start a run that `PR Gate`
 * sees, so a workflow with both runs for the union of their paths, and for
 * every pull request if either one has no `paths` filter. Branch and activity
 * type filters are not interpreted.
 *
 * @param source - Workflow file contents.
 * @returns How the workflow runs for pull requests.
 * @throws Error when the `on:` block uses syntax the reader cannot interpret,
 *   or a pull-request event filters with `paths-ignore`.
 */
export function pullRequestPaths(source: string): PullRequestPaths {
  const lines = logicalLines(source);
  const on = onEntry(lines);
  if (!on) return { kind: "none" };
  const tabbed = lines.slice(on.start, on.end).find((line) => line.tab);
  if (tabbed) throw new Error(`on: uses tab indentation, which is not valid YAML: "${tabbed.text}"`);
  const isPullRequestEvent = (event: string) => PULL_REQUEST_EVENTS.some((name) => name === event);
  // `on: pull_request` or `on: [push, pull_request]` run for every pull request.
  if (on.start === on.end) {
    if (on.value.startsWith("{")) throw new Error(`on: uses a flow mapping the reader does not support: ${on.value}`);
    const document: Document = { lines, on };
    return sequenceValue(document, on, "on").some(isPullRequestEvent) ? { kind: "all" } : { kind: "none" };
  }
  if (!isNull(on.value)) throw new Error("on: has both an inline value and nested lines");
  const document: Document = { lines, on };
  if (isSequenceItem(lines[on.start]?.text ?? "")) {
    return sequenceValue(document, on, "on").some(isPullRequestEvent) ? { kind: "all" } : { kind: "none" };
  }
  const events = mappingEntries(lines, on.start, on.end, "on").filter((event) => isPullRequestEvent(event.key));
  if (events.length === 0) return { kind: "none" };
  // Every event is read before deciding, so an unreadable filter on one event
  // is reported even when another runs for every pull request.
  const results = events.map((event) => eventPaths(document, event));
  if (results.some((result) => result.kind === "all")) return { kind: "all" };
  const paths: string[] = [];
  for (const result of results) {
    if (result.kind === "filtered") paths.push(...result.paths.filter((path) => !paths.includes(path)));
  }
  return { kind: "filtered", paths };
}

/** A `uses:` reference `action@ref` of a workflow step or reusable workflow. */
export interface UsesReference {
  /** Everything before the first `@`, such as `actions/checkout`. */
  action: string;
  /** Everything after the first `@`, such as `v6` or a commit SHA. */
  ref: string;
}

// A quoted scalar token, or a plain one up to the `,` / `}` / `]` that ends a
// flow collection entry.
const FLOW_SCALAR = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,{}[\]]*)/;
// A flow mapping key followed by `:`, and the spellings of the key `uses`.
const FLOW_KEY = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"',{}[\]:][^,{}[\]:]*?)\s*:(?=\s|"|'|$)/;
const USES_KEYS = ["uses", "'uses'", '"uses"'];

// The scalar a key `uses` is mapped to: unquoted with the same rules as every
// other scalar this reader decodes (`\/` in a double-quoted scalar is `/`,
// `''` in a single-quoted one is `'`, and a quote inside a plain scalar is
// content), or a reader error rather than a skipped caller.
function usesReference(text: string, references: UsesReference[]): void {
  if (isNull(text)) return;
  const value = unquote(text, "uses");
  const at = value.indexOf("@");
  // `./local` actions and `docker://` images without a tag carry no ref.
  if (at > 0) references.push({ action: value.slice(0, at), ref: value.slice(at + 1) });
}

// Reads the `uses` entries of the flow collections in `text`, which starts a
// flow collection (`{` or `[`) and ends with the line. Quoted scalars are
// skipped whole, so `{uses: …}` inside a string is content.
function flowUses(text: string, references: UsesReference[]): void {
  let quote: string | undefined;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const inside = quote !== undefined;
    const step = nextQuote(text, index, quote);
    quote = step.quote;
    index += step.skip;
    if (inside || quote || (char !== "{" && char !== ",")) continue;
    const rest = text.slice(index + 1).trimStart();
    const key = FLOW_KEY.exec(rest);
    if (!key || !USES_KEYS.includes(key[0].slice(0, -1).trim())) continue;
    const value = rest.slice(key[0].length).trimStart();
    const scalar = FLOW_SCALAR.exec(value)?.[0] ?? "";
    // A quoted scalar followed by more text is invalid YAML.
    if (!/^\s*(?:[,}\]]|$)/.test(value.slice(scalar.length))) throw new Error(`uses has text after its quoted scalar: ${value}`);
    usesReference(scalar.trim(), references);
  }
}

// The quote still open at the end of `text`, and how many flow collections
// are. Only a value that starts with a quote or a flow collection can
// continue on the next line; elsewhere a quote is plain scalar content.
function openScalar(text: string): { quote: string | undefined; open: boolean } {
  if (!/^["'{[]/.test(text)) return { quote: undefined, open: false };
  let quote: string | undefined;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const inside = quote !== undefined;
    const step = nextQuote(text, index, quote);
    quote = step.quote;
    index += step.skip;
    if (inside || quote) continue;
    if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") depth -= 1;
  }
  return { quote, open: quote !== undefined || depth > 0 };
}

// A value read so far: the `uses` scalar, a flow collection, or a quoted
// scalar of another key, which is content.
type Value = { kind: "uses" | "flow" | "content"; text: string };

function readValue(value: Value, references: UsesReference[]): void {
  if (value.kind === "uses") usesReference(value.text, references);
  else if (value.kind === "flow") flowUses(value.text, references);
}

/**
 * Lists the `uses` references of a workflow file with their quotes removed.
 *
 * Only `uses` keys count: of a block mapping (`uses: …`, `- uses: …`,
 * `'uses': …`) or of a flow mapping (`- { uses: … }`), also when the flow
 * mapping spans lines. Comments, quoted strings (also across lines) and block
 * scalars such as a `run: |` script are content, so text that merely contains
 * `uses:` is not a reference. References without `@`, such as a local
 * `./.github/actions/x`, are skipped.
 *
 * @param source - Workflow file contents.
 * @returns The references in file order.
 * @throws Error when a `uses` value is missing from its line, unterminated or
 *   a scalar the reader cannot decode, so an unreadable caller is never
 *   skipped.
 */
export function usesReferences(source: string): UsesReference[] {
  const references: UsesReference[] = [];
  // Lines indented deeper than the key that opened a block scalar belong to
  // that scalar.
  let blockScalarKey: number | undefined;
  // A quoted scalar or flow collection that continues on the next line, and
  // the quote open at the end of the lines read so far.
  let pending: (Value & { quote: string | undefined }) | undefined;
  for (const raw of source.split(/\r?\n/)) {
    if (pending) {
      const line = stripCommentFrom(raw, pending.quote);
      pending.text += `\n${line.text}`;
      const state = openScalar(pending.text);
      pending.quote = state.quote;
      if (!state.open) {
        readValue(pending, references);
        pending = undefined;
      }
      continue;
    }
    const text = stripComment(raw).trimEnd();
    if (text.trim() === "") continue;
    const indent = /^ */.exec(text)?.[0].length ?? 0;
    if (blockScalarKey !== undefined && (indent > blockScalarKey || text[indent] === "\t")) continue;
    blockScalarKey = undefined;
    const content = text.trimStart();
    // Sequence markers (`- `, `- - `) precede the node of the line.
    const marker = /^(?:-(?:\s+|$))*/.exec(content)?.[0] ?? "";
    const node = content.slice(marker.length);
    // `{ uses: … }` is a flow mapping, not a block entry with the key `{ uses`.
    const entry = /^[{[]/.test(node) ? undefined : parseEntry(node);
    const value = entry ? entry.value : node;
    if (entry?.key === "uses" && isNull(value)) throw new Error("uses has no value on its line");
    if (entry?.key !== "uses" && /^[|>]/.test(value)) {
      blockScalarKey = indent + marker.length;
      continue;
    }
    const read: Value = { kind: entry?.key === "uses" ? "uses" : /^[{[]/.test(value) ? "flow" : "content", text: value };
    const state = openScalar(value);
    if (state.open) pending = { ...read, quote: state.quote };
    else readValue(read, references);
  }
  if (pending) throw new Error(`a quoted scalar or flow collection is not closed: ${pending.text.split("\n")[0] ?? ""}`);
  return references;
}
