/**
 * Shared clippy `disallowed-methods` contract.
 *
 * The canonical list lives in `contracts/clippy-disallowed-methods.json`. Each
 * entry names its gate crate (the top-level `crate`, `aster_forge_db`, unless
 * the entry sets its own) and the release of that crate that ships its
 * replacement, so a repository is only required to lint entry points it can
 * already replace. The entries are kept in a marked block inside the
 * repository's `clippy.toml` `disallowed-methods` array; repository-owned
 * entries live in the same array outside the block and are never touched.
 *
 * Validation is read-only. `scripts/clippy-contract.ts sync` writes the block.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { isTomlTable, parseToml, type TomlTable } from "./cargo-manifest.ts";
import { field, isUnknownArray, optionalField } from "./decode.ts";

/**
 * First line of the managed block. Consuming repositories carry this exact
 * text in their clippy.toml, so it is part of the contract and keeps naming
 * the original `.mjs` script: changing it would mark every synchronized
 * repository as out of sync.
 */
export const BEGIN_MARKER = "# BEGIN aster-automation managed block (sync with scripts/clippy-contract.mjs; do not edit)";
/** Last line of the managed block. */
export const END_MARKER = "# END aster-automation managed block";
// The line that opens the array, which the writer edits after; TOML spells
// the key bare or quoted, and all three name the same key.
const KEY = String.raw`(?:disallowed-methods|"disallowed-methods"|'disallowed-methods')`;
const ARRAY_START = new RegExp(String.raw`^${KEY}\s*=\s*\[\s*(#.*)?$`);
const ARRAY_END = /^\]\s*(#.*)?$/;
const INDENT = "  ";

/**
 * Reads and validates the contract shipped with this revision of the action.
 *
 * @throws Error when the bundled contract is invalid.
 */
export async function loadClippyContract(): Promise<ClippyContract> {
  const source = await readFile(new URL("../contracts/clippy-disallowed-methods.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(source);
  return validateClippyContract(parsed);
}

function nonEmptyString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${path} must be a non-empty string`);
  return value;
}

function crateName(value: unknown, path: string): string {
  if (typeof value !== "string" || !/^[a-z0-9_-]+$/.test(value)) throw new Error(`${path} must be a crate name`);
  return value;
}

// An entry with its gate crate resolved: its own `crate`, else `fallback`.
function contractEntry(value: unknown, path: string, fallback: string) {
  // Fully qualified Rust path of the disallowed method.
  field(value, "path", `${path}.path`, nonEmptyString);
  // Why it is disallowed and which AsterForge primitive replaces it.
  field(value, "reason", `${path}.reason`, nonEmptyString);
  // First release of the gate crate that ships the replacement.
  field(value, "since", `${path}.since`, nonEmptyString);
  // The gate crate, when it is not the contract's top-level crate.
  optionalField(value, "crate", `${path}.crate`, crateName);
  if (!/^[A-Za-z_][A-Za-z0-9_]*(::[A-Za-z_][A-Za-z0-9_]*)+$/.test(value.path)) throw new Error(`${path}.path is not a Rust path`);
  parseVersion(value.since);
  return { path: value.path, reason: value.reason, since: value.since, crate: value.crate ?? fallback };
}

/**
 * Validates a clippy contract.
 *
 * @param contract - Parsed JSON.
 * @returns The contract, with every entry's gate `crate` resolved.
 * @throws Error naming the first invalid field, an invalid `since` version or
 *   a path listed twice.
 */
export function validateClippyContract(contract: unknown) {
  field(contract, "version", "version", (value: unknown): 1 => {
    if (value !== 1) throw new Error("clippy contract version must be 1");
    return value;
  });
  field(contract, "crate", "crate", (value: unknown): string => crateName(value, "clippy contract crate"));
  field(contract, "entries", "entries", (value: unknown): unknown[] => {
    if (!isUnknownArray(value)) throw new Error("clippy contract entries must be an array");
    return value;
  });
  // Each entry, including its duplicate check, is validated before the next,
  // so the first invalid entry is the one reported.
  const paths = new Set<string>();
  const entries = contract.entries.map((item, index) => {
    const entry = contractEntry(item, `clippy contract entries[${index}]`, contract.crate);
    if (paths.has(entry.path)) throw new Error(`clippy contract lists ${entry.path} twice`);
    paths.add(entry.path);
    return entry;
  });
  return { version: contract.version, crate: contract.crate, entries };
}

/**
 * The shared clippy contract: the default gate `crate` and its
 * disallowed-method `entries`, each with the `path`, the `reason` shown by
 * clippy, its gate `crate` and the `since` release of that crate that ships
 * the replacement.
 */
export type ClippyContract = ReturnType<typeof validateClippyContract>;

/** One disallowed method of the {@link ClippyContract}. */
export type ClippyContractEntry = ClippyContract["entries"][number];

/** A parsed semantic version. */
export interface ParsedVersion {
  /** Major, minor and patch. */
  core: readonly [number, number, number];
  /** Pre-release identifiers; empty for a release. */
  pre: readonly string[];
}

/**
 * Parses a semantic version. Build metadata is accepted and ignored.
 *
 * @throws Error `invalid version: ...` for anything else.
 */
export function parseVersion(version: string): ParsedVersion {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) throw new Error(`invalid version: ${version}`);
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split(".") : [],
  };
}

/**
 * Semantic version precedence, including pre-release identifiers
 * (`0.1.0-alpha.5` < `0.1.0-alpha.6` < `0.1.0`). Build metadata is ignored.
 *
 * @returns -1, 0 or 1.
 * @throws Error when either version is invalid.
 */
export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (const index of [0, 1, 2] as const) {
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index] ? -1 : 1;
  }
  // A release ranks above any of its pre-releases.
  if (a.pre.length === 0 || b.pre.length === 0) return Math.sign(b.pre.length - a.pre.length);
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    if (index >= a.pre.length) return -1;
    if (index >= b.pre.length) return 1;
    // Both indexes are in range here.
    const x = a.pre[index] ?? "";
    const y = b.pre[index] ?? "";
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
    } else if (xNumeric !== yNumeric) {
      // Numeric identifiers rank below alphanumeric ones.
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** One copy of a crate resolved in Cargo.lock. */
export interface LockedPackage {
  version: string;
  /** True for a workspace member or path dependency (no `source`). */
  local: boolean;
  /** True for a copy resolved from a registry (`registry+` or `sparse+` source), not git or a path. */
  registry: boolean;
  /** True for a copy resolved from a git dependency (`git+` source). */
  git: boolean;
  /** The `source` value, such as `registry+https://...`; undefined for a workspace member or path dependency. */
  source: string | undefined;
}

/**
 * The packages a Cargo.lock resolves, by name; a name has one copy per
 * version and source. Only a registry copy is a published release. A copy
 * without `source` (a workspace member, as in AsterForge, or a path
 * dependency) and a git copy are source checkouts: their replacements are in
 * the tree, while their manifest version may lag until the release sync, so
 * they are not gated by a release version.
 *
 * @param text - Cargo.lock text.
 * @param label - How errors name the file; defaults to `Cargo.lock`.
 * @throws Error from {@link parseToml} when the file is not valid TOML, or
 *   naming the entry when a `[[package]]` lacks a string name or version.
 */
export function readLockfile(text: string, label = "Cargo.lock"): Map<string, LockedPackage[]> {
  const entries = parseToml(text, label)["package"] ?? [];
  if (!Array.isArray(entries)) throw new Error(`${label} package is not an array of [[package]] tables`);
  const packages = new Map<string, LockedPackage[]>();
  for (const [index, entry] of entries.entries()) {
    const name = isTomlTable(entry) ? entry["name"] : undefined;
    const version = isTomlTable(entry) ? entry["version"] : undefined;
    const source = isTomlTable(entry) ? entry["source"] : undefined;
    if (typeof name !== "string" || typeof version !== "string" || (source !== undefined && typeof source !== "string")) {
      throw new Error(`${label} [[package]] ${index + 1} needs a string name and version, and a string source if any`);
    }
    const copies = packages.get(name) ?? [];
    copies.push({
      version,
      local: source === undefined,
      registry: /^(?:registry|sparse)\+/.test(source ?? ""),
      git: source?.startsWith("git+") ?? false,
      source,
    });
    packages.set(name, copies);
  }
  return packages;
}

/**
 * The shortest package ID spec Cargo resolves to exactly this copy. Every
 * copy of the name counts, git and path ones included: a bare name is only
 * unambiguous for a single copy, `name@version` only when no other copy has
 * that version, and otherwise the source must be named as well (a path copy
 * has no source in Cargo.lock and keeps `name@version`).
 */
export function packageSpec(name: string, copy: LockedPackage, all: readonly LockedPackage[]): string {
  if (all.length === 1) return name;
  if (copy.source === undefined || all.filter((entry) => entry.version === copy.version).length === 1) return `${name}@${copy.version}`;
  return `${copy.source}#${name}@${copy.version}`;
}

/**
 * The versions of the registry copies, in ascending order.
 * Several can coexist; the
 * contract follows the oldest, because only entry points replaceable in every
 * linked registry copy can be disallowed. A workspace, path or git copy is a
 * source checkout rather than a release and is left out.
 */
export function lockedVersions(copies: readonly LockedPackage[]): string[] {
  return copies
    .filter((entry) => entry.registry)
    .map((entry) => entry.version)
    .sort(compareVersions);
}

/** How a repository locks one gate crate of the contract. */
export interface ClippyGate {
  crate: string;
  /** Registry versions of the crate in Cargo.lock, ascending. */
  lockedVersions: string[];
  /**
   * The version its entries follow: the oldest registry version, `local` for
   * a workspace member or path dependency, `git` for a git dependency (both
   * are source checkouts whose manifest version may lag the release that adds
   * an entry, so every entry applies), or undefined when the crate is not in
   * Cargo.lock (no entry applies).
   */
  version: string | undefined;
}

/** True for a gate whose copy is a source checkout rather than a release; every entry applies. */
export function sourceGate(gate: Pick<ClippyGate, "version">): boolean {
  return gate.version === "local" || gate.version === "git";
}

/**
 * The gate crates of the contract, the top-level `crate` first and then in
 * the order entries name them, each with how `packages` locks it.
 *
 * @param packages - The packages of the repository's Cargo.lock, from
 *   {@link readLockfile}; empty without a Cargo.lock.
 */
export function contractGates(contract: ClippyContract, packages: ReadonlyMap<string, readonly LockedPackage[]>): ClippyGate[] {
  const crates = [...new Set([contract.crate, ...contract.entries.map((entry) => entry.crate)])];
  return crates.map((crate) => {
    const copies = packages.get(crate) ?? [];
    const versions = lockedVersions(copies);
    const source = copies.some((entry) => entry.local) ? "local" : copies.some((entry) => entry.git) ? "git" : versions[0];
    return { crate, lockedVersions: versions, version: source };
  });
}

/**
 * The entries a repository must carry: each entry whose gate crate is a
 * workspace, path or git copy, or whose oldest registry copy is locked at or
 * above the entry's `since`.
 *
 * @param contract - The contract.
 * @param gates - How the repository locks the gate crates, from {@link contractGates}.
 */
export function requiredEntries(contract: ClippyContract, gates: readonly ClippyGate[]): ClippyContractEntry[] {
  return contract.entries.filter((entry) => {
    const version = gates.find((gate) => gate.crate === entry.crate)?.version;
    return sourceGate({ version }) || (version !== undefined && compareVersions(entry.since, version) <= 0);
  });
}

/** Root crate names every Rust crate can refer to without a Cargo.lock package. */
const ALWAYS_PRESENT_ROOTS = new Set(["std", "core", "alloc"]);

/** A Cargo package name in the form a Rust path spells it: `sea-orm` → `sea_orm`. */
function pathCrateName(packageName: string): string {
  return packageName.replaceAll("-", "_");
}

/** The crate a disallowed path starts in; the first `::` segment, `-` normalised. */
export function rootCrate(path: string): string {
  return pathCrateName(path.split("::")[0] ?? "");
}

/** Entries a repository can resolve, and those whose root crate it cannot. */
export interface ResolvedEntries {
  /** The entries whose root crate is in Cargo.lock or always present. */
  entries: ClippyContractEntry[];
  /** The entries whose root crate is neither; Clippy would warn about the path. */
  dropped: ClippyContractEntry[];
}

/**
 * Splits `entries` into the ones the target can resolve and the ones it
 * cannot. A path whose root crate is `std`, `core` or `alloc`, or a package
 * of `packages` (the target's Cargo.lock, compared after `-` → `_`), is kept.
 * Clippy warns about every disallowed path whose crate is loaded in the
 * dependency graph but cannot be named from a linted crate, so an entry
 * whose root crate the lock does not hold is omitted instead.
 *
 * @param entries - Entries required by their gate crates.
 * @param packages - The packages of the target's Cargo.lock, from
 *   {@link readLockfile}; empty without a Cargo.lock.
 */
export function resolveEntries(
  entries: readonly ClippyContractEntry[],
  packages: ReadonlyMap<string, readonly LockedPackage[]>,
): ResolvedEntries {
  const present = new Set<string>(ALWAYS_PRESENT_ROOTS);
  for (const packageName of packages.keys()) present.add(pathCrateName(packageName));
  return {
    entries: entries.filter((entry) => present.has(rootCrate(entry.path))),
    dropped: entries.filter((entry) => !present.has(rootCrate(entry.path))),
  };
}

/**
 * Describes the gates for messages: `aster_forge_db 0.1.0-alpha.6`,
 * `aster_forge_db workspace member`, `aster_forge_db git dependency` or
 * `no aster_forge_db in Cargo.lock`, joined by commas.
 *
 * @param code - Formats crate and file names as Markdown code.
 */
export function describeGates(gates: readonly ClippyGate[], code = false): string {
  const name = (text: string) => (code ? `\`${text}\`` : text);
  return gates.map((gate) => {
    if (gate.version === undefined) return `no ${name(gate.crate)} in ${name("Cargo.lock")}`;
    if (gate.version === "local") return `the ${name(gate.crate)} workspace member`;
    if (gate.version === "git") return `the ${name(gate.crate)} git dependency`;
    return `${name(gate.crate)} ${gate.version}`;
  }).join(", ");
}

function tomlString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
}

/** The managed block lines, markers included, for `entries` in contract order. */
export function renderManagedLines(entries: readonly Pick<ClippyContractEntry, "path" | "reason">[]): string[] {
  return [
    `${INDENT}${BEGIN_MARKER}`,
    ...entries.map((entry) => `${INDENT}{ path = ${tomlString(entry.path)}, reason = ${tomlString(entry.reason)} },`),
    `${INDENT}${END_MARKER}`,
  ];
}

/** Line indexes of the `disallowed-methods` array and of the managed block; -1 when absent. */
export interface ManagedBlockLocation {
  arrayStart: number;
  arrayEnd: number;
  begin: number;
  end: number;
}

/**
 * Locates the `disallowed-methods` array and the managed block inside it.
 * The parser decides whether the key exists; the lines only say where the
 * writer edits.
 *
 * @param lines - clippy.toml lines without line terminators.
 * @param declared - Whether the parsed file sets the top-level key.
 * @returns Line indexes; `begin` and `end` are -1 when the block is absent,
 *   and all four are -1 when the array is absent.
 * @throws Error when the array does not open and close on lines of its own,
 *   an opening line is not the top-level key, or the markers are duplicated,
 *   unterminated or outside the array.
 */
export function locateManagedBlock(lines: readonly string[], declared: boolean): ManagedBlockLocation {
  const starts = lines.flatMap((line, index) => (ARRAY_START.test(line.trim()) ? [index] : []));
  if (declared && starts.length === 0) {
    throw new Error("clippy.toml disallowed-methods must be a multi-line array opening with `[` on its own line");
  }
  if (starts.length > (declared ? 1 : 0)) {
    throw new Error("clippy.toml has a `disallowed-methods = [` line that TOML does not read as the top-level key (it is inside a string or a table)");
  }
  const arrayStart = starts[0] ?? -1;
  const markerIndexes = (marker: string): number[] => lines.flatMap((line, index) => (line.trim() === marker ? [index] : []));
  const begins = markerIndexes(BEGIN_MARKER);
  const ends = markerIndexes(END_MARKER);
  if (begins.length > 1 || ends.length > 1) throw new Error("clippy.toml contains more than one managed block");
  if (begins.length !== ends.length) throw new Error("clippy.toml has an unterminated managed block");
  if (arrayStart < 0) {
    if (begins.length > 0) throw new Error("the managed block must be inside the disallowed-methods array");
    return { arrayStart: -1, arrayEnd: -1, begin: -1, end: -1 };
  }
  const arrayEnd = lines.findIndex((line, index) => index > arrayStart && ARRAY_END.test(line.trim()));
  if (arrayEnd < 0) throw new Error("clippy.toml disallowed-methods array must close with `]` on its own line");
  const [begin = -1] = begins;
  const [end = -1] = ends;
  if (begin >= 0 && !(arrayStart < begin && begin < end && end < arrayEnd)) {
    throw new Error("the managed block must be inside the disallowed-methods array");
  }
  return { arrayStart, arrayEnd, begin, end };
}

/** A file's text, or undefined when it does not exist (no Cargo.lock, no clippy.toml yet). */
export async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Returns `current` with the managed block holding exactly `entries`.
 * Everything outside the block is preserved byte for byte, including the
 * line terminator style.
 *
 * @param current - clippy.toml text, or undefined when the file does not exist.
 * @param entries - The entries the block must hold.
 * @returns The new text, or undefined when no file is needed (no file and no entries).
 * @throws Error when `current` is not valid TOML or its `disallowed-methods`
 *   is not an array, from {@link locateManagedBlock} for a file it cannot
 *   edit safely, or when the edited file would not read as the same file
 *   with exactly the managed entries added to its top-level array.
 */
export function renderClippyContent(current: string | undefined, entries: readonly Pick<ClippyContractEntry, "path" | "reason">[]): string | undefined {
  const managed = renderManagedLines(entries);
  const newline = current?.includes("\r\n") ? "\r\n" : "\n";
  const lines = current === undefined ? [] : current.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const declared = current === undefined ? undefined : parseToml(current, "clippy.toml")["disallowed-methods"];
  if (declared !== undefined && !Array.isArray(declared)) throw new Error("clippy.toml disallowed-methods must be an array");
  const { arrayStart, begin, end } = locateManagedBlock(lines, declared !== undefined);
  // The managed lines go between `before` and `after`.
  let before: string[];
  let after: string[];
  if (begin >= 0) {
    [before, after] = [lines.slice(0, begin), lines.slice(end + 1)];
  } else if (entries.length === 0) {
    if (lines.length === 0) return current === undefined ? undefined : "";
    return `${lines.join(newline)}${newline}`;
  } else if (arrayStart >= 0) {
    [before, after] = [lines.slice(0, arrayStart + 1), lines.slice(arrayStart + 1)];
  } else {
    [before, after] = [[...lines, ...(lines.length > 0 ? [""] : []), "disallowed-methods = ["], ["]"]];
  }
  const content = `${[...before, ...managed, ...after].join(newline)}${newline}`;
  // The block is placed by its lines, so read the result back against the
  // file without the block: it must add exactly the managed entries,
  // contiguously, to the top-level array and change nothing else, which a
  // block placed in a string or another table would.
  const written = parseToml(content, "the synchronized clippy.toml");
  const owned = parseToml(`${[...before, ...after].join(newline)}${newline}`, "clippy.toml without the managed block");
  if (!addsOnlyManagedEntries(written, owned, entries)) {
    throw new Error("clippy.toml cannot be synchronized safely: the managed block would not be read as entries of the top-level disallowed-methods array");
  }
  return content;
}

// Compares parsed TOML by value; integers are bigint, which JSON cannot hold.
function sameToml(left: unknown, right: unknown): boolean {
  const text = (value: unknown) => JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? `${item}n` : item));
  return text(left) === text(right);
}

function addsOnlyManagedEntries(written: TomlTable, owned: TomlTable, entries: readonly Pick<ClippyContractEntry, "path" | "reason">[]): boolean {
  const { "disallowed-methods": array = [], ...writtenRest } = written;
  const { "disallowed-methods": ownedArray = [], ...ownedRest } = owned;
  if (!Array.isArray(array) || !Array.isArray(ownedArray) || !sameToml(writtenRest, ownedRest)) return false;
  const managed = entries.map(({ path, reason }) => ({ path, reason }));
  for (let at = 0; at + managed.length <= array.length; at += 1) {
    if (sameToml(array.slice(at, at + managed.length), managed) && sameToml([...array.slice(0, at), ...array.slice(at + managed.length)], ownedArray)) return true;
  }
  return false;
}

/** Options for {@link planClippyContract}. */
export interface ClippyPlanOptions {
  /** Repository checkout. */
  workspace: string;
  /** Repository-relative clippy.toml path; defaults to `clippy.toml`. */
  path?: string | undefined;
  /** Contract to apply; defaults to the one bundled with this revision. */
  contract?: ClippyContract | undefined;
}

/** The expected clippy.toml for a checkout, compared with the current one. */
export interface ClippyPlan {
  /** How Cargo.lock locks each gate crate of the contract. */
  gates: ClippyGate[];
  entries: ClippyContractEntry[];
  /** Entries dropped because their root crate is not in Cargo.lock. */
  dropped: ClippyContractEntry[];
  /** Number of required entries. */
  required: number;
  path: string;
  /** Current file text, or undefined when it does not exist. */
  current: string | undefined;
  /** Expected file text, or undefined when no file is needed. */
  content: string | undefined;
  inSync: boolean;
}

/**
 * Computes the expected clippy.toml for a repository checkout and compares it
 * with the current one.
 *
 * @throws Error when a file cannot be read or edited safely, or the bundled contract is invalid.
 */
export async function planClippyContract({ workspace, path = "clippy.toml", contract }: ClippyPlanOptions): Promise<ClippyPlan> {
  contract ??= await loadClippyContract();
  const lock = await readOptional(join(workspace, "Cargo.lock"));
  const packages = lock === undefined ? new Map() : readLockfile(lock);
  const gates = contractGates(contract, packages);
  const { entries, dropped } = resolveEntries(requiredEntries(contract, gates), packages);
  const current = await readOptional(join(workspace, path));
  const content = renderClippyContent(current, entries);
  return {
    gates,
    entries,
    dropped,
    required: entries.length,
    path,
    current,
    content,
    inSync: current === content,
  };
}

/** Result of a successful clippy contract check. */
export interface ClippyValidation {
  outcome: "validated_clippy_contract";
  /** Each gate crate and the version its entries follow, `local`, or null when the crate is unused. */
  gates: { crate: string; version: string | null }[];
  required: number;
}

/** The gates of a plan as reported in results. */
export function reportedGates(gates: readonly ClippyGate[]): ClippyValidation["gates"] {
  return gates.map((gate) => ({ crate: gate.crate, version: gate.version ?? null }));
}

/**
 * Requires the checkout's managed block to match the contract.
 *
 * @throws Error naming the scope and the sync command when it is out of sync,
 *   or when the files cannot be read or parsed.
 */
export async function validateClippyContractFile(options: ClippyPlanOptions): Promise<ClippyValidation> {
  const plan = await planClippyContract(options);
  if (!plan.inSync) {
    throw new Error(
      `${plan.path} managed disallowed-methods block is out of sync (${describeGates(plan.gates)}, ${plan.required} required entries); ` +
      "run `node scripts/clippy-contract.ts sync <repository>` with the pinned aster-automation revision",
    );
  }
  return { outcome: "validated_clippy_contract", gates: reportedGates(plan.gates), required: plan.required };
}
