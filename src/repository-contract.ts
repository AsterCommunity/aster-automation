/**
 * The `validate-repository` mode: read-only checks that a repository's
 * workflows match its automation configuration.
 *
 * It requires every configured workflow to exist and to be subscribed by the
 * `CI Diagnostics` workflow, every automation caller to use one immutable
 * full-SHA pin, every configured path pattern to match a tracked file, and
 * (when configured) the clippy contract block to be in sync.
 */

import { readdir, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { deadPathPatterns } from "./automation-core.ts";
import { validateClippyContractFile } from "./clippy-contract.ts";
import type { ClippyValidation } from "./clippy-contract.ts";
import type { AutomationConfig } from "./config.ts";

/** A `uses:` reference pinned to something other than a full commit SHA. */
export interface MutableActionPin {
  /** Workflow file name. */
  file: string;
  /** The tag, branch or short SHA after `@`. */
  pin: string;
}

/** Result of a successful repository contract validation. */
export interface RepositoryContractResult {
  outcome: "validated_repository_contract";
  /** Number of workflow files with a `name`. */
  workflowCount: number;
  /** The shared full-SHA pin of every automation caller. */
  automationPin: string | undefined;
  /** Other actions not pinned by full SHA; reported, not rejected. */
  mutableActionPins: MutableActionPin[];
  /** Always 0 on success; dead patterns fail validation. */
  deadPathPatterns: number;
  clippyContract: ClippyValidation | null;
}

// The workflow's top-level `name:`. Workflow files are matched with line
// patterns rather than a YAML parser to keep the action dependency-free.
function workflowName(source: string): string | undefined {
  return source.match(/^name:\s*(.+)$/m)?.[1]?.trim();
}

// Workflow names listed under `on.workflow_run.workflows`, in the block
// list layout the migration guide prescribes.
function subscribedWorkflows(source: string): string[] {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => /^  workflow_run:\s*$/.test(line));
  if (start < 0) return [];
  const workflows = lines.findIndex((line, index) => index > start && /^    workflows:\s*$/.test(line));
  if (workflows < 0) return [];
  const names: string[] = [];
  for (let index = workflows + 1; index < lines.length; index += 1) {
    const match = lines[index]?.match(/^      -\s+(.+)$/);
    if (!match) break;
    names.push((match[1] ?? "").trim());
  }
  return names;
}

// Tracked files are exactly the paths GitHub's workflow path filters can
// match, so patterns are audited against `git ls-files` rather than a
// filesystem walk, which would also see gitignored build output.
function listTrackedFiles(workspace: string): string[] {
  const result = spawnSync("git", ["ls-files", "-z"], { cwd: workspace, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`unable to list repository files: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`git ls-files failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().split("\0").filter(Boolean);
}

/**
 * Validates the repository contract of a checkout.
 *
 * @param input.workspace - Repository checkout, normally `GITHUB_WORKSPACE`.
 * @param input.config - Automation configuration.
 * @returns Facts about the validated repository.
 * @throws Error describing the first violated rule.
 */
export async function validateRepositoryContract({ workspace, config }: { workspace: string; config: AutomationConfig }): Promise<RepositoryContractResult> {
  const root = join(workspace, ".github", "workflows");
  const files = (await readdir(root)).filter((name) => /\.ya?ml$/.test(name));
  const workflows: string[] = [];
  const pins = new Set<string>();
  const mutableActionPins: MutableActionPin[] = [];
  let subscriptions: string[] = [];
  for (const file of files) {
    const source = await readFile(join(root, file), "utf8");
    const name = workflowName(source);
    if (name) workflows.push(name);
    if (name === "CI Diagnostics") subscriptions = subscribedWorkflows(source);
    // The capture group always participates, so `?? ""` never applies.
    for (const match of source.matchAll(/uses:\s*AsterCommunity\/aster-automation@([^\s#]+)/g)) pins.add(match[1] ?? "");
    for (const match of source.matchAll(/uses:\s*[^\s@]+@([^\s#]+)/g)) {
      const pin = match[1] ?? "";
      if (!/^[0-9a-f]{40}$/.test(pin)) mutableActionPins.push({ file, pin });
    }
  }
  const configured = config.workflows.map((workflow) => workflow.name);
  const missingWorkflows = configured.filter((name) => !workflows.includes(name));
  const missingSubscriptions = configured.filter((name) => !subscriptions.includes(name));
  if (missingWorkflows.length > 0) throw new Error(`configured workflows do not exist: ${missingWorkflows.join(", ")}`);
  if (missingSubscriptions.length > 0) throw new Error(`CI Diagnostics does not subscribe to: ${missingSubscriptions.join(", ")}`);
  // Every caller must run the same immutable revision of the automation.
  if (pins.size !== 1 || !/^[0-9a-f]{40}$/.test([...pins][0] || "")) throw new Error("automation callers must share one immutable full SHA");
  const dead = deadPathPatterns(config, listTrackedFiles(workspace));
  if (dead.length > 0) {
    const detail = dead.map(({ pattern, owners }) => `${pattern} (${owners.join(", ")})`).join("; ");
    throw new Error(`automation paths match no tracked files: ${detail}`);
  }
  const clippy = config.clippyContract
    ? await validateClippyContractFile({ workspace, path: config.clippyContract.path })
    : null;
  return { outcome: "validated_repository_contract", workflowCount: workflows.length, automationPin: [...pins][0], mutableActionPins, deadPathPatterns: dead.length, clippyContract: clippy };
}
