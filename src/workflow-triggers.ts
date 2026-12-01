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

// Removes a `#` comment that starts the line or follows whitespace outside
// quotes; `#` inside a scalar (`a#b`, `'#'`) is content.
function stripComment(line: string): string {
  let quote: string | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "#" && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
      return line.slice(0, index);
    }
  }
  return line;
}

function logicalLines(source: string): Line[] {
  const lines: Line[] = [];
  for (const raw of source.split(/\r?\n/)) {
    if (/^ *\t/.test(raw)) throw new Error("tab indentation is not valid YAML");
    const text = stripComment(raw).trimEnd();
    if (text.trim() === "") continue;
    const indent = text.length - text.trimStart().length;
    lines.push({ indent, text: text.trimStart() });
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
// sequence written at the key's own indent (`paths:` followed by `- a`).
function nestedEnd(lines: readonly Line[], index: number, limit: number): number {
  const indent = lines[index]?.indent ?? 0;
  let end = index + 1;
  while (end < limit) {
    const line = lines[end];
    if (!line) break;
    if (line.indent > indent) end += 1;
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
  for (const char of inner) {
    if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === "'" || char === '"') {
      quote = char;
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
    return sequenceValue(document, anchorEntry(document, alias[1] ?? "", context), context);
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

// The entry inside the `on:` block whose value starts with `&name`.
function anchorEntry(document: Document, name: string, context: string): Entry {
  const { lines, on } = document;
  for (let index = on.start; index < on.end; index += 1) {
    const line = lines[index];
    const entry = line ? parseEntry(line.text) : undefined;
    if (!entry) continue;
    if (entry.value === `&${name}` || entry.value.startsWith(`&${name} `)) {
      return { ...entry, start: index + 1, end: nestedEnd(lines, index, on.end) };
    }
  }
  throw new Error(`${context} uses alias *${name}, which is not anchored inside on:`);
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
    if (!line || line.indent !== 0) continue;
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
    if (line.indent !== 0) continue;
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
  const paths: string[] = [];
  for (const event of events) {
    const result = eventPaths(document, event);
    if (result.kind === "all") return result;
    if (result.kind === "filtered") paths.push(...result.paths.filter((path) => !paths.includes(path)));
  }
  return { kind: "filtered", paths };
}
