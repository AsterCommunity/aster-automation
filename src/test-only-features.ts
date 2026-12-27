/**
 * Test-only feature guard: fails when a crate feature that exists only for
 * tests is enabled in a shipping build.
 *
 * The canonical list lives in `contracts/test-only-features.json`. Each entry
 * names a crate, its test-only features and the first release of the crate in
 * which they are test-only (`since`). Products enable such features only in
 * `[dev-dependencies]`: with Cargo resolver 2 or later, dev-dependency
 * features do not unify into non-test builds. A workspace member that enables
 * one in normal `[dependencies]` (directly, through another member, or
 * through a feature that implies it) compiles it into the release binary.
 *
 * Cargo resolves the features, not this module. For every locked copy of a
 * listed crate that the contract applies to, `cargo tree` prints the inverted
 * feature graph of the selected workspace members with normal edges only,
 * every feature of every selected member and every target platform. Each
 * path from a listed feature to a root of that graph is an activation: the
 * root is the member (or member feature) a shipping build starts from.
 * Listed features selected on the command line are not activations: they
 * occur in AsterForge's own workspace, whose tests build with them, and a
 * test-only feature may enable another one. The search continues past them
 * to whatever shipping feature enables them, the listed crate's own included.
 */

import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";

import { compareVersions, packageSpec, parseVersion, readLockfile } from "./clippy-contract.ts";
import { isTomlTable, parseToml, type TomlTable, type TomlValue } from "./cargo-manifest.ts";
import { arrayOf, field, isUnknownArray, string } from "./decode.ts";

/** README section describing the rule; included in every report. */
export const TEST_ONLY_FEATURES_RULE_URL = "https://github.com/AsterCommunity/aster-automation/blob/main/README.md#test-only-feature-guard";

// ---------------------------------------------------------------------------
// Contract

function crateName(value: unknown, path: string): string {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(value)) throw new Error(`${path} must be a crate name`);
  return value;
}

function featureNames(value: unknown, path: string): string[] {
  if (!isUnknownArray(value) || value.length === 0) throw new Error(`${path} must be a non-empty array`);
  return value.map((item, index) => {
    if (typeof item !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_+.-]*$/.test(item)) throw new Error(`${path}[${index}] must be a feature name`);
    return item;
  });
}

function versionString(value: unknown, path: string): string {
  if (typeof value !== "string") throw new Error(`${path} must be a version`);
  parseVersion(value);
  return value;
}

function contractEntry(value: unknown, path: string) {
  field(value, "crate", `${path}.crate`, crateName);
  // Features that turn on test-only code or dependencies.
  field(value, "features", `${path}.features`, featureNames);
  // First release of the crate in which the features are test-only.
  field(value, "since", `${path}.since`, versionString);
  return value;
}

/**
 * Validates a test-only feature contract.
 *
 * @param contract - Parsed JSON.
 * @returns The same object, typed as {@link TestOnlyFeatureContract}.
 * @throws Error naming the first invalid field, an invalid `since` version or
 *   a feature of a crate listed twice.
 */
export function validateTestOnlyFeatureContract(contract: unknown) {
  field(contract, "version", "version", (value: unknown): 1 => {
    if (value !== 1) throw new Error("test-only feature contract version must be 1");
    return value;
  });
  const seen = new Set<string>();
  field(contract, "entries", "entries", (value: unknown) => {
    if (!isUnknownArray(value)) throw new Error("test-only feature contract entries must be an array");
    return value.map((item, index) => {
      const entry = contractEntry(item, `test-only feature contract entries[${index}]`);
      for (const feature of entry.features) {
        const key = `${entry.crate}/${feature}`;
        if (seen.has(key)) throw new Error(`test-only feature contract lists ${key} twice`);
        seen.add(key);
      }
      return entry;
    });
  });
  return contract;
}

/** The test-only feature contract: `entries` of `crate`, `features` and `since`. */
export type TestOnlyFeatureContract = ReturnType<typeof validateTestOnlyFeatureContract>;

/** One entry of the {@link TestOnlyFeatureContract}. */
export type TestOnlyFeatureEntry = TestOnlyFeatureContract["entries"][number];

/**
 * Reads and validates the contract shipped with this revision of the action.
 *
 * @throws Error when the bundled contract is invalid.
 */
export async function loadTestOnlyFeatureContract(): Promise<TestOnlyFeatureContract> {
  const source = await readFile(new URL("../contracts/test-only-features.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(source);
  return validateTestOnlyFeatureContract(parsed);
}

// ---------------------------------------------------------------------------
// Workspace facts

/**
 * The feature resolver a workspace uses, read from its root manifest: the
 * `resolver` of `[workspace]`, else of `[package]`, else implied by the root
 * package's edition (inherited from `[workspace.package]` when it says
 * `workspace = true`). A virtual workspace without `resolver` uses 1.
 *
 * @param manifest - Root Cargo.toml text.
 * @returns 1, 2 or 3.
 * @throws Error from {@link parseToml} when the manifest is not valid TOML.
 */
export function effectiveResolver(manifest: string): number {
  const root = parseToml(manifest, "Cargo.toml");
  const table = (value: TomlValue | undefined): TomlTable => (isTomlTable(value) ? value : {});
  const string = (value: TomlValue | undefined): string | undefined => (typeof value === "string" ? value : undefined);
  const workspace = table(root["workspace"]);
  const pkg = root["package"];
  const declared = string(workspace["resolver"]) ?? string(table(pkg)["resolver"]);
  if (declared !== undefined) return Number(declared);
  if (pkg === undefined) return 1;
  const edition = table(pkg)["edition"];
  const inherited = isTomlTable(edition) && edition["workspace"] === true;
  const effective = string(inherited ? table(workspace["package"])["edition"] : edition);
  if (effective === undefined || Number(effective) < 2021) return 1;
  return Number(effective) >= 2024 ? 3 : 2;
}

interface WorkspaceMetadata {
  root: string;
  members: string[];
}

function cargoFailure(args: readonly string[], status: number | null, stderr: string): Error {
  return new Error(`cargo ${args[0] ?? ""} failed${status === null ? "" : ` (exit ${status})`}: ${stderr.trim() || "no output"}`);
}

function runCargo(cargo: string, cwd: string, args: readonly string[]): string {
  const result = spawnSync(cargo, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, CARGO_TERM_COLOR: "never" },
  });
  if (result.error) {
    if ("code" in result.error && result.error.code === "ENOENT") {
      throw new Error(`the test-only feature guard needs cargo: install a Rust toolchain before this step (${cargo} not found)`);
    }
    throw new Error(`unable to run cargo: ${result.error.message}`);
  }
  if (result.status !== 0) throw cargoFailure(args, result.status, result.stderr);
  return result.stdout;
}

function workspaceMetadata(cargo: string, manifestPath: string): WorkspaceMetadata {
  const parsed: unknown = JSON.parse(runCargo(cargo, dirname(manifestPath), ["metadata", "--manifest-path", manifestPath, "--no-deps", "--format-version", "1"]));
  field(parsed, "workspace_root", "cargo metadata workspace_root", string);
  field(parsed, "packages", "cargo metadata packages", arrayOf((value, path) => {
    field(value, "name", `${path}.name`, string);
    return value;
  }));
  // Without dependencies, `packages` holds exactly the workspace members.
  return { root: parsed.workspace_root, members: parsed.packages.map((member) => member.name) };
}

// ---------------------------------------------------------------------------
// cargo tree output

/** A node of `cargo tree --edges features` output. */
export interface FeatureTreeNode {
  /** The label without the `(*)` and `(command-line)` markers; identifies the node. */
  id: string;
  /** Package name. */
  crate: string;
  /** The feature, or undefined for a package node. */
  feature: string | undefined;
  /** `name vVERSION` for a package, `name/feature` for a feature. */
  display: string;
  /** True for a feature selected on the command line (a root). */
  commandLine: boolean;
}

/** An inverted feature graph: each node with the nodes that depend on or enable it. */
export interface FeatureTree {
  nodes: Map<string, FeatureTreeNode>;
  /** Node id to the ids of its dependents (one level further from the inverted root). */
  dependents: Map<string, Set<string>>;
}

function treeNode(label: string): FeatureTreeNode {
  let text = label.replace(/ \(\*\)$/, "");
  const commandLine = / \(command-line\)$/.test(text);
  text = text.replace(/ \(command-line\)$/, "");
  const feature = /^(\S+) feature "([^"]*)"$/.exec(text);
  if (feature) {
    const [, crate = "", name = ""] = feature;
    return { id: text, crate, feature: name, display: `${crate}/${name}`, commandLine };
  }
  const pkg = /^(\S+) (v\S+)/.exec(text);
  if (!pkg) throw new Error(`unexpected cargo tree line: ${label}`);
  const [, crate = "", version = ""] = pkg;
  return { id: text, crate, feature: undefined, display: `${crate} ${version}`, commandLine };
}

/**
 * Parses `cargo tree --invert ... --prefix depth` output. A node printed with
 * `(*)` was expanded earlier, so the union of all printed edges is the graph.
 *
 * @throws Error for a line that is not a depth-prefixed node.
 */
export function parseFeatureTree(output: string): FeatureTree {
  const nodes = new Map<string, FeatureTreeNode>();
  const dependents = new Map<string, Set<string>>();
  const stack: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const match = /^(\d+)(.+)$/.exec(line);
    if (!match) throw new Error(`unexpected cargo tree line: ${line}`);
    const depth = Number(match[1]);
    if (depth > stack.length) throw new Error(`unexpected cargo tree depth: ${line}`);
    const node = treeNode(match[2] ?? "");
    const known = nodes.get(node.id);
    nodes.set(node.id, { ...node, commandLine: node.commandLine || (known?.commandLine ?? false) });
    stack.length = depth;
    const parent = stack.at(-1);
    if (parent !== undefined) {
      const set = dependents.get(parent) ?? new Set<string>();
      set.add(node.id);
      dependents.set(parent, set);
    }
    stack.push(node.id);
  }
  return { nodes, dependents };
}

/** A workspace member whose shipping build enables a test-only feature. */
export interface TestOnlyFeatureActivation {
  crate: string;
  version: string;
  feature: string;
  /** The workspace member the path starts from. */
  member: string;
  /** From the member to the feature, such as `app/default`, `app v0.1.0`, ..., `aster_forge_db/test-support`. */
  path: string[];
}

/**
 * The activations of `feature` of `crate` in an inverted feature graph: the
 * shortest path from each root that reaches the feature, one per member.
 * The feature itself and the roots in `testOnly` (`crate/feature`, the
 * listed features) are not activations: a test-only feature may enable
 * another one, as `aster_forge_db/database-container-tests` enables
 * `aster_forge_db/test-support` and AsterForge's `aster_forge_auth/test-support`
 * enables `aster_forge_db/test-support`. The search continues past such a
 * root, so a shipping feature that enables it, the crate's own included, is
 * still reported.
 */
export function featureActivations(
  tree: FeatureTree,
  crate: string,
  version: string,
  feature: string,
  testOnly: ReadonlySet<string> = new Set(),
): TestOnlyFeatureActivation[] {
  const start = `${crate} feature "${feature}"`;
  if (!tree.nodes.has(start)) return [];
  // Breadth-first, so the first path to each root is a shortest one.
  const previous = new Map<string, string | undefined>([[start, undefined]]);
  const queue = [start];
  const byMember = new Map<string, TestOnlyFeatureActivation>();
  for (let index = 0; index < queue.length; index += 1) {
    const id = queue[index] ?? "";
    const node = tree.nodes.get(id);
    const next = tree.dependents.get(id) ?? new Set<string>();
    // A selected member's feature is a root even when another selected
    // member also depends on it; the search continues past it.
    const root = node !== undefined && (next.size === 0 || node.commandLine);
    const listed = node?.feature !== undefined && (id === start || testOnly.has(node.display));
    if (root && !listed && !byMember.has(node.crate)) {
      const path: string[] = [];
      for (let step: string | undefined = id; step !== undefined; step = previous.get(step)) path.push(tree.nodes.get(step)?.display ?? step);
      byMember.set(node.crate, { crate, version, feature, member: node.crate, path });
    }
    for (const dependent of next) {
      if (previous.has(dependent)) continue;
      previous.set(dependent, id);
      queue.push(dependent);
    }
  }
  return [...byMember.values()].sort((a, b) => a.member.localeCompare(b.member));
}

// ---------------------------------------------------------------------------
// Guard

/** A locked copy of a contract crate the contract applies to. */
export interface CheckedCopy {
  crate: string;
  /** Locked version. */
  version: string;
  /**
   * True for a copy without a `source` in Cargo.lock: a workspace member, as
   * in AsterForge itself, or a path dependency, as in a project patched to an
   * AsterForge checkout. A git dependency is also a source copy and always
   * applies, with `local` false. Source copies carry every entry because their
   * manifest version may lag behind the release that adds one.
   */
  local: boolean;
  /** The package ID spec that selects exactly this copy. */
  spec: string;
  features: string[];
}

/** A contract entry no locked copy needs. */
export interface SkippedEntry {
  crate: string;
  features: string[];
  reason: string;
}

/**
 * The locked copies the contract applies to and the entries it skips. A
 * source copy that is not from a registry (a workspace member, path
 * dependency or git dependency) always applies; a registry copy applies from
 * the entry's `since`.
 */
export function applicableCopies(contract: TestOnlyFeatureContract, lock: string): { checked: CheckedCopy[]; skipped: SkippedEntry[] } {
  const checked = new Map<string, CheckedCopy>();
  const skipped: SkippedEntry[] = [];
  const packages = readLockfile(lock);
  for (const entry of contract.entries) {
    const copies = packages.get(entry.crate) ?? [];
    if (copies.length === 0) {
      skipped.push({ crate: entry.crate, features: entry.features, reason: "not in Cargo.lock" });
      continue;
    }
    const applies = copies.filter((copy) => !copy.registry || compareVersions(entry.since, copy.version) <= 0);
    if (applies.length === 0) {
      const versions = copies.map((copy) => copy.version).join(", ");
      skipped.push({ crate: entry.crate, features: entry.features, reason: `locked ${versions}, below ${entry.since}` });
    }
    for (const copy of applies) {
      const spec = packageSpec(entry.crate, copy, copies);
      const known = checked.get(spec) ?? { crate: entry.crate, version: copy.version, local: copy.local, spec, features: [] };
      known.features = [...new Set([...known.features, ...entry.features])];
      checked.set(spec, known);
    }
  }
  return { checked: [...checked.values()], skipped };
}

/** Options for {@link checkTestOnlyFeatures}. */
export interface TestOnlyFeatureOptions {
  /** Absolute path of the workspace's root Cargo.toml. */
  manifestPath: string;
  /** Workspace members that do not ship, by package name. */
  exclude?: readonly string[] | undefined;
  /** Contract to apply; defaults to the one bundled with this revision. */
  contract?: TestOnlyFeatureContract | undefined;
  /** The cargo executable; defaults to `cargo` on `PATH`. */
  cargo?: string | undefined;
}

/** Result of a passing guard. */
export interface TestOnlyFeatureValidation {
  outcome: "validated_test_only_features";
  /** Number of shipping (checked) workspace members. */
  members: number;
  excluded: string[];
  checked: CheckedCopy[];
  skipped: SkippedEntry[];
}

/**
 * Requires that no listed test-only feature is enabled in the normal feature
 * graph of the workspace's shipping members.
 *
 * @throws Error listing every activation with its member and path, or when
 *   cargo is missing, the workspace uses resolver 1, has no Cargo.lock, an
 *   excluded name is not a member, or cargo fails.
 */
export async function checkTestOnlyFeatures({ manifestPath, exclude = [], contract, cargo = "cargo" }: TestOnlyFeatureOptions): Promise<TestOnlyFeatureValidation> {
  contract ??= await loadTestOnlyFeatureContract();
  const manifest = resolve(manifestPath);
  const metadata = workspaceMetadata(cargo, manifest);
  const unknown = exclude.filter((name) => !metadata.members.includes(name));
  if (unknown.length > 0) throw new Error(`test-only feature guard excludes packages that are not workspace members: ${unknown.join(", ")}`);
  const shipping = metadata.members.filter((name) => !exclude.includes(name));
  if (shipping.length === 0) throw new Error("test-only feature guard excludes every workspace member");
  const rootManifest = await readFile(join(metadata.root, "Cargo.toml"), "utf8");
  if (effectiveResolver(rootManifest) < 2) {
    throw new Error("test-only feature guard requires Cargo resolver 2 or later: with resolver 1, dev-dependency features reach normal builds; set `resolver` in the root Cargo.toml");
  }
  let lock: string;
  try {
    lock = await readFile(join(metadata.root, "Cargo.lock"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new Error("test-only feature guard requires a Cargo.lock at the workspace root");
    throw error;
  }
  const { checked, skipped } = applicableCopies(contract, lock);
  const testOnly = new Set(checked.flatMap((copy) => copy.features.map((name) => `${copy.crate}/${name}`)));
  const activations: TestOnlyFeatureActivation[] = [];
  for (const copy of checked) {
    const output = runCargo(cargo, dirname(manifest), [
      "tree",
      "--manifest-path", manifest,
      "--locked",
      "--workspace",
      ...exclude.flatMap((name) => ["--exclude", name]),
      "--all-features",
      "--target", "all",
      "--edges", "features,normal",
      "--invert", copy.spec,
      "--prefix", "depth",
      "--color", "never",
    ]);
    const tree = parseFeatureTree(output);
    for (const feature of copy.features) activations.push(...featureActivations(tree, copy.crate, copy.version, feature, testOnly));
  }
  if (activations.length > 0) {
    const lines = activations.map((item) => `${item.member}: ${item.crate} ${item.version} feature "${item.feature}" via ${item.path.join(" -> ")}`);
    throw new Error(
      `test-only features reach a shipping build (${TEST_ONLY_FEATURES_RULE_URL}); ` +
      "enable them only in [dev-dependencies], or exclude a publish = false test-helper member:\n" +
      lines.join("\n"),
    );
  }
  return { outcome: "validated_test_only_features", members: shipping.length, excluded: [...exclude], checked, skipped };
}
