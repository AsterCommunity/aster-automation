/**
 * Loading and validation of the repository-owned automation configuration
 * (`.github/aster-automation.json`).
 *
 * `schema.json` is the published contract for editors; this module is the
 * runtime check. The configuration type is derived from the checks: each
 * check returns the value it accepted, narrowed, and `field` asserts that
 * narrowed type on the parent object. `AutomationConfig` is the return type of
 * `validateConfig`, so validation and type cannot drift apart, and a field
 * that is not validated is not typed. The checks run in a fixed order and the
 * first failure is reported.
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

import { CLOCK_READING_RULES } from "./clock-readings.ts";
import { CODECOV_CONTRACT_PATHS } from "./codecov-contract.ts";
import type { ClockReadingRule } from "./clock-readings.ts";
import { arrayOf, field, isUnknownArray, optionalField } from "./decode.ts";
import type { Decoder } from "./decode.ts";

// Bounds the memory a hostile or accidental configuration can use.
const MAX_CONFIG_BYTES = 256 * 1024;

type Check<T> = Decoder<T>;

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${path} must be a non-empty string`);
  return value;
}

function isStringArray(value: unknown): value is string[] {
  return isUnknownArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
}

function requireStringArray(value: unknown, path: string): string[] {
  if (!isStringArray(value)) throw new Error(`${path} must be an array of non-empty strings`);
  return value;
}

function requireBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${path} must be a boolean`);
  return value;
}

function requireIntegerAtLeast(minimum: number, message: string): Check<number> {
  return (value, path) => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < minimum) throw new Error(`${path} ${message}`);
    return value;
  };
}

function requireRegex(value: string, flags: string, path: string): void {
  try {
    new RegExp(value, flags);
  } catch (error) {
    throw new Error(`${path} is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function recordOf<T>(check: (entry: unknown, key: string) => T): Check<Record<string, T>> {
  return (value, path) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
    return Object.fromEntries(Object.entries(value).map(([key, entry]: [string, unknown]) => [key, check(entry, key)]));
  };
}

function gate(value: unknown, path: string) {
  field(value, "name", `${path}.name`, requireString);
  field(value, "commentMarker", `${path}.commentMarker`, requireString);
  field(value, "incidentMarkerPrefix", `${path}.incidentMarkerPrefix`, requireString);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(value.incidentMarkerPrefix)) {
    throw new Error(`${path}.incidentMarkerPrefix must contain lowercase letters, digits, and hyphens`);
  }
  field(value, "runningLabel", `${path}.runningLabel`, requireString);
  field(value, "passedLabel", `${path}.passedLabel`, requireString);
  return value;
}

function readiness(value: unknown, path: string) {
  field(value, "name", `${path}.name`, requireString);
  field(value, "commentMarker", `${path}.commentMarker`, requireString);
  field(value, "requiredChecks", `${path}.requiredChecks`, requireStringArray);
  optionalField(value, "requireResolvedThreads", `${path}.requireResolvedThreads`, requireBoolean);
  optionalField(value, "requireApproval", `${path}.requireApproval`, requireBoolean);
  field(value, "highRiskLabel", `${path}.highRiskLabel`, requireString);
  return value;
}

function pathRule(value: unknown, path: string) {
  field(value, "label", `${path}.label`, requireString);
  field(value, "paths", `${path}.paths`, requireStringArray);
  return value;
}

function labelDefinition(value: unknown, name: string) {
  requireString(name, "labels.definitions key");
  // GitHub requires the color as a string, so a value that only stringifies
  // to six hex digits (such as the number 123456) is rejected.
  field(value, "color", `labels.definitions.${name}.color`, (color: unknown): string => {
    if (typeof color !== "string" || !/^[0-9A-Fa-f]{6}$/.test(color)) throw new Error(`label ${name} must have a six-digit color`);
    return color;
  });
  field(value, "description", `labels.definitions.${name}.description`, requireString);
  return value;
}

/** The item kinds a label can be applied to in `labels.applicability`. */
export const LABEL_TARGETS = ["issue", "pull_request"] as const;

/** One of {@link LABEL_TARGETS}. */
export type LabelTarget = typeof LABEL_TARGETS[number];

function isLabelTargets(targets: string[]): targets is LabelTarget[] {
  const supported: readonly string[] = LABEL_TARGETS;
  return targets.every((target) => supported.includes(target));
}

function labelTargets(value: unknown, name: string): LabelTarget[] {
  const targets = requireStringArray(value, `labels.applicability.${name}`);
  if (!isLabelTargets(targets)) throw new Error(`labels.applicability.${name} contains an unsupported target`);
  return targets;
}

function labels(value: unknown, path: string) {
  field(value, "rules", `${path}.rules`, arrayOf(pathRule));
  field(value, "definitions", `${path}.definitions`, recordOf(labelDefinition));
  field(value, "applicability", `${path}.applicability`, recordOf(labelTargets));
  return value;
}

function workflow(value: unknown, path: string) {
  field(value, "name", `${path}.name`, requireString);
  field(value, "paths", `${path}.paths`, requireStringArray);
  return value;
}

function linkedIssues(value: unknown, path: string) {
  field(value, "priorityPrefix", `${path}.priorityPrefix`, requireString);
  field(value, "statusPrefix", `${path}.statusPrefix`, requireString);
  field(value, "waitLabel", `${path}.waitLabel`, requireString);
  field(value, "readyLabel", `${path}.readyLabel`, requireString);
  field(value, "inProgressLabel", `${path}.inProgressLabel`, requireString);
  field(value, "mergedLabel", `${path}.mergedLabel`, requireString);
  field(value, "mergedPullLabelsToRemove", `${path}.mergedPullLabelsToRemove`, requireStringArray);
  field(value, "trackingPattern", `${path}.trackingPattern`, requireString);
  requireRegex(value.trackingPattern, "gim", `${path}.trackingPattern`);
  return value;
}

function incidents(value: unknown, path: string) {
  field(value, "failureLabel", `${path}.failureLabel`, requireString);
  field(value, "infrastructureLabel", `${path}.infrastructureLabel`, requireString);
  field(value, "recoverySuccesses", `${path}.recoverySuccesses`, requireIntegerAtLeast(1, "must be a positive integer"));
  field(value, "flakyLabel", `${path}.flakyLabel`, requireString);
  field(value, "flakyOccurrences", `${path}.flakyOccurrences`, requireIntegerAtLeast(2, "must be an integer of at least 2"));
  return value;
}

function dashboard(value: unknown, path: string) {
  field(value, "marker", `${path}.marker`, requireString);
  field(value, "title", `${path}.title`, requireString);
  field(value, "milestones", `${path}.milestones`, requireStringArray);
  return value;
}

function requireRelativePath(value: unknown, path: string): string {
  const relativePath = requireString(value, path);
  if (isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes("..")) throw new Error(`${path} must be repository-relative`);
  return relativePath;
}

function clippyContract(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  field(value, "path", `${path}.path`, requireRelativePath);
  return value;
}

function cargoDenyBans(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  // A misspelt key would silently check the default deny.toml instead.
  const unknown = Object.keys(value).filter((key) => key !== "path");
  if (unknown.length > 0) throw new Error(`${path} has unknown fields: ${unknown.join(", ")}`);
  optionalField(value, "path", `${path}.path`, requireRelativePath);
  return value;
}

function codecovContract(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  // A misspelt key would silently check the default codecov.yml instead.
  const unknown = Object.keys(value).filter((key) => key !== "path");
  if (unknown.length > 0) throw new Error(`${path} has unknown fields: ${unknown.join(", ")}`);
  optionalField(value, "path", `${path}.path`, (file: unknown, filePath: string): string => {
    const relativePath = requireRelativePath(file, filePath);
    // Codecov reads a repository YAML only from these locations; a file
    // elsewhere passes validation while the gate reads the default.
    if (!(CODECOV_CONTRACT_PATHS as readonly string[]).includes(relativePath)) {
      throw new Error(`${filePath} must be one of ${CODECOV_CONTRACT_PATHS.join(", ")} where Codecov reads a repository YAML`);
    }
    return relativePath;
  });
  return value;
}

function messageClassificationGuard(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  field(value, "paths", `${path}.paths`, arrayOf(requireRelativePath));
  if (value.paths.length === 0) throw new Error(`${path}.paths must list at least one pattern`);
  return value;
}

// Unique names matching `pattern`, described by `what`.
function uniqueNames(pattern: RegExp, what: string): Check<string[]> {
  return (value, path) => {
    const names = requireStringArray(value, path);
    const invalid = names.find((name) => !pattern.test(name));
    if (invalid !== undefined) throw new Error(`${path} entry ${invalid} is not ${what}`);
    if (new Set(names).size !== names.length) throw new Error(`${path} must be unique`);
    return names;
  };
}

function isClockReadingRule(value: unknown): value is ClockReadingRule {
  return CLOCK_READING_RULES.some((rule) => rule === value);
}

function clockReadingAllowance(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  const unknown = Object.keys(value).filter((key) => !["path", "function", "rule", "reason"].includes(key));
  if (unknown.length > 0) throw new Error(`${path} has unknown fields: ${unknown.join(", ")}`);
  field(value, "path", `${path}.path`, requireRelativePath);
  field(value, "function", `${path}.function`, (name: unknown, namePath: string): string => {
    const text = requireString(name, namePath);
    if (!/^[A-Za-z_]\w*$/.test(text)) throw new Error(`${namePath} must be a function name`);
    return text;
  });
  field(value, "rule", `${path}.rule`, (rule: unknown, rulePath: string): ClockReadingRule => {
    if (!isClockReadingRule(rule)) throw new Error(`${rulePath} must be one of ${CLOCK_READING_RULES.join(", ")}`);
    return rule;
  });
  // The reason is what a reviewer reads instead of the finding.
  field(value, "reason", `${path}.reason`, (reason: unknown, reasonPath: string): string => {
    if (typeof reason !== "string" || reason.trim() === "") throw new Error(`${reasonPath} must give the reason the reading is correct`);
    return reason;
  });
  return { path: value.path, function: value.function, rule: value.rule, reason: value.reason };
}

function clockReadingGuard(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  // A misspelt key would silently drop an addition or an allowance.
  const known = ["paths", "transactionTypes", "lockFunctions", "nowParameters", "allow"];
  const unknown = Object.keys(value).filter((key) => !known.includes(key));
  if (unknown.length > 0) throw new Error(`${path} has unknown fields: ${unknown.join(", ")}`);
  field(value, "paths", `${path}.paths`, arrayOf(requireRelativePath));
  if (value.paths.length === 0) throw new Error(`${path}.paths must list at least one pattern`);
  optionalField(value, "transactionTypes", `${path}.transactionTypes`, uniqueNames(/^[A-Za-z_]\w*$/, "a type name"));
  optionalField(value, "lockFunctions", `${path}.lockFunctions`, uniqueNames(/^(?=[\w*]*[A-Za-z])[A-Za-z_*][\w*]*$/, "a function name glob"));
  optionalField(value, "nowParameters", `${path}.nowParameters`, uniqueNames(/^[a-z_]\w*$/, "a parameter name"));
  optionalField(value, "allow", `${path}.allow`, arrayOf(clockReadingAllowance));
  const keys = (value.allow ?? []).map((entry) => `${entry.path} ${entry.function} ${entry.rule}`);
  const duplicate = keys.find((key, index) => keys.indexOf(key) !== index);
  if (duplicate !== undefined) throw new Error(`${path}.allow lists ${duplicate} twice`);
  return value;
}

function testOnlyFeatureGuard(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  // A misspelt key would silently check the default workspace instead.
  const unknown = Object.keys(value).filter((key) => key !== "manifestPath" && key !== "exclude");
  if (unknown.length > 0) throw new Error(`${path} has unknown fields: ${unknown.join(", ")}`);
  optionalField(value, "manifestPath", `${path}.manifestPath`, requireRelativePath);
  optionalField(value, "exclude", `${path}.exclude`, (exclude: unknown, excludePath: string): string[] => {
    const names = requireStringArray(exclude, excludePath);
    if (new Set(names).size !== names.length) throw new Error(`${excludePath} must be unique`);
    return names;
  });
  return value;
}

function workspaceLintFloor(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  // A misspelt key would silently check the default manifest instead.
  const unknown = Object.keys(value).filter((key) => key !== "manifestPath");
  if (unknown.length > 0) throw new Error(`${path} has unknown fields: ${unknown.join(", ")}`);
  optionalField(value, "manifestPath", `${path}.manifestPath`, requireRelativePath);
  return value;
}

function aiAttribution(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  field(value, "policyPath", `${path}.policyPath`, requireRelativePath);
  field(value, "optOutLabel", `${path}.optOutLabel`, requireString);
  return value;
}

function contributorNotice(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  // A misspelt key would silently post no notice.
  const unknown = Object.keys(value).filter((key) => key !== "noticePath");
  if (unknown.length > 0) throw new Error(`${path} has unknown fields: ${unknown.join(", ")}`);
  field(value, "noticePath", `${path}.noticePath`, requireRelativePath);
  return value;
}

// `owner/repo` with GitHub's allowed characters; also keeps the name safe to
// embed in API paths and in the hidden issue marker.
function requireRepository(value: unknown, path: string): string {
  const repository = requireString(value, path);
  if (!/^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/.test(repository)) throw new Error(`${path} must be owner/repo`);
  return repository;
}

function forgeAdoption(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  field(value, "releasePlan", `${path}.releasePlan`, requireRelativePath);
  field(value, "changelog", `${path}.changelog`, requireRelativePath);
  field(value, "label", `${path}.label`, requireString);
  field(value, "subscribers", `${path}.subscribers`, arrayOf(requireRepository));
  if (value.subscribers.length === 0) throw new Error(`${path}.subscribers must list at least one repository`);
  // GitHub compares repository names case-insensitively.
  const names = value.subscribers.map((name) => name.toLowerCase());
  if (new Set(names).size !== names.length) throw new Error(`${path}.subscribers must be unique`);
  return value;
}

function diagnosticHint(value: unknown, path: string) {
  field(value, "pattern", `${path}.pattern`, requireString);
  field(value, "message", `${path}.message`, requireString);
  requireRegex(value.pattern, "i", `${path}.pattern`);
  return value;
}

function version(value: unknown): 1 {
  if (value !== 1) throw new Error("configuration version must be 1");
  return value;
}

/**
 * Validates an automation configuration.
 *
 * @param config - Parsed JSON.
 * @returns The same object, typed as {@link AutomationConfig}. Unknown fields
 *   (such as `$schema`) are kept but not typed.
 * @throws Error naming the first invalid field, a managed label without a
 *   definition, or a duplicate workflow name.
 */
export function validateConfig(config: unknown) {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("configuration must be an object");
  field(config, "version", "version", version);
  field(config, "gate", "gate", gate);
  field(config, "readiness", "readiness", readiness);
  field(config, "labels", "labels", labels);
  field(config, "workflows", "workflows", arrayOf(workflow));
  field(config, "linkedIssues", "linkedIssues", linkedIssues);
  field(config, "incidents", "incidents", incidents);
  field(config, "dashboard", "dashboard", dashboard);
  // Labels the automation itself applies must be creatable by `ensureLabel`.
  for (const name of [
    config.gate.runningLabel,
    config.gate.passedLabel,
    config.incidents.failureLabel,
    config.incidents.infrastructureLabel,
    config.incidents.flakyLabel,
  ]) {
    if (!Object.hasOwn(config.labels.definitions, name)) throw new Error(`labels.definitions must define managed label ${name}`);
  }
  const workflowNames = config.workflows.map((item) => item.name);
  if (new Set(workflowNames).size !== workflowNames.length) throw new Error("workflow names must be unique");
  optionalField(config, "clippyContract", "clippyContract", clippyContract);
  optionalField(config, "cargoDenyBans", "cargoDenyBans", cargoDenyBans);
  optionalField(config, "codecovContract", "codecovContract", codecovContract);
  optionalField(config, "messageClassificationGuard", "messageClassificationGuard", messageClassificationGuard);
  optionalField(config, "clockReadingGuard", "clockReadingGuard", clockReadingGuard);
  optionalField(config, "testOnlyFeatureGuard", "testOnlyFeatureGuard", testOnlyFeatureGuard);
  optionalField(config, "workspaceLintFloor", "workspaceLintFloor", workspaceLintFloor);
  optionalField(config, "aiAttribution", "aiAttribution", aiAttribution);
  optionalField(config, "contributorNotice", "contributorNotice", contributorNotice);
  optionalField(config, "forgeAdoption", "forgeAdoption", forgeAdoption);
  field(config, "diagnosticHints", "diagnosticHints", arrayOf(diagnosticHint));
  return config;
}

/**
 * A validated automation configuration. Its sections:
 *
 * - `gate`: the aggregate check run (`name`), its per-PR diagnostics comment
 *   (`commentMarker`), the incident issue marker prefix, and the labels for a
 *   running or passed gate.
 * - `readiness`: the `PR Readiness` check run, its comment, external checks it
 *   waits for, and approval and thread requirements.
 * - `labels`: label definitions, path rules for changed-file labels, and
 *   whether each label applies to issues, pull requests or both.
 * - `workflows`: path-filtered CI workflows the gate waits for, by name. Each
 *   rule's `paths` must equal its workflow's `pull_request` /
 *   `pull_request_target` paths (`["**"]` for a workflow without a paths
 *   filter); `validate-repository` enforces this.
 * - `linkedIssues`: label names and prefixes for linked-issue lifecycle and
 *   the `Tracking-Issue` body pattern (first capture group is the number).
 * - `incidents`: CI incident labels and the success streak that closes an
 *   incident.
 * - `dashboard`: milestone dashboard issue marker, title and milestones.
 * - `clippyContract` (optional): repository-relative path of the clippy.toml
 *   that must carry the managed block.
 * - `cargoDenyBans` (optional): repository-relative path of the deny.toml
 *   (default `deny.toml`) whose `[bans]` table must carry the bundled
 *   cargo-deny bans contract.
 * - `codecovContract` (optional): repository-relative path of the codecov.yml
 *   (default `codecov.yml`) that must equal the bundled `contracts/codecov.yml`.
 * - `messageClassificationGuard` (optional): repository-relative globs of the
 *   Rust files `validate-repository` checks for error classification by
 *   message text.
 * - `clockReadingGuard` (optional): repository-relative globs of the Rust
 *   files `validate-repository` checks for clock readings taken outside the
 *   lock they date, the repository's transaction types, lock helpers and
 *   reading parameter names beyond the built-in ones, and the allowed
 *   findings, each by path, function and rule with its reason.
 * - `testOnlyFeatureGuard` (optional): the repository-relative root
 *   `Cargo.toml` (default `Cargo.toml`) of the workspace whose shipping
 *   members must not enable a test-only feature of the bundled contract, and
 *   the members that do not ship (`exclude`, by package name).
 * - `workspaceLintFloor` (optional): the repository-relative root
 *   `Cargo.toml` (default `Cargo.toml`) whose `[workspace.lints]` must meet
 *   the bundled lint floor.
 * - `aiAttribution` (optional): the AI attribution gate — `policyPath`, the
 *   repository-relative policy file the review quotes, and `optOutLabel`, the
 *   existing label that opts a pull request out.
 * - `contributorNotice` (optional): the contributor notice — `noticePath`,
 *   the repository-relative markdown file posted verbatim as one comment on a
 *   pull request.
 * - `forgeAdoption` (optional, AsterForge only): the release plan and
 *   changelog paths, the label of adoption issues (it must already exist in
 *   every subscriber) and the subscribed downstream repositories.
 * - `diagnosticHints`: case-insensitive patterns over failed job and step
 *   names, with the suggestion shown when one matches.
 */
export type AutomationConfig = ReturnType<typeof validateConfig>;

/**
 * Reads and validates the configuration from the workspace.
 *
 * @param options.workspace - Repository checkout, normally `GITHUB_WORKSPACE`.
 * @param options.configPath - Repository-relative configuration path.
 * @returns The validated configuration.
 * @throws Error when the path escapes the workspace, the file is missing or
 *   larger than 256 KiB, or the configuration is invalid.
 */
export async function loadConfig({ workspace, configPath }: { workspace: string | undefined; configPath: string }): Promise<AutomationConfig> {
  const root = resolve(requireString(workspace, "workspace"));
  requireString(configPath, "configPath");
  if (isAbsolute(configPath)) throw new Error("configPath must be repository-relative");
  const path = resolve(root, configPath);
  const traversal = relative(root, path);
  if (traversal.startsWith("..") || isAbsolute(traversal)) throw new Error("configPath must stay inside GITHUB_WORKSPACE");
  const source = await readFile(path, "utf8");
  if (Buffer.byteLength(source) > MAX_CONFIG_BYTES) throw new Error("automation configuration exceeds 256 KiB");
  const parsed: unknown = JSON.parse(source);
  return validateConfig(parsed);
}

/**
 * Pull request labels the automation owns: the path-rule labels and the gate
 * labels. PR automation recomputes these and leaves every other label alone.
 */
export function managedPullLabels(config: AutomationConfig): string[] {
  return [...new Set([
    ...config.labels.rules.map((rule) => rule.label),
    config.gate.runningLabel,
    config.gate.passedLabel,
  ])];
}
