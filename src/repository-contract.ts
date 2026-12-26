/**
 * The `validate-repository` mode: read-only checks that a repository's
 * workflows match its automation configuration.
 *
 * It requires every configured workflow to exist, to run for pull requests on
 * exactly its configured paths, and to be subscribed by the `CI Diagnostics`
 * workflow, every automation caller to use one shared pin (a full commit SHA
 * or a release tag, see {@link automationPinIssue}), every
 * configured path pattern to match a tracked file, and (when configured) the
 * clippy contract block to be in sync, the configured `deny.toml` to carry the
 * cargo-deny bans contract, the configured `codecov.yml` to equal the shared
 * codecov contract, the configured Rust files to pass the
 * message-classification guard and (once the repository locks the
 * `aster_forge_db` release it applies to) the clock reading guard, the
 * shipping workspace members to enable no test-only feature, the root
 * manifest to meet the workspace lint floor, and the configured AI policy
 * and contributor notice files to be tracked.
 */

import { readdir, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { deadPathPatterns } from "./automation-core.ts";
import { checkCargoDenyBans } from "./cargo-deny-bans.ts";
import type { CargoDenyBanValidation } from "./cargo-deny-bans.ts";
import { checkCodecovContract } from "./codecov-contract.ts";
import type { CodecovContractValidation } from "./codecov-contract.ts";
import { validateClippyContractFile } from "./clippy-contract.ts";
import { validateClockReadings } from "./clock-readings.ts";
import type { ClockReadingValidation } from "./clock-readings.ts";
import type { ClippyValidation } from "./clippy-contract.ts";
import type { AutomationConfig } from "./config.ts";
import { errorMessage } from "./github-client.ts";
import { validateMessageClassification } from "./message-classification.ts";
import type { MessageClassificationValidation } from "./message-classification.ts";
import { checkTestOnlyFeatures } from "./test-only-features.ts";
import type { TestOnlyFeatureValidation } from "./test-only-features.ts";
import { checkWorkspaceLints } from "./workspace-lints.ts";
import type { WorkspaceLintValidation } from "./workspace-lints.ts";
import { ALL_PATHS, pullRequestPaths, usesReferences, workflowName } from "./workflow-triggers.ts";
import type { PullRequestPaths, UsesReference } from "./workflow-triggers.ts";

/**
 * A `uses:` reference of another action pinned to something other than a full
 * commit SHA. The automation's own pin is checked by
 * {@link automationPinIssue} instead.
 */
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
  /** The shared pin of every automation caller: a full SHA or a release tag. */
  automationPin: string | undefined;
  /** Other actions not pinned by full SHA; reported, not rejected. */
  mutableActionPins: MutableActionPin[];
  /** Always 0 on success; dead patterns fail validation. */
  deadPathPatterns: number;
  clippyContract: ClippyValidation | null;
  cargoDenyBans: CargoDenyBanValidation | null;
  codecovContract: CodecovContractValidation | null;
  messageClassification: MessageClassificationValidation | null;
  clockReadings: ClockReadingValidation | null;
  testOnlyFeatures: TestOnlyFeatureValidation | null;
  workspaceLintFloor: WorkspaceLintValidation | null;
}

// A full commit SHA, a moving minor release tag (`v0.1`) or an exact release
// tag (`v0.1.0`). Release tags are only moved or deleted by repository admins
// (tag ruleset) and a minor tag only moves forward within its minor line; see
// docs/releasing.md. Branches and short SHAs are rejected: they follow
// whatever is pushed, or become ambiguous as the repository grows.
const AUTOMATION_PIN_FORMS = [/^[0-9a-f]{40}$/, /^v\d+\.\d+$/, /^v\d+\.\d+\.\d+$/];
const AUTOMATION_PIN_HINT = "a full 40-character commit SHA, a release tag vMAJOR.MINOR (such as v0.1) or vMAJOR.MINOR.PATCH (such as v0.1.0)";

/**
 * Describes why the automation pins of a repository's workflows are not one
 * accepted pin. Every caller must run the same revision, so a repository
 * shares one pin, whichever form it has.
 *
 * @param pins - Distinct refs after `AsterCommunity/aster-automation@`.
 * @returns The violation message, or `undefined` when the pins are valid.
 */
export function automationPinIssue(pins: ReadonlySet<string>): string | undefined {
  const [pin, ...others] = [...pins];
  if (pin === undefined) return `no workflow calls AsterCommunity/aster-automation; pin it to ${AUTOMATION_PIN_HINT}`;
  if (others.length > 0) return `automation callers must share one pin, found ${[...pins].sort().join(", ")}; use the same pin in every caller: ${AUTOMATION_PIN_HINT}`;
  if (!AUTOMATION_PIN_FORMS.some((form) => form.test(pin))) return `automation pin "${pin}" is not an accepted pin; use ${AUTOMATION_PIN_HINT}`;
  return undefined;
}

// One workflow file with a top-level `name:`.
interface WorkflowFile {
  file: string;
  source: string;
}

/**
 * Describes how a configured workflow rule disagrees with the workflow file
 * of the same name. `PR Gate` waits for a configured workflow whenever the
 * rule's paths match a changed file, so a workflow that never runs for pull
 * requests leaves the gate waiting forever, a path only the workflow has lets
 * the gate pass before that run finishes, and a path only the rule has makes
 * the gate wait for a run that never starts. A workflow without a `paths`
 * filter runs for every pull request and is written as `["**"]`.
 *
 * @param rule - Configured workflow rule.
 * @param files - Workflow files whose `name:` is the rule's name.
 * @returns One message per problem; empty when the rule matches.
 */
function workflowRuleDrift(rule: AutomationConfig["workflows"][number], files: readonly WorkflowFile[]): string[] {
  const [workflow, ...duplicates] = files;
  if (!workflow) return [];
  if (duplicates.length > 0) return [`${rule.name}: several workflow files have this name (${files.map(({ file }) => file).join(", ")})`];
  const label = `${rule.name} (${workflow.file})`;
  let trigger: PullRequestPaths;
  try {
    trigger = pullRequestPaths(workflow.source);
  } catch (error) {
    return [`${label}: cannot read its pull-request trigger: ${errorMessage(error)}`];
  }
  if (trigger.kind === "none") {
    return [`${label}: has no pull_request or pull_request_target trigger, so PR Gate would wait for it forever (remove the rule or trigger the workflow on pull requests)`];
  }
  const expected = trigger.kind === "all" ? [ALL_PATHS] : trigger.paths;
  const workflowOnly = expected.filter((path) => !rule.paths.includes(path));
  const configOnly = rule.paths.filter((path) => !expected.includes(path));
  const problems: string[] = [];
  if (trigger.kind === "all" && (workflowOnly.length > 0 || configOnly.length > 0)) {
    problems.push(`${label}: runs for every pull request (no paths filter), so its rule paths must be exactly ["${ALL_PATHS}"]`);
  } else {
    if (workflowOnly.length > 0) problems.push(`${label}: paths only in the workflow: ${workflowOnly.join(", ")}`);
    if (configOnly.length > 0) problems.push(`${label}: paths only in the config: ${configOnly.join(", ")}`);
  }
  return problems;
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
  // Sorted so that messages naming several files are deterministic.
  const files = (await readdir(root)).filter((name) => /\.ya?ml$/.test(name)).sort();
  const workflows: string[] = [];
  const workflowFiles = new Map<string, WorkflowFile[]>();
  const pins = new Set<string>();
  const mutableActionPins: MutableActionPin[] = [];
  let subscriptions: string[] = [];
  for (const file of files) {
    const source = await readFile(join(root, file), "utf8");
    const name = workflowName(source);
    if (name) {
      workflows.push(name);
      workflowFiles.set(name, [...(workflowFiles.get(name) ?? []), { file, source }]);
    }
    if (name === "CI Diagnostics") subscriptions = subscribedWorkflows(source);
    // References are read without their quotes, so quoting cannot hide a
    // caller from the pin check, and a plain scalar is read whole, so a
    // suffix such as `@v0.1'backup` is checked rather than cut off.
    let references: UsesReference[];
    try {
      references = usesReferences(source);
    } catch (error) {
      throw new Error(`${file}: cannot read its uses: references: ${errorMessage(error)}`);
    }
    for (const { action, ref } of references) {
      if (action === "AsterCommunity/aster-automation") pins.add(ref);
      else if (!/^[0-9a-f]{40}$/.test(ref)) mutableActionPins.push({ file, pin: ref });
    }
  }
  const configured = config.workflows.map((workflow) => workflow.name);
  const missingWorkflows = configured.filter((name) => !workflows.includes(name));
  const missingSubscriptions = configured.filter((name) => !subscriptions.includes(name));
  if (missingWorkflows.length > 0) throw new Error(`configured workflows do not exist: ${missingWorkflows.join(", ")}`);
  const drift = config.workflows.flatMap((rule) => workflowRuleDrift(rule, workflowFiles.get(rule.name) ?? []));
  if (drift.length > 0) throw new Error(`configured workflows disagree with their pull-request triggers: ${drift.join("; ")}`);
  if (missingSubscriptions.length > 0) throw new Error(`CI Diagnostics does not subscribe to: ${missingSubscriptions.join(", ")}`);
  const pinIssue = automationPinIssue(pins);
  if (pinIssue) throw new Error(pinIssue);
  const trackedFiles = listTrackedFiles(workspace);
  const dead = deadPathPatterns(config, trackedFiles);
  if (dead.length > 0) {
    const detail = dead.map(({ pattern, owners }) => `${pattern} (${owners.join(", ")})`).join("; ");
    throw new Error(`automation paths match no tracked files: ${detail}`);
  }
  if (config.aiAttribution && !trackedFiles.includes(config.aiAttribution.policyPath)) {
    throw new Error(`aiAttribution.policyPath matches no tracked file: ${config.aiAttribution.policyPath}`);
  }
  if (config.contributorNotice && !trackedFiles.includes(config.contributorNotice.noticePath)) {
    throw new Error(`contributorNotice.noticePath matches no tracked file: ${config.contributorNotice.noticePath}`);
  }
  const clippy = config.clippyContract
    ? await validateClippyContractFile({ workspace, path: config.clippyContract.path })
    : null;
  const cargoDeny = config.cargoDenyBans
    ? await checkCargoDenyBans({ workspace, path: config.cargoDenyBans.path ?? "deny.toml" })
    : null;
  const codecov = config.codecovContract
    ? await checkCodecovContract({ workspace, path: config.codecovContract.path ?? "codecov.yml" })
    : null;
  const messageClassification = config.messageClassificationGuard
    ? await validateMessageClassification({ workspace, patterns: config.messageClassificationGuard.paths, trackedFiles })
    : null;
  const clockReadings = config.clockReadingGuard
    ? await validateClockReadings({
      workspace,
      patterns: config.clockReadingGuard.paths,
      trackedFiles,
      vocabulary: config.clockReadingGuard,
      allow: config.clockReadingGuard.allow,
    })
    : null;
  const testOnlyFeatures = config.testOnlyFeatureGuard
    ? await checkTestOnlyFeatures({
      manifestPath: join(workspace, config.testOnlyFeatureGuard.manifestPath ?? "Cargo.toml"),
      exclude: config.testOnlyFeatureGuard.exclude,
    })
    : null;
  const workspaceLintFloor = config.workspaceLintFloor
    ? await checkWorkspaceLints({ workspace, manifestPath: config.workspaceLintFloor.manifestPath })
    : null;
  return {
    outcome: "validated_repository_contract",
    workflowCount: workflows.length,
    automationPin: [...pins][0],
    mutableActionPins,
    deadPathPatterns: dead.length,
    clippyContract: clippy,
    cargoDenyBans: cargoDeny,
    codecovContract: codecov,
    messageClassification,
    clockReadings,
    testOnlyFeatures,
    workspaceLintFloor,
  };
}
