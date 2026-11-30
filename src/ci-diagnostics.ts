/**
 * The `ci-diagnostics` entry point, run for every completed source workflow.
 *
 * For a pull request run it recomputes the aggregate gate, the gate labels,
 * the diagnostics comment and readiness of every open pull request at the
 * run's head. For a default-branch or scheduled run it maintains fingerprinted
 * CI incident issues: failures open, update or reopen them, and consecutive
 * successes close them. Every write is idempotent, so redelivered or
 * reordered events and scheduled reconciliation converge on the same state.
 */

import {
  FAILED_CONCLUSIONS,
  classifyCheckRuns,
  expectedWorkflows,
  gateConclusion,
  incidentFingerprint,
  incidentMarker,
  compareRunPoints,
  incidentMatchesWorkflow,
  isOneOf,
  isInfrastructureFailure,
  parseIncidentState,
  renderDiagnosticsComment,
  ledgerHasSeen,
  ledgerHasSeenFailure,
  newestRunPoint,
  parseIncidentLedger,
  recordInLedger,
  renderIncidentBody,
  runKey,
  runPoint,
  withIncidentLedger,
} from "./automation-core.ts";
import type { GateState, IncidentState, NormalizedJob, WorkflowResult, WorkflowRunSummary } from "./automation-core.ts";
import type { AutomationConfig } from "./config.ts";
import { isHttpError } from "./github-client.ts";
import type { GitHubApi } from "./github-client.ts";
import { checkRunUpdate, hasWorkflowName } from "./github-types.ts";
import type { ActionEvent, CheckRunRequest, Issue, IssueWithBody, NamedWorkflowRun, PullReference, PullRequest, WorkflowJob } from "./github-types.ts";
import { applyLabels, labelNames } from "./labels.ts";
import { updateReadinessOrError } from "./pr-readiness.ts";
import type { ReadinessOutcome } from "./pr-readiness.ts";

/**
 * The client this module needs. GraphQL is optional: without it, pull request
 * runs skip the readiness check, which needs GraphQL review data.
 */
export type CiClient = Omit<GitHubApi, "graphql"> & Partial<Pick<GitHubApi, "graphql">>;

function hasGraphql(client: CiClient): client is GitHubApi {
  return typeof client.graphql === "function";
}

/** Result of reconciling one pull request's gate, labels and diagnostics comment. */
export interface PullGateResult {
  outcome: "reconciled_pull_gate";
  pull: number;
  /** Head commit the gate was computed for. */
  sha: string;
  gate: GateState;
  workflows: WorkflowResult[];
}

/** Result of one `ci-diagnostics` run, discriminated by `outcome`. */
export type CiDiagnosticsResult =
  | {
    /** A pull request run; one gate result (and readiness outcome) per open pull request at its head. */
    outcome: "reconciled_pull";
    sourceRun: number;
    results: (PullGateResult | ReadinessOutcome)[];
  }
  | {
    /**
     * `routing_anomaly`: a pull request run with no open pull request at its
     * head (left for scheduled reconciliation); `ignored_non_default_branch`:
     * a push to another branch.
     */
    outcome: "routing_anomaly" | "ignored_non_default_branch";
    sourceRun: number;
    headSha: string;
    headBranch: string | null | undefined;
  }
  | {
    outcome: "reconciled_default_branch_incident";
    sourceRun: number;
    conclusion: string | null | undefined;
    /** Run keys (`<id>.<attempt>`) whose failure or success was processed. */
    sweptRuns: string[];
  };

function normalizeJob(job: WorkflowJob): NormalizedJob {
  return { name: job.name, status: job.status, conclusion: job.conclusion, htmlUrl: job.html_url, steps: job.steps || [] };
}

// The workflow runs behind the check runs of `sha`, limited to the expected
// workflows. Check runs are the only per-commit index that includes runs from
// forks; the run itself is read to get the workflow name and status.
async function collectWorkflowRuns(client: CiClient, sha: string, expectedNames: readonly string[], config: AutomationConfig): Promise<WorkflowRunSummary[]> {
  const checkRuns = await client.listCheckRuns(sha);
  const workflowRuns = new Map<number, WorkflowRunSummary>();
  for (const check of checkRuns) {
    const details = check.details_url || "";
    const match = details.match(/\/actions\/runs\/(\d+)/);
    if (!match) continue;
    const runId = Number(match[1]);
    if (workflowRuns.has(runId)) continue;
    const run = await client.getWorkflowRun(runId);
    // A run without a workflow name cannot be one of the expected workflows.
    if (!hasWorkflowName(run) || !expectedNames.includes(run.name) || run.head_sha !== sha) continue;
    const jobs = (await client.listWorkflowRunJobs(runId))
      // A workflow may host the gate job itself; it must not gate on itself.
      .filter((job) => job.name !== config.gate.name)
      .map(normalizeJob);
    workflowRuns.set(runId, {
      workflowName: run.name,
      status: run.status,
      conclusion: run.conclusion,
      startedAt: run.run_started_at || run.created_at,
      htmlUrl: run.html_url,
      jobs,
    });
  }
  return [...workflowRuns.values()];
}

// Publishes the aggregate gate for `sha`. A completed check run is never
// reopened (GitHub would keep the earlier conclusion visible in branch
// protection); a changed result creates a new run, which supersedes it by id.
async function upsertGate(client: CiClient, sha: string, workflows: readonly WorkflowResult[], config: AutomationConfig): Promise<unknown> {
  const state = gateConclusion(workflows);
  const existing = (await client.listCheckRuns(sha))
    .filter((run) => run.name === config.gate.name)
    .sort((left, right) => right.id - left.id)[0];
  const body: CheckRunRequest = {
    name: config.gate.name,
    head_sha: sha,
    status: state.status,
    output: {
      title: state.conclusion === "success" ? "Required CI completed" : state.conclusion === "failure" ? "Required CI failed" : "Waiting for required CI",
      summary: workflows.length === 0
        ? "No path-filtered CI workflows are required for this change."
        : workflows.map((workflow) => `${workflow.name}: ${workflow.state}`).join("\n"),
    },
  };
  if (state.conclusion) body.conclusion = state.conclusion;
  if (existing) {
    if (existing.status === "completed") {
      if (state.status === "completed" && existing.conclusion === state.conclusion) return existing;
      return client.createCheckRun(body);
    }
    try {
      return await client.updateCheckRun(existing.id, checkRunUpdate(body));
    } catch (error) {
      // A gate created by another GitHub App (for example before an identity
      // cutover) cannot be updated; a new authoritative gate supersedes it.
      if (!isHttpError(error, 403)) throw error;
      return client.createCheckRun(body);
    }
  }
  return client.createCheckRun(body);
}

/**
 * Recomputes the gate, gate labels and diagnostics comment of one pull
 * request from its current head.
 *
 * @param client - API client.
 * @param pull - The pull request; its current state is read again.
 * @param config - Automation configuration.
 * @returns The gate result.
 * @throws Error from the API; partial writes are repaired by the next run.
 */
export async function reconcilePullDiagnostics(client: CiClient, pull: PullReference, config: AutomationConfig): Promise<PullGateResult> {
  const current = await client.getPull(pull.number);
  const sha = current.head.sha;
  const files = (await client.listPullFiles(pull.number)).map((file) => file.filename);
  const expected = expectedWorkflows(files, config);
  const workflows = classifyCheckRuns(await collectWorkflowRuns(client, sha, expected, config), expected);
  const gateState = gateConclusion(workflows);
  await upsertGate(client, sha, workflows, config);
  const snapshot = current.labels.map((label) => label.name);
  const labels = snapshot.filter((label) => ![config.gate.runningLabel, config.gate.passedLabel].includes(label));
  if (gateState.status === "in_progress") labels.push(config.gate.runningLabel);
  if (expected.length > 0 && gateState.conclusion === "success") labels.push(config.gate.passedLabel);
  // Only the gate labels change; labels PR automation manages are untouched.
  await applyLabels(client, current.number, snapshot, labels);
  const comments = await client.listIssueComments(pull.number);
  const existing = comments.find((comment) => comment.body?.includes(config.gate.commentMarker));
  const body = renderDiagnosticsComment({ sha, workflows }, config);
  if (existing) await client.updateIssueComment(existing.id, body);
  else await client.createIssueComment(pull.number, body);
  return { outcome: "reconciled_pull_gate", pull: current.number, sha, gate: gateState, workflows };
}

function recoveryPattern(config: AutomationConfig): RegExp {
  return new RegExp(`\\| Recovery streak \\| \\d+ \\/ ${config.incidents.recoverySuccesses} \\|`);
}

// The most recently updated issue, then the highest number.
function newestIssue<I extends Issue>(first: I, second: I): I {
  const firstUpdated = Date.parse(first.updated_at || first.created_at || "0");
  const secondUpdated = Date.parse(second.updated_at || second.created_at || "0");
  if (firstUpdated !== secondUpdated) return firstUpdated > secondUpdated ? first : second;
  return first.number > second.number ? first : second;
}

// The incident issue for a fingerprint: the newest open one, otherwise the
// newest closed one, which is reopened instead of creating a duplicate.
function reusableIncident(issues: readonly Issue[], marker: string): IssueWithBody | null {
  const matching = issues.filter((issue): issue is IssueWithBody => !issue.pull_request && issue.body?.includes(marker) === true);
  const open = matching.filter((issue) => issue.state === "open");
  const candidates = open.length > 0 ? open : matching;
  return candidates.length > 0 ? candidates.reduce(newestIssue) : null;
}

// Parses an incident and resolves the completion time of a legacy failure,
// which the issue body never recorded. A run that can no longer be read keeps
// an unknown time and is ordered by id and attempt.
async function incidentState(client: CiClient, body: string): Promise<IncidentState> {
  const state = parseIncidentState(body);
  if (state.legacyFailureId === undefined) return state;
  // The run's latest attempt may be a rerun that finished later; use the
  // newest attempt that failed. Only a missing run (404) leaves the time
  // unknown; any other error propagates so the event is retried instead of
  // recording `?` permanently.
  let time: number | null = null;
  try {
    const latest = await client.getWorkflowRun(state.legacyFailureId);
    for (let attempt = latest.run_attempt || 1; attempt >= 1; attempt -= 1) {
      const run = attempt === (latest.run_attempt || 1) ? latest : await client.getWorkflowRunAttempt(state.legacyFailureId, attempt);
      if (isOneOf(run.conclusion, FAILED_CONCLUSIONS)) {
        time = runPoint(run).time;
        break;
      }
    }
  } catch (error) {
    if (!isHttpError(error, 404)) throw error;
  }
  const entries = state.ledger.entries.map((entry) => (entry.time === null && entry.kind === "f" ? { ...entry, time } : entry));
  const ledger = { ...state.ledger, entries };
  return { ...state, ledger, latestFailure: newestRunPoint(entries.filter((entry) => entry.kind === "f")) };
}

// Counts a failed run attempt toward its fingerprinted incident.
async function updateIncidentOnFailure(client: CiClient, run: NamedWorkflowRun, jobs: readonly NormalizedJob[], config: AutomationConfig): Promise<void> {
  const failedJobs = jobs.filter((job) => isOneOf(job.conclusion, FAILED_CONCLUSIONS));
  // A run can fail without a failed job (for example a workflow syntax error
  // or a required approval); it still gets an incident.
  if (failedJobs.length === 0) failedJobs.push({
    name: "Workflow-level failure",
    status: run.status,
    conclusion: run.conclusion,
    htmlUrl: run.html_url,
    steps: [],
  });
  const fingerprint = incidentFingerprint({ workflowName: run.name, branch: run.head_branch, failedJobs });
  const marker = incidentMarker(fingerprint, config);
  const issues = await client.listIssues("all", [config.incidents.failureLabel]);
  const relatedIssues = issues.filter((issue): issue is IssueWithBody => issue.state === "open" && !issue.pull_request && incidentMatchesWorkflow(issue.body, run.name, run.head_branch));
  const existing = reusableIncident(issues, marker);
  const state: Pick<IncidentState, "occurrences" | "recoveryStreak" | "ledger"> = existing
    ? await incidentState(client, existing.body)
    : { occurrences: 0, recoveryStreak: 0, ledger: { floor: -1, entries: [] } };
  const point = runPoint(run);
  // A failure is counted once, whatever order sweeps and redeliveries visit
  // it in; an already counted run changes nothing, including other incidents.
  if (ledgerHasSeenFailure(state.ledger, point)) return;
  const ledger = recordInLedger(state.ledger, "f", point);
  const newest = newestRunPoint(state.ledger.entries);
  if (existing && newest && compareRunPoints(point, newest) < 0) {
    // A failure that completed before runs already counted (it arrived late)
    // is a real occurrence, but it must not reset recovery, reopen the
    // incident or replace its latest run.
    const occurrences = state.occurrences + 1;
    const body = withIncidentLedger(
      existing.body.replace(/\| Occurrences \| \d+ \|/, `| Occurrences | ${occurrences} |`),
      ledger,
    );
    // The label goes first: once the ledger records this run, a retry stops
    // early and would never add it.
    if (occurrences >= config.incidents.flakyOccurrences) {
      const snapshot = labelNames(existing.labels);
      await applyLabels(client, existing.number, snapshot, [...snapshot, config.incidents.flakyLabel]);
    }
    await client.updateIssue(existing.number, { body });
    return;
  }
  const body = renderIncidentBody({
    fingerprint,
    workflowName: run.name,
    branch: run.head_branch,
    runUrl: run.html_url,
    sha: run.head_sha,
    failedJobs,
    occurrences: state.occurrences + 1,
    recoveryStreak: 0,
    verificationStatus: "awaiting_verification",
    ledger,
  }, config);
  const labels = [config.incidents.failureLabel];
  if (isInfrastructureFailure(failedJobs)) labels.push(config.incidents.infrastructureLabel);
  if (state.occurrences + 1 >= config.incidents.flakyOccurrences) labels.push(config.incidents.flakyLabel);
  // Any new failure of the workflow and branch restarts the recovery of its
  // other incidents: recovery needs consecutive successes of the workflow.
  for (const issue of relatedIssues) {
    if (issue.number === existing?.number) continue;
    // A failure that completed before runs this incident already counted does
    // not reset its recovery.
    const relatedNewest = newestRunPoint(parseIncidentLedger(issue.body)?.entries || []);
    if (relatedNewest && compareRunPoints(point, relatedNewest) < 0) continue;
    const resetBody = issue.body.replace(recoveryPattern(config), `| Recovery streak | 0 / ${config.incidents.recoverySuccesses} |`);
    if (resetBody !== issue.body) await client.updateIssue(issue.number, { body: resetBody });
  }
  if (existing) {
    await client.updateIssue(existing.number, {
      body,
      labels,
      ...(existing.state === "closed" ? { state: "open", state_reason: "reopened" } as const : {}),
    });
  }
  else await client.createIssue({ title: `[CI] ${run.name} failed on ${run.head_branch}`, body, labels });
}

// Counts a successful run attempt toward the recovery of every open incident
// of its workflow and branch, closing those that reach the success streak.
async function updateIncidentOnSuccess(client: CiClient, run: NamedWorkflowRun, config: AutomationConfig): Promise<void> {
  const issues = await client.listOpenIssues([config.incidents.failureLabel]);
  const matching = issues.filter((issue): issue is IssueWithBody => !issue.pull_request && incidentMatchesWorkflow(issue.body, run.name, run.head_branch));
  for (const issue of matching) {
    const state = await incidentState(client, issue.body);
    const point = runPoint(run);
    // Count each success once, and only when it completed after the newest
    // counted failure; a successful rerun of the failing run counts.
    if (ledgerHasSeen(state.ledger, point)) continue;
    if (state.latestFailure && compareRunPoints(point, state.latestFailure) <= 0) continue;
    const nextStreak = state.recoveryStreak + 1;
    let body = issue.body.replace(
      recoveryPattern(config),
      `| Recovery streak | ${nextStreak} / ${config.incidents.recoverySuccesses} |`,
    );
    const recovered = nextStreak >= config.incidents.recoverySuccesses;
    if (/\| Verification status \|/.test(body)) {
      body = body.replace(/\| Verification status \| [^|]+ \|/, `| Verification status | ${recovered ? "recovered" : "recovering"} |`);
    } else {
      body = body.replace("| Recovery streak |", `| Verification status | ${recovered ? "recovered" : "recovering"} |\n| Recovery streak |`);
    }
    body = withIncidentLedger(body, recordInLedger(state.ledger, "s", point));
    await client.updateIssue(issue.number, {
      body,
      state: recovered ? "closed" : "open",
      state_reason: recovered ? "completed" : undefined,
    });
  }
}

/**
 * Runs the `ci-diagnostics` mode.
 *
 * @param input.client - API client.
 * @param input.event - A `workflow_run` event, or a `workflow_dispatch` event
 *   with a `workflow_run_id` input to replay a historical run.
 * @param input.config - Automation configuration.
 * @returns What was reconciled.
 * @throws Error when the event names no run, or from the API.
 */
export async function runCiDiagnostics({ client, event, config }: { client: CiClient; event: ActionEvent; config: AutomationConfig }): Promise<CiDiagnosticsResult> {
  for (const [name, definition] of Object.entries(config.labels.definitions)) await client.ensureLabel(name, definition);
  const dispatchedRunId = event.inputs?.workflow_run_id;
  const numericRunId = Number(dispatchedRunId);
  if (!event.workflow_run && (!Number.isInteger(numericRunId) || numericRunId <= 0)) {
    throw new Error("workflow_run payload or a positive workflow_run_id is required");
  }
  const run = event.workflow_run || await client.getWorkflowRun(numericRunId);
  if (!run) throw new Error("workflow_run payload is required");
  let candidates: readonly PullReference[] = run.pull_requests && run.pull_requests.length > 0 ? run.pull_requests : await client.listPullsForCommit(run.head_sha);
  // GitHub omits both the run and the commit association for fork pull
  // requests; find them by head owner and branch instead.
  if (candidates.length === 0 && run.event === "pull_request") {
    const headOwner = run.head_repository?.owner?.login;
    if (headOwner && run.head_branch) candidates = await client.listOpenPullsByHead(headOwner, run.head_branch);
  }
  const openPulls: PullRequest[] = [];
  for (const candidate of candidates) {
    const pull = await client.getPull(candidate.number);
    // A pull request that has moved to another head is handled by that head's runs.
    if (pull.state === "open" && pull.head.sha === run.head_sha) openPulls.push(pull);
  }
  if (openPulls.length > 0 && run.event === "pull_request") {
    const results: (PullGateResult | ReadinessOutcome)[] = [];
    for (const pull of openPulls) {
      results.push(await reconcilePullDiagnostics(client, pull, config));
      if (hasGraphql(client)) results.push(await updateReadinessOrError(client, pull, config));
    }
    return { outcome: "reconciled_pull", sourceRun: run.id, results };
  }
  if (!event.repository) throw new Error("repository payload is required");
  const repositoryDefaultBranch = event.repository.default_branch;
  if (run.event !== "schedule" && run.head_branch !== repositoryDefaultBranch) {
    return {
      outcome: run.event === "pull_request" ? "routing_anomaly" : "ignored_non_default_branch",
      sourceRun: run.id,
      headSha: run.head_sha,
      headBranch: run.head_branch,
    };
  }
  // Callers serialize diagnostics per head SHA, and GitHub keeps at most one
  // pending run per concurrency group: an event can be dropped. Every event
  // therefore sweeps all completed default-branch runs of the configured
  // workflows for its SHA; the event that displaced another still runs and
  // covers it. Failure and success handling are idempotent per run.
  // Incidents are identified by workflow name, so runs without one (the
  // source run included) are not swept.
  const names = new Set(config.workflows.map((workflow) => workflow.name));
  if (hasWorkflowName(run)) names.add(run.name);
  // Keyed by id and attempt: the listing returns each run's latest attempt,
  // while the event may describe an earlier one; both are processed.
  const runs = new Map<string, NamedWorkflowRun>();
  for (const sibling of await client.listWorkflowRunsForSha(run.head_sha)) {
    if (!hasWorkflowName(sibling) || !names.has(sibling.name) || sibling.status !== "completed" || sibling.event === "pull_request") continue;
    if (sibling.event !== "schedule" && sibling.head_branch !== repositoryDefaultBranch) continue;
    runs.set(runKey(sibling), sibling);
  }
  if (hasWorkflowName(run) && !runs.has(runKey(run))) runs.set(runKey(run), run);
  const swept: string[] = [];
  for (const candidate of [...runs.values()].sort((left, right) => compareRunPoints(runPoint(left), runPoint(right)))) {
    if (isOneOf(candidate.conclusion, FAILED_CONCLUSIONS)) {
      // The failed jobs of this attempt, not of a later rerun, define the
      // incident fingerprint.
      const jobs = (await client.listWorkflowRunAttemptJobs(candidate.id, candidate.run_attempt || 1)).map(normalizeJob);
      await updateIncidentOnFailure(client, candidate, jobs, config);
    } else if (candidate.conclusion === "success") {
      await updateIncidentOnSuccess(client, candidate, config);
    } else {
      continue;
    }
    swept.push(runKey(candidate));
  }
  return { outcome: "reconciled_default_branch_incident", sourceRun: run.id, conclusion: run.conclusion, sweptRuns: swept };
}
