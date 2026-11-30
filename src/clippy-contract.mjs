// Shared clippy `disallowed-methods` contract.
//
// The canonical list lives in `contracts/clippy-disallowed-methods.json`. Each
// entry names the release of the guarded crate (`aster_forge_db`) that ships
// its replacement, so a repository is only required to lint entry points it
// can already replace. The entries are kept in a marked block inside the
// repository's `clippy.toml` `disallowed-methods` array; repository-owned
// entries live in the same array outside the block and are never touched.
//
// Validation is read-only. `scripts/clippy-contract.mjs sync` writes the block.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const BEGIN_MARKER = "# BEGIN aster-automation managed block (sync with scripts/clippy-contract.mjs; do not edit)";
export const END_MARKER = "# END aster-automation managed block";
// TOML spells the key bare or quoted; all three name the same key.
const KEY = String.raw`(?:disallowed-methods|"disallowed-methods"|'disallowed-methods')`;
const KEY_LINE = new RegExp(String.raw`^${KEY}\s*=`);
const ARRAY_START = new RegExp(String.raw`^${KEY}\s*=\s*\[\s*(#.*)?$`);
const ARRAY_END = /^\]\s*(#.*)?$/;
const INDENT = "  ";

export async function loadClippyContract() {
  const source = await readFile(new URL("../contracts/clippy-disallowed-methods.json", import.meta.url), "utf8");
  return validateClippyContract(JSON.parse(source));
}

export function validateClippyContract(contract) {
  if (contract?.version !== 1) throw new Error("clippy contract version must be 1");
  if (typeof contract.crate !== "string" || !/^[a-z0-9_-]+$/.test(contract.crate)) throw new Error("clippy contract crate must be a crate name");
  if (!Array.isArray(contract.entries)) throw new Error("clippy contract entries must be an array");
  const paths = new Set();
  for (const [index, entry] of contract.entries.entries()) {
    for (const key of ["path", "reason", "since"]) {
      if (typeof entry?.[key] !== "string" || entry[key].length === 0) throw new Error(`clippy contract entries[${index}].${key} must be a non-empty string`);
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*(::[A-Za-z_][A-Za-z0-9_]*)+$/.test(entry.path)) throw new Error(`clippy contract entries[${index}].path is not a Rust path`);
    parseVersion(entry.since);
    if (paths.has(entry.path)) throw new Error(`clippy contract lists ${entry.path} twice`);
    paths.add(entry.path);
  }
  return contract;
}

// Semantic version precedence, including pre-release identifiers
// (`0.1.0-alpha.5` < `0.1.0-alpha.6` < `0.1.0`). Build metadata is ignored.
export function parseVersion(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) throw new Error(`invalid version: ${version}`);
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split(".") : [],
  };
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index] ? -1 : 1;
  }
  // A release ranks above any of its pre-releases.
  if (a.pre.length === 0 || b.pre.length === 0) return Math.sign(b.pre.length - a.pre.length);
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    if (index >= a.pre.length) return -1;
    if (index >= b.pre.length) return 1;
    const x = a.pre[index];
    const y = b.pre[index];
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

// The copies of `crate` resolved in Cargo.lock. A package without `source` is
// a member of the repository's own workspace (AsterForge itself): its
// replacements are in the tree, while its locked version may lag until the
// release sync, so it is reported as `local` instead of by version.
export function lockedPackages(lockSource, crate) {
  const packages = [];
  for (const block of lockSource.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const name = /^name\s*=\s*"([^"]+)"\s*$/m.exec(block)?.[1];
    const version = /^version\s*=\s*"([^"]+)"\s*$/m.exec(block)?.[1];
    if (name === crate && version) packages.push({ version, local: !/^source\s*=/m.test(block) });
  }
  return packages;
}

// Registry versions in ascending order. Several can coexist; the contract
// follows the oldest, because only entry points replaceable in every linked
// copy can be disallowed.
export function lockedVersions(lockSource, crate) {
  return lockedPackages(lockSource, crate)
    .filter((entry) => !entry.local)
    .map((entry) => entry.version)
    .sort(compareVersions);
}

// `version` is a registry version, `"local"` for the crate's own workspace
// (every entry applies), or undefined when the crate is not used.
export function requiredEntries(contract, version) {
  if (version === undefined) return [];
  if (version === "local") return contract.entries;
  return contract.entries.filter((entry) => compareVersions(entry.since, version) <= 0);
}

function tomlString(value) {
  return `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
}

export function renderManagedLines(entries) {
  return [
    `${INDENT}${BEGIN_MARKER}`,
    ...entries.map((entry) => `${INDENT}{ path = ${tomlString(entry.path)}, reason = ${tomlString(entry.reason)} },`),
    `${INDENT}${END_MARKER}`,
  ];
}

// Locates the `disallowed-methods` array and the managed block inside it.
// Returns line indexes; `begin`/`end` are -1 when the block is absent.
export function locateManagedBlock(lines) {
  const keyLines = lines.flatMap((line, index) => (KEY_LINE.test(line.trim()) ? [index] : []));
  if (keyLines.length > 1) throw new Error("clippy.toml defines disallowed-methods more than once");
  const arrayStart = lines.findIndex((line) => ARRAY_START.test(line.trim()));
  if (keyLines.length === 1 && arrayStart < 0) {
    throw new Error("clippy.toml disallowed-methods must be a multi-line array opening with `[` on its own line");
  }
  const markerIndexes = (marker) => lines.flatMap((line, index) => (line.trim() === marker ? [index] : []));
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

async function readOptional(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

// Returns `current` (a clippy.toml text, or undefined when the file does not
// exist) with the managed block holding exactly `entries`. Everything outside
// the block is preserved byte for byte.
export function renderClippyContent(current, entries) {
  const managed = renderManagedLines(entries);
  const newline = current?.includes("\r\n") ? "\r\n" : "\n";
  const lines = current === undefined ? [] : current.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const { arrayStart, begin, end } = locateManagedBlock(lines);
  let next;
  if (begin >= 0) {
    next = [...lines.slice(0, begin), ...managed, ...lines.slice(end + 1)];
  } else if (entries.length === 0) {
    next = lines;
  } else if (arrayStart >= 0) {
    next = [...lines.slice(0, arrayStart + 1), ...managed, ...lines.slice(arrayStart + 1)];
  } else {
    next = [...lines, ...(lines.length > 0 ? [""] : []), "disallowed-methods = [", ...managed, "]"];
  }
  if (next.length === 0) return current === undefined ? undefined : "";
  return `${next.join(newline)}${newline}`;
}

// Computes the expected file for a repository checkout and compares it with
// the current one.
export async function planClippyContract({ workspace, path = "clippy.toml", contract }) {
  contract ??= await loadClippyContract();
  const lock = await readOptional(join(workspace, "Cargo.lock"));
  const packages = lock === undefined ? [] : lockedPackages(lock, contract.crate);
  const versions = lockedVersions(lock ?? "", contract.crate);
  const version = packages.some((entry) => entry.local) ? "local" : versions[0];
  const entries = requiredEntries(contract, version);
  const current = await readOptional(join(workspace, path));
  const content = renderClippyContent(current, entries);
  return {
    crate: contract.crate,
    lockedVersions: versions,
    contractVersion: version,
    entries,
    required: entries.length,
    path,
    current,
    content,
    inSync: current === content,
  };
}

export async function validateClippyContractFile(options) {
  const plan = await planClippyContract(options);
  if (!plan.inSync) {
    const scope = plan.contractVersion === undefined
      ? `no ${plan.crate} in Cargo.lock`
      : plan.contractVersion === "local" ? `${plan.crate} workspace member` : `${plan.crate} ${plan.contractVersion}`;
    throw new Error(
      `${plan.path} managed disallowed-methods block is out of sync (${scope}, ${plan.required} required entries); ` +
      "run `node scripts/clippy-contract.mjs sync <repository>` with the pinned aster-automation revision",
    );
  }
  return { outcome: "validated_clippy_contract", crate: plan.crate, version: plan.contractVersion ?? null, required: plan.required };
}
