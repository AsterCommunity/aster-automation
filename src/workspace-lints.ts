/**
 * Workspace lint floor: the minimum level of each lint a repository's root
 * `Cargo.toml` must set in `[workspace.lints.<tool>]`.
 *
 * The canonical floor lives in `contracts/workspace-lints.json`. A repository
 * may be stricter (a higher level, extra lints, lint groups such as
 * `clippy::pedantic`) but never looser. Levels are ordered
 * `allow < warn < deny < forbid`; only the level is compared, because
 * priority only orders groups against their members and the floor lists no
 * group. Lint tables stay hand-written in each repository: there is no sync
 * step, and validation is read-only.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { isTomlTable, parseToml, type TomlValue } from "./cargo-manifest.ts";
import { field } from "./decode.ts";

/** README section describing the rule; included in every report. */
export const WORKSPACE_LINTS_RULE_URL = "https://github.com/AsterCommunity/aster-automation/blob/main/README.md#workspace-lint-floor";

/** Lint levels Cargo accepts, from the loosest to the strictest. */
export const LINT_LEVELS = ["allow", "warn", "deny", "forbid"] as const;

/** A lint level of a `[lints]` table. */
export type LintLevel = (typeof LINT_LEVELS)[number];

/** A floor level: `allow` would require nothing. */
export type FloorLevel = Exclude<LintLevel, "allow">;

function isLintLevel(value: string): value is LintLevel {
  return (LINT_LEVELS as readonly string[]).includes(value);
}

/** Position of a level in {@link LINT_LEVELS}; higher is stricter. */
export function lintLevelRank(level: LintLevel): number {
  return LINT_LEVELS.indexOf(level);
}

// ---------------------------------------------------------------------------
// Contract

const TOOLS = ["rust", "clippy", "rustdoc"];
const LINT_NAME = /^[a-z][a-z0-9_]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function floorLints(value: unknown, path: string): Record<string, Record<string, FloorLevel>> {
  if (!isRecord(value)) throw new Error(`${path} must be an object of tools`);
  const tools: Record<string, Record<string, FloorLevel>> = {};
  for (const [tool, lints] of Object.entries(value)) {
    if (!TOOLS.includes(tool)) throw new Error(`${path}.${tool} is not a lint tool (${TOOLS.join(", ")})`);
    if (!isRecord(lints)) throw new Error(`${path}.${tool} must be an object of lint levels`);
    const levels: Record<string, FloorLevel> = {};
    for (const [lint, level] of Object.entries(lints)) {
      if (!LINT_NAME.test(lint)) throw new Error(`${path}.${tool}.${lint} is not a lint name`);
      if (level !== "warn" && level !== "deny" && level !== "forbid") throw new Error(`${path}.${tool}.${lint} must be warn, deny or forbid`);
      levels[lint] = level;
    }
    tools[tool] = levels;
  }
  return tools;
}

/**
 * Validates a workspace lint floor contract.
 *
 * @param contract - Parsed JSON.
 * @returns The same object, typed as {@link WorkspaceLintContract}.
 * @throws Error naming the first invalid field: an unknown tool, a malformed
 *   lint name, or a level other than warn, deny or forbid.
 */
export function validateWorkspaceLintContract(contract: unknown) {
  field(contract, "version", "version", (value: unknown): 1 => {
    if (value !== 1) throw new Error("workspace lint contract version must be 1");
    return value;
  });
  // Lint levels by tool, then by lint name, as in `[workspace.lints.<tool>]`.
  field(contract, "lints", "workspace lint contract lints", floorLints);
  return contract;
}

/** The workspace lint floor: minimum `lints` levels by tool and lint name. */
export type WorkspaceLintContract = ReturnType<typeof validateWorkspaceLintContract>;

/**
 * Reads and validates the contract shipped with this revision of the action.
 *
 * @throws Error when the bundled contract is invalid.
 */
export async function loadWorkspaceLintContract(): Promise<WorkspaceLintContract> {
  const source = await readFile(new URL("../contracts/workspace-lints.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(source);
  return validateWorkspaceLintContract(parsed);
}

// ---------------------------------------------------------------------------
// Manifest

// The level of `"deny"` or `{ level = "deny", priority = -1 }`, or what
// is wrong with the value. Only the level is read; Cargo validates
// `priority` and the other keys of a lint table.
function lintLevel(value: TomlValue): LintLevel | { problem: string } {
  const level = isTomlTable(value) ? value["level"] : value;
  if (level === undefined) return { problem: "missing level" };
  if (typeof level !== "string") return { problem: "expected a level string or a table with a level string" };
  return isLintLevel(level) ? level : { problem: `unknown level "${level}"` };
}

/**
 * The lints a root manifest sets in its `[workspace.lints.<tool>]` tables.
 * The manifest goes through the TOML parser, so every spelling TOML allows
 * is the same data: `name = "level"`, `name = { level = "level", priority = N }`,
 * dotted keys, inline tables and `[workspace.lints.<tool>.<lint>]` tables.
 *
 * @param manifest - Root Cargo.toml text.
 * @param label - How errors name the manifest; defaults to `Cargo.toml`.
 * @returns Lint levels by tool, then by lint name.
 * @throws Error from {@link parseToml} when the manifest is not valid TOML,
 *   or listing every lint whose level cannot be read.
 */
export function workspaceLints(manifest: string, label = "Cargo.toml"): Map<string, Map<string, LintLevel>> {
  const workspace = parseToml(manifest, label)["workspace"];
  const lintTables = isTomlTable(workspace) ? workspace["lints"] : undefined;
  const tools = new Map<string, Map<string, LintLevel>>();
  const problems: string[] = [];
  if (lintTables !== undefined && !isTomlTable(lintTables)) problems.push("workspace.lints is not a table of tools");
  for (const [tool, lints] of Object.entries(isTomlTable(lintTables) ? lintTables : {})) {
    if (!isTomlTable(lints)) {
      problems.push(`[workspace.lints.${tool}] is not a table of lints`);
      continue;
    }
    const levels = new Map<string, LintLevel>();
    for (const [lint, value] of Object.entries(lints)) {
      const level = lintLevel(value);
      if (typeof level === "string") levels.set(lint, level);
      else problems.push(`[workspace.lints.${tool}] ${lint}: ${level.problem}`);
    }
    tools.set(tool, levels);
  }
  if (problems.length > 0) {
    throw new Error(
      `${label} [workspace.lints] sets lints whose level the workspace lint floor cannot read; set each to one of ` +
      `${LINT_LEVELS.join(", ")}, as \`name = "level"\` or \`name = { level = "level", priority = N }\`:\n` +
      problems.join("\n"),
    );
  }
  return tools;
}

// ---------------------------------------------------------------------------
// Check

/** Options for {@link checkWorkspaceLints}. */
export interface WorkspaceLintOptions {
  /** Repository checkout. */
  workspace: string;
  /** Repository-relative root Cargo.toml; defaults to `Cargo.toml`. */
  manifestPath?: string | undefined;
  /** Floor to apply; defaults to the one bundled with this revision. */
  contract?: WorkspaceLintContract | undefined;
}

/** Result of a passing check. */
export interface WorkspaceLintValidation {
  outcome: "validated_workspace_lints";
  manifestPath: string;
  /** Number of floor lints checked. */
  checked: number;
}

/**
 * Requires the root manifest to set every floor lint at its floor level or
 * stricter.
 *
 * @throws Error listing every missing or looser lint with the level to set,
 *   or when the manifest is missing or cannot be read.
 */
export async function checkWorkspaceLints({ workspace, manifestPath = "Cargo.toml", contract }: WorkspaceLintOptions): Promise<WorkspaceLintValidation> {
  contract ??= await loadWorkspaceLintContract();
  let manifest: string;
  try {
    manifest = await readFile(join(workspace, manifestPath), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new Error(`workspace lint floor: ${manifestPath} does not exist`);
    throw error;
  }
  const lints = workspaceLints(manifest, manifestPath);
  const violations: string[] = [];
  let checked = 0;
  for (const [tool, floor] of Object.entries(contract.lints)) {
    for (const [lint, minimum] of Object.entries(floor)) {
      checked += 1;
      const actual = lints.get(tool)?.get(lint);
      if (actual === undefined) {
        violations.push(`[workspace.lints.${tool}] ${lint} is missing; add ${lint} = "${minimum}" or stricter`);
      } else if (lintLevelRank(actual) < lintLevelRank(minimum)) {
        violations.push(`[workspace.lints.${tool}] ${lint} is "${actual}"; raise it to "${minimum}" or stricter`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `${manifestPath} [workspace.lints] is below the AsterCommunity lint floor (${WORKSPACE_LINTS_RULE_URL}); ` +
      "a repository may be stricter than contracts/workspace-lints.json, never looser:\n" +
      violations.join("\n"),
    );
  }
  return { outcome: "validated_workspace_lints", manifestPath, checked };
}
