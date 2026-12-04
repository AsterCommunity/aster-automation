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

import { manifestString, readManifestTables } from "./cargo-manifest.ts";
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

/** A lint set in a `[workspace.lints.<tool>]` table. */
export interface WorkspaceLint {
  level: LintLevel;
  /** 1-based line in the manifest. */
  line: number;
}

const BARE_NAME = /^[A-Za-z0-9_-]+$/;

// The level of `"deny"` or `{ level = "deny", priority = -1 }`.
type LintSetting = { level: LintLevel } | { problem: string };

function lintSetting(value: string): LintSetting {
  const plain = manifestString(value);
  if (plain !== undefined) return isLintLevel(plain) ? { level: plain } : { problem: `unknown level "${plain}"` };
  const inline = /^\{(.*)\}$/.exec(value);
  if (!inline) return { problem: "expected a level string or an inline table on one line" };
  let level: LintLevel | undefined;
  for (const part of (inline[1] ?? "").split(",")) {
    if (part.trim() === "") continue;
    const pair = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.*?)\s*$/.exec(part);
    const key = pair?.[1];
    const text = pair?.[2] ?? "";
    if (key === "level") {
      const name = manifestString(text);
      if (name === undefined || !isLintLevel(name)) return { problem: `unknown level ${text}` };
      level = name;
    } else if (key === "priority") {
      if (!/^[+-]?\d+$/.test(text)) return { problem: `priority ${text} is not an integer` };
    } else {
      return { problem: `unexpected ${pair ? `key ${key}` : `text ${part.trim()}`}` };
    }
  }
  return level === undefined ? { problem: "missing level" } : { level };
}

/**
 * The lints a root manifest sets in its `[workspace.lints.<tool>]` tables.
 *
 * Each lint must be written on one line of its tool's table, as
 * `name = "level"` or `name = { level = "level", priority = N }`. Other
 * spellings TOML allows (dotted keys such as `lints.rust.unsafe_code` in
 * `[workspace]` or `unsafe_code.level` in the tool table, inline tool tables,
 * `[workspace.lints.<tool>.<lint>]` tables, multi-line values) are rejected
 * rather than read as missing.
 *
 * @param manifest - Root Cargo.toml text.
 * @param label - How errors name the manifest; defaults to `Cargo.toml`.
 * @returns Lints by tool, then by lint name.
 * @throws Error listing every line that cannot be read, or from
 *   {@link readManifestTables} for a table or key defined twice.
 */
export function workspaceLints(manifest: string, label = "Cargo.toml"): Map<string, Map<string, WorkspaceLint>> {
  const tools = new Map<string, Map<string, WorkspaceLint>>();
  const problems: string[] = [];
  for (const [name, table] of readManifestTables(manifest, label)) {
    const lintTable = name === "workspace.lints" || name.startsWith("workspace.lints.");
    const tool = /^workspace\.lints\.([A-Za-z0-9_-]+)$/.exec(name)?.[1];
    if (lintTable && tool === undefined && name !== "workspace.lints") {
      problems.push(`line ${table.line}: [${name}] is not a [workspace.lints.<tool>] table`);
      continue;
    }
    if (lintTable) for (const line of table.unreadable) problems.push(`line ${line}: cannot read this line of [${name}]`);
    const lints = new Map<string, WorkspaceLint>();
    for (const [key, entry] of table.entries) {
      const path = name === "" ? key : `${name}.${key}`;
      if (tool !== undefined && BARE_NAME.test(key)) {
        const setting = lintSetting(entry.value);
        if ("level" in setting) lints.set(key, { level: setting.level, line: entry.line });
        else problems.push(`line ${entry.line}: ${tool} lint ${key}: ${setting.problem}`);
      } else if (path === "workspace.lints" || path.startsWith("workspace.lints.")) {
        problems.push(`line ${entry.line}: ${key} spells ${path} as a dotted key or inline table`);
      }
    }
    if (tool !== undefined) tools.set(tool, lints);
  }
  if (problems.length > 0) {
    throw new Error(
      `${label} [workspace.lints] uses a layout the workspace lint floor cannot read; write each lint on one line of its ` +
      "[workspace.lints.<tool>] table as `name = \"level\"` or `name = { level = \"level\", priority = N }`:\n" +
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
      } else if (lintLevelRank(actual.level) < lintLevelRank(minimum)) {
        violations.push(`[workspace.lints.${tool}] ${lint} is "${actual.level}" (line ${actual.line}); raise it to "${minimum}" or stricter`);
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
