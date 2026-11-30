/**
 * Pure building blocks shared by the entry points: path globbing, gate
 * classification, Markdown rendering, CI incident fingerprints and the
 * incident run ledger. Nothing here performs I/O.
 */

import { createHash } from "node:crypto";

import type { AutomationConfig } from "./config.ts";
import type { WorkflowStep } from "./github-types.ts";

/** A workflow job as the gate and incident renderers see it. */
export interface NormalizedJob {
  name: string;
  /** `queued`, `in_progress` or `completed`. */
  status?: string | null | undefined;
  /** Set once the job is completed, for example `success` or `failure`. */
  conclusion?: string | null | undefined;
  /** Link to the job log; renderers fall back to the run link when it is missing. */
  htmlUrl?: string | null | undefined;
  steps?: readonly WorkflowStep[] | null | undefined;
}

/** The job fields that decide a workflow's gate state. */
export type JobOutcome = Pick<NormalizedJob, "status" | "conclusion">;

/**
 * One workflow run collected for a pull request head.
 *
 * @typeParam J - Job type; classification only reads status and conclusion.
 */
export interface WorkflowRunSummary<J extends JobOutcome = NormalizedJob> {
  workflowName: string;
  status?: string | null | undefined;
  conclusion?: string | null | undefined;
  /** Start of the run; the latest run of a workflow wins. */
  startedAt?: string | undefined;
  htmlUrl?: string | undefined;
  jobs?: readonly J[] | undefined;
}

/** Gate state of one required workflow. */
export type WorkflowState = "pending" | "failure" | "cancelled" | "success";

/**
 * A required workflow classified for the gate. A workflow without a run only
 * has its name, its state and (empty) failed jobs; `failedJobs` lists the
 * cancelled jobs when the state is `cancelled`.
 */
export type WorkflowResult<J extends JobOutcome = NormalizedJob> = Partial<WorkflowRunSummary<J>> & {
  name: string;
  state: WorkflowState;
  failedJobs: readonly J[];
};

/** Check-run status and conclusion of the aggregate gate. */
export type GateState =
  | { status: "completed"; conclusion: "success" | "failure" }
  | { status: "in_progress"; conclusion: null };

/** A path pattern that matches no tracked file, with the rules that use it. */
export interface DeadPathPattern {
  pattern: string;
  /** `label: <name>` or `workflow: <name>` for each referencing rule. */
  owners: string[];
}

/**
 * Identity and completion time of one workflow run attempt; see the ledger
 * notes below.
 */
export interface RunPoint {
  /** `<run id>.<attempt>`; attempt 0 is the legacy "some attempt" sentinel. */
  key: string;
  /** Completion time in seconds since the epoch, or null when unknown. */
  time: number | null;
}

/** `f` for a counted failure, `s` for a counted success. */
export type LedgerKind = "f" | "s";

/** A run attempt counted toward an incident. */
export interface LedgerEntry extends RunPoint {
  kind: LedgerKind;
}

/** Runs already counted toward an incident; see the ledger notes below. */
export interface IncidentLedger {
  /** Latest completion time among evicted entries; -1 when none were evicted. */
  floor: number;
  /** Counted run attempts, oldest first. */
  entries: LedgerEntry[];
}

/**
 * Machine-readable state stored in an incident issue body by releases before
 * state records; it seeds the baseline record when such an incident migrates.
 */
export interface IncidentState {
  /** Failures counted for this fingerprint, including before a reopen. */
  occurrences: number;
  /** Consecutive successes counted since the latest failure. */
  recoveryStreak: number;
  /** `awaiting_verification`, `recovering` or `recovered`. */
  verificationStatus: string;
  ledger: IncidentLedger;
  /** The newest counted failure, if any. */
  latestFailure: LedgerEntry | undefined;
  /**
   * Run id of the latest failure of an incident written before the ledger
   * existed; its completion time is unknown until the caller resolves it.
   */
  legacyFailureId: number | undefined;
}

/** The run fields that identify an attempt and date its completion. */
export interface RunTiming {
  id: number;
  run_attempt?: number | undefined;
  updated_at?: string | undefined;
  run_started_at?: string | undefined;
  created_at?: string | undefined;
}

/** Workflow and job conclusions that count as a failure. */
export const FAILED_CONCLUSIONS = ["failure", "timed_out", "action_required"] as const;

/** Workflow and job conclusions that count as cancelled. */
export const CANCELLED_CONCLUSIONS = ["cancelled", "stale"] as const;

function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

/**
 * Compiles a GitHub-style path glob: `*` matches within one path segment,
 * `**` across segments, and `**\/` also matches no directory at all.
 *
 * @param pattern - Repository-relative glob.
 * @returns A regular expression anchored to the whole path.
 */
export function globToRegex(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern.charAt(index);
    if (char !== "*") {
      source += escapeRegex(char);
      continue;
    }
    const isDouble = pattern[index + 1] === "*";
    if (!isDouble) {
      source += "[^/]*";
      continue;
    }
    index += 1;
    if (pattern[index + 1] === "/") {
      index += 1;
      source += "(?:.*/)?";
    } else {
      source += ".*";
    }
  }
  return new RegExp(`^${source}$`);
}

/**
 * `values.includes(value)` for a value that may be null or undefined.
 *
 * @param value - Candidate, for example a nullable API conclusion.
 * @param values - Accepted values.
 */
export function isOneOf(value: string | null | undefined, values: readonly string[]): boolean {
  return values.some((candidate) => candidate === value);
}

/** Whether `path` matches at least one glob in `patterns`. */
export function matchesAnyPath(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => globToRegex(pattern).test(path));
}

/**
 * Path patterns that match none of the given tracked files, with the label
 * rules and workflows that reference them. A renamed or deleted directory
 * would otherwise silently disable a label or a CI trigger. Patterns are
 * deduplicated across sections and reported in first-seen order.
 *
 * @param config - Configuration whose label rules and workflows are audited.
 * @param files - Tracked repository files.
 */
export function deadPathPatterns(
  config: Pick<AutomationConfig, "workflows"> & { labels: Pick<AutomationConfig["labels"], "rules"> },
  files: readonly string[],
): DeadPathPattern[] {
  const entries = [
    ...config.labels.rules.map((rule) => ({ kind: "label", owner: rule.label, paths: rule.paths })),
    ...config.workflows.map((workflow) => ({ kind: "workflow", owner: workflow.name, paths: workflow.paths })),
  ];
  const dead = new Map<string, DeadPathPattern>();
  for (const entry of entries) {
    for (const pattern of entry.paths) {
      if (files.some((file) => globToRegex(pattern).test(file))) continue;
      const owner = `${entry.kind}: ${entry.owner}`;
      const record = dead.get(pattern) ?? { pattern, owners: [] };
      if (!record.owners.includes(owner)) record.owners.push(owner);
      dead.set(pattern, record);
    }
  }
  return [...dead.values()];
}

/** Path-rule labels that apply to a set of changed files, in rule order. */
export function labelsForFiles(files: readonly string[], config: AutomationConfig): string[] {
  return config.labels.rules
    .filter((rule) => files.some((file) => matchesAnyPath(file, rule.paths)))
    .map((rule) => rule.label);
}

/** Names of the path-filtered workflows a set of changed files triggers. */
export function expectedWorkflows(files: readonly string[], config: AutomationConfig): string[] {
  return config.workflows
    .filter((workflow) => files.some((file) => matchesAnyPath(file, workflow.paths)))
    .map((workflow) => workflow.name);
}

/**
 * Classifies each expected workflow from its latest run. Failed jobs outrank
 * cancelled ones, which outrank the run conclusion, so a cancelled sibling job
 * never hides a real failure; a workflow without a run is pending.
 *
 * @param checkRuns - Collected runs; runs of other workflows are ignored.
 * @param expectedNames - Required workflows, in output order.
 */
export function classifyCheckRuns<J extends JobOutcome>(checkRuns: readonly WorkflowRunSummary<J>[], expectedNames: readonly string[]): WorkflowResult<J>[] {
  const byWorkflow = new Map<string, WorkflowRunSummary<J>>();
  for (const run of checkRuns) {
    if (!expectedNames.includes(run.workflowName)) continue;
    const current = byWorkflow.get(run.workflowName);
    if (!current || new Date(run.startedAt || 0) >= new Date(current.startedAt || 0)) byWorkflow.set(run.workflowName, run);
  }
  return expectedNames.map((name): WorkflowResult<J> => {
    const run = byWorkflow.get(name);
    if (!run) return { name, state: "pending", failedJobs: [] };
    const jobs = run.jobs || [];
    const failedJobs = jobs.filter((job) => isOneOf(job.conclusion, FAILED_CONCLUSIONS));
    const cancelledJobs = jobs.filter((job) => isOneOf(job.conclusion, CANCELLED_CONCLUSIONS));
    const unfinishedJobs = jobs.filter((job) => job.status !== "completed");
    if (failedJobs.length > 0) return { ...run, name, state: "failure", failedJobs };
    if (cancelledJobs.length > 0) return { ...run, name, state: "cancelled", failedJobs: cancelledJobs };
    if (isOneOf(run.conclusion, FAILED_CONCLUSIONS)) return { ...run, name, state: "failure", failedJobs: [] };
    if (isOneOf(run.conclusion, CANCELLED_CONCLUSIONS)) return { ...run, name, state: "cancelled", failedJobs: [] };
    if (run.status !== "completed" || unfinishedJobs.length > 0) return { ...run, name, state: "pending", failedJobs: [] };
    return { ...run, name, state: "success", failedJobs: [] };
  });
}

/**
 * The aggregate gate result: any failed or cancelled workflow fails it, any
 * pending workflow keeps it in progress, and otherwise (including no required
 * workflows at all) it succeeds.
 */
export function gateConclusion(workflows: readonly { state: WorkflowState }[]): GateState {
  if (workflows.some((workflow) => workflow.state === "failure" || workflow.state === "cancelled")) {
    return { status: "completed", conclusion: "failure" };
  }
  if (workflows.some((workflow) => workflow.state === "pending")) return { status: "in_progress", conclusion: null };
  return { status: "completed", conclusion: "success" };
}

function statusIcon(state: WorkflowState): string {
  if (state === "success") return "PASS";
  if (state === "pending") return "WAIT";
  if (state === "cancelled") return "CANCELLED";
  return "FAIL";
}

function failedStep(job: Pick<NormalizedJob, "steps">): string {
  return job.steps?.find((step) => step.conclusion === "failure")?.name || "See job log";
}

/**
 * Makes untrusted text safe inside a Markdown table cell: newlines become
 * spaces, pipes are escaped and angle brackets are dropped so the text cannot
 * open HTML or close a hidden marker comment.
 *
 * @param value - Any value; null and undefined render as `-`.
 */
export function escapeMarkdownCell(value: unknown): string {
  return String(value ?? "-").replace(/\r?\n/g, " ").replace(/\|/g, "\\|").replace(/[<>]/g, "");
}

/**
 * Configured hints whose pattern matches the names of failed jobs or their
 * steps; at most four.
 */
export function diagnosticHints(workflows: readonly Pick<WorkflowResult, "failedJobs">[], config: AutomationConfig): string[] {
  const text = workflows
    .flatMap((workflow) => workflow.failedJobs || [])
    .flatMap((job) => [job.name, ...((job.steps || []).map((step) => step.name))])
    .join(" ");
  return config.diagnosticHints
    .filter((hint) => new RegExp(hint.pattern, "i").test(text))
    .map((hint) => hint.message)
    .slice(0, 4);
}

/**
 * Renders the per-pull-request diagnostics comment. The comment starts with
 * the configured marker so it is found and updated in place.
 *
 * @param input.sha - Head commit the results belong to.
 * @param input.workflows - Classified required workflows.
 */
export function renderDiagnosticsComment({ sha, workflows }: { sha: string; workflows: readonly WorkflowResult[] }, config: AutomationConfig): string {
  const rows = workflows.map((workflow) => {
    const failed = workflow.failedJobs?.[0];
    const detail = failed ? `${escapeMarkdownCell(failed.name)}: ${escapeMarkdownCell(failedStep(failed))}` : "-";
    const url = failed?.htmlUrl || workflow.htmlUrl;
    return `| ${escapeMarkdownCell(workflow.name)} | ${statusIcon(workflow.state)} | ${url ? `[${detail}](${url})` : detail} |`;
  });
  const hints = diagnosticHints(workflows, config);
  const allPassed = workflows.every((workflow) => workflow.state === "success");
  const hintSection = hints.length > 0 ? `\n\n### Suggested checks\n\n${hints.map((hint) => `- ${hint}`).join("\n")}` : "";
  return `${config.gate.commentMarker}\n## ${allPassed ? "CI diagnostics resolved" : "CI diagnostics"} for \`${sha.slice(0, 12)}\`\n\n| Workflow | Result | First failing job/step |\n| --- | --- | --- |\n${rows.join("\n")}${hintSection}\n\n_This comment is updated in place for the latest PR head._`;
}

/**
 * Identifies a CI failure by workflow, branch and the set of failed job names,
 * so the same breakage on later runs maps to the same incident issue while a
 * different set of failing jobs opens a separate one.
 *
 * @returns 20 hex characters.
 */
export function incidentFingerprint({ workflowName, branch, failedJobs }: { workflowName: string; branch: string | null | undefined; failedJobs: readonly { name: string }[] }): string {
  const normalizedJobs = [...failedJobs].map((job) => job.name).sort().join("|");
  return createHash("sha256").update(`${workflowName}\n${branch}\n${normalizedJobs}`).digest("hex").slice(0, 20);
}

/** The hidden HTML comment that identifies an incident issue by fingerprint. */
export function incidentMarker(fingerprint: string, config: AutomationConfig): string {
  return `<!-- ${config.gate.incidentMarkerPrefix}:${fingerprint} -->`;
}

// Runs already counted toward an incident.
//
// A run point is its identity (`<id>.<attempt>`: a rerun keeps the id and
// increments the attempt) plus its completion time. Points are ordered by
// completion time, then id, then attempt; ids and attempts alone say nothing
// about when an attempt finished.
//
// Sweeps and redeliveries revisit runs in any order, so counting is decided by
// membership in the ledger: an older run that completes late is still new. The
// ledger keeps the newest entries; `floor` is the latest time among evicted
// ones, and anything at or before it counts as already seen. That bounds the
// ledger at the cost of possibly not counting a run that was never seen yet
// but finished before the floor, never of counting one twice. A completion
// time can be unknown (a legacy failure whose run is gone); such a point is
// ordered by id and attempt instead of being treated as the earliest.
//
// The ledger is rebuilt by replaying an incident's state records (see
// incident-log.ts). Releases before them stored it in the issue body as
// `<!-- aster-automation-ledger: <floor> | f:<id>.<attempt>@<seconds>,s:... -->`
// (`?` for an unknown time), which is still read to migrate such incidents.
const LEDGER_PATTERN = /<!-- aster-automation-ledger: (-?\d+) \| ([^>]*?) ?-->/;
const LEDGER_ENTRY = /^([fs]):(\d+\.\d+)@(\d+|\?)$/;
// Bounds the replayed ledger; the earlier body encoding needed it to stay well
// inside GitHub's 65536-character body limit, and replay keeps the same floor.
const LEDGER_LIMIT = 200;

/**
 * Whether a failure of `point` was already counted, including the legacy
 * sentinel `<id>.0` that stands for any attempt of the run.
 */
export function ledgerHasSeenFailure(ledger: IncidentLedger, point: RunPoint): boolean {
  const runId = point.key.split(".")[0];
  return ledgerHasSeen(ledger, point) || ledger.entries.some((entry) => entry.kind === "f" && entry.key === `${runId}.0`);
}

/** The ledger key `<id>.<attempt>` of a run; a run without an attempt is attempt 1. */
export function runKey(run: Pick<RunTiming, "id" | "run_attempt">): string {
  return `${run.id}.${run.run_attempt || 1}`;
}

/**
 * The run point of an attempt. A completed attempt's `updated_at` is its
 * completion time; the start and creation times are fallbacks, and a run
 * without any parsable time sorts as time 0.
 */
export function runPoint(run: RunTiming): RunPoint {
  const completed = Date.parse(run.updated_at || run.run_started_at || run.created_at || "");
  return { key: runKey(run), time: Number.isFinite(completed) ? Math.floor(completed / 1000) : 0 };
}

/**
 * Orders run points by completion time, then run id, then attempt. Time is
 * skipped when either side is unknown.
 *
 * @returns Negative, zero or positive, as for `Array.prototype.sort`.
 */
export function compareRunPoints(left: RunPoint, right: RunPoint): number {
  // Keys always have two numeric parts; NaN mirrors the arithmetic on a missing part.
  const [leftId = Number.NaN, leftAttempt = Number.NaN] = left.key.split(".").map(Number);
  const [rightId = Number.NaN, rightAttempt = Number.NaN] = right.key.split(".").map(Number);
  const byTime = left.time === null || right.time === null ? 0 : left.time - right.time;
  return byTime || leftId - rightId || leftAttempt - rightAttempt;
}

/** The newest point by {@link compareRunPoints}, or undefined for none. */
export function newestRunPoint<P extends RunPoint>(points: readonly P[]): P | undefined {
  return points.reduce<P | undefined>((newest, point) => (!newest || compareRunPoints(point, newest) > 0 ? point : newest), undefined);
}

/**
 * Reads the ledger comment from an incident body written by an earlier
 * release. Malformed entries are skipped rather than failing the whole
 * incident.
 *
 * @returns The ledger, or null when the body has none (a legacy incident).
 */
export function parseIncidentLedger(body: string | null | undefined): IncidentLedger | null {
  const match = LEDGER_PATTERN.exec(body || "");
  if (!match) return null;
  // Both groups always participate in a match.
  const entries = (match[2] ?? "").split(",").flatMap((raw): LedgerEntry[] => {
    const entry = LEDGER_ENTRY.exec(raw.trim());
    if (!entry) return [];
    // LEDGER_ENTRY only matches the kinds `f` and `s`.
    const kind: LedgerKind = entry[1] === "f" ? "f" : "s";
    return [{ kind, key: entry[2] ?? "", time: entry[3] === "?" ? null : Number(entry[3]) }];
  });
  return { floor: Number(match[1]), entries };
}

/** Whether `point` was counted, or completed at or before the ledger floor. */
export function ledgerHasSeen(ledger: IncidentLedger, point: RunPoint): boolean {
  return (point.time !== null && point.time <= ledger.floor) || ledger.entries.some((entry) => entry.key === point.key);
}

/**
 * Records `point` and evicts the oldest entries beyond the limit, raising the
 * floor to the latest evicted completion time.
 *
 * @returns A new ledger; the input is not modified.
 */
export function recordInLedger(ledger: IncidentLedger, kind: LedgerKind, point: RunPoint): IncidentLedger {
  const entries = [...ledger.entries, { kind, ...point }].sort(compareRunPoints);
  const evicted = entries.splice(0, Math.max(0, entries.length - LEDGER_LIMIT));
  const floor = Math.max(ledger.floor, ...evicted.flatMap((entry) => (entry.time === null ? [] : [entry.time])));
  return { floor, entries };
}

/**
 * One failed job of an incident as it is recorded and rendered: its name, the
 * name of its first failed step and its log link.
 */
export interface IncidentJob {
  name: string;
  /** The first failed step, or `See job log` when no step failed. */
  failedStep: string;
  /** Link to the job log; null renders the run link instead. */
  url: string | null;
}

/** The recorded form of a failed job; see {@link IncidentJob}. */
export function incidentJob(job: NormalizedJob): IncidentJob {
  return { name: job.name, failedStep: failedStep(job), url: job.htmlUrl || null };
}

/**
 * Marks an incident body as a summary rendered from the incident's state
 * records (see incident-log.ts). A body without it was written by an earlier
 * release and still holds the authoritative state itself.
 */
export const INCIDENT_SUMMARY_MARKER = "<!-- aster-automation-incident-summary: v1 -->";

/** Whether `body` is a summary rendered from state records. */
export function isIncidentSummary(body: string | null | undefined): boolean {
  return body?.includes(INCIDENT_SUMMARY_MARKER) === true;
}

/** Content of an incident issue body. */
export interface IncidentBodyInput {
  fingerprint: string;
  workflowName: string;
  /** Head branch of the run; rendered as text even when GitHub omits it. */
  branch: string | null | undefined;
  /** Link to the latest failing run. */
  runUrl: string | null | undefined;
  /** Commit of the latest failing run. */
  sha: string | null | undefined;
  failedJobs: readonly IncidentJob[];
  /** Defaults to 1. */
  occurrences?: number;
  /** Defaults to 0. */
  recoveryStreak?: number;
  /** Defaults to `awaiting_verification`. */
  verificationStatus?: string;
  /** Head of the incident's branch, recorded by repository reconciliation. */
  latestBranchCommit?: string | undefined;
}

/**
 * Renders an incident issue summary. The table rows are matched by
 * `incidentMatchesWorkflow` and repository reconciliation, and parsed back by
 * {@link parseIncidentState} for bodies written by earlier releases, so their
 * wording is part of the stored format.
 */
export function renderIncidentBody({ fingerprint, workflowName, branch, runUrl, sha, failedJobs, occurrences = 1, recoveryStreak = 0, verificationStatus = "awaiting_verification", latestBranchCommit }: IncidentBodyInput, config: AutomationConfig): string {
  const target = config.incidents.recoverySuccesses;
  const link = (label: string, url: string | null | undefined): string => (url ? `[${label}](${url})` : "-");
  const rows = failedJobs.map((job) => `| ${escapeMarkdownCell(job.name)} | ${escapeMarkdownCell(job.failedStep)} | ${link("logs", job.url || runUrl)} |`);
  const branchCommit = latestBranchCommit ? `| Latest branch commit | \`${escapeMarkdownCell(latestBranchCommit)}\` |\n` : "";
  return `${incidentMarker(fingerprint, config)}\n${INCIDENT_SUMMARY_MARKER}\n## CI failure\n\n| Field | Value |\n| --- | --- |\n| Workflow | ${escapeMarkdownCell(workflowName)} |\n| Branch | \`${escapeMarkdownCell(branch)}\` |\n| Commit | \`${escapeMarkdownCell(sha)}\` |\n${branchCommit}| Latest run | ${link("open run", runUrl)} |\n| Occurrences | ${occurrences} |\n| Recovery streak | ${recoveryStreak} / ${target} |\n| Verification status | ${escapeMarkdownCell(verificationStatus)} |\n\n### Failed jobs\n\n| Job | Failed step | Details |\n| --- | --- | --- |\n${rows.join("\n")}\n\nThis issue is updated by trusted automation and closes after ${target} consecutive successful runs of the same workflow and branch. Its state is recorded in the automation's comments below; this summary is regenerated from them.`;
}

/**
 * Parses the state an earlier release stored in an incident issue body: the
 * occurrence and recovery rows, and the run ledger when present.
 */
export function parseIncidentState(body: string): IncidentState {
  const occurrences = Number(body.match(/\| Occurrences \| (\d+) \|/)?.[1] || 0);
  const recoveryStreak = Number(body.match(/\| Recovery streak \| (\d+) \/ \d+ \|/)?.[1] || 0);
  const verificationStatus = body.match(/\| Verification status \| ([^|]+) \|/)?.[1]?.trim() || "awaiting_verification";
  // An incident written before the ledger existed only knows its latest run
  // link; seed it as a counted failure with an unknown completion time so the
  // baseline record keeps it. The failing attempt is unknown, so the key
  // uses the sentinel attempt 0 ("some attempt of this run"); a failure of any
  // attempt of that run is treated as counted, while a successful rerun still
  // orders after it. `legacyFailureId` lets the caller resolve the real time.
  const legacyFailure = body.match(/\| Latest run \| \[open run\]\([^)]*\/runs\/(\d+)/)?.[1];
  const parsed = parseIncidentLedger(body);
  const ledger: IncidentLedger = parsed
    ?? { floor: -1, entries: legacyFailure ? [{ kind: "f", key: `${legacyFailure}.0`, time: null }] : [] };
  const legacyFailureId = !parsed && legacyFailure ? Number(legacyFailure) : undefined;
  const latestFailure = newestRunPoint(ledger.entries.filter((entry) => entry.kind === "f"));
  return { occurrences, recoveryStreak, verificationStatus, ledger, latestFailure, legacyFailureId };
}

/**
 * Heuristic for failures caused by the runner or external services rather
 * than the code, from job and step names.
 */
export function isInfrastructureFailure(failedJobs: readonly Pick<NormalizedJob, "name" | "steps">[]): boolean {
  const content = failedJobs.flatMap((job) => [job.name, ...((job.steps || []).map((step) => step.name))]).join(" ").toLowerCase();
  return /runner|docker availability|disk|network|timeout|rate limit|connection reset/.test(content);
}

/**
 * Whether an incident body belongs to `workflowName` on `branch`, whatever
 * its fingerprint; recovery and regressions apply to all such incidents.
 */
export function incidentMatchesWorkflow(issueBody: string | null | undefined, workflowName: string, branch: string | null | undefined): issueBody is string {
  return typeof issueBody === "string" &&
    issueBody.includes(`| Workflow | ${escapeMarkdownCell(workflowName)} |`) &&
    issueBody.includes(`| Branch | \`${escapeMarkdownCell(branch)}\` |`);
}
