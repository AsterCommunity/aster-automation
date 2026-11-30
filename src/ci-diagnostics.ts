/**
 * The `ci-diagnostics` entry point, run for every completed source workflow.
 *
 * For a pull request run it recomputes the aggregate gate, the gate labels,
 * the diagnostics comment and readiness of every open pull request at the
 * run's head. For a default-branch or scheduled run it maintains fingerprinted
 * CI incident issues: failures open, update or reopen them, and consecutive
 * successes close them. Incident state is kept in append-only state records
 * (see incident-log.ts), so concurrent events for different commits never
 * overwrite each other's counts. Every write is idempotent, so redelivered or
 * reordered events and scheduled reconciliation converge on the same state.
 */

import {
  FAILED_CONCLUSIONS,
  classifyCheckRuns,
  compareRunPoints,
  expectedWorkflows,
  gateConclusion,
  incidentFingerprint,
  incidentJob,
  incidentMarker,
  incidentMatchesWorkflow,
  isIncidentSummary,
  isInfrastructureFailure,
  isOneOf,
  parseIncidentState,
  renderDiagnosticsComment,
  renderIncidentBody,
  runKey,
  runPoint,
} from "./automation-core.ts";
import type { GateState, NormalizedJob, WorkflowResult, WorkflowRunSummary } from "./automation-core.ts";
import type { AutomationConfig } from "./config.ts";
import { isHttpError } from "./github-client.ts";
import type { GitHubApi } from "./github-client.ts";
import { checkRunUpdate, hasWorkflowName } from "./github-types.ts";
import type { ActionEvent, CheckRunRequest, Issue, IssueRequest, IssueWithBody, NamedWorkflowRun, PullReference, PullRequest, WorkflowJob } from "./github-types.ts";
import {
  EMPTY_BASELINE,
  applyIncidentEvent,
  deriveIncident,
  encodeIncidentRecord,
  failureDetailsFromBody,
  firstRecordId,
  initialIncident,
  readIncidentLog,
} from "./incident-log.ts";
import type { DerivedIncident, IncidentBaseline, IncidentEffect, IncidentEvent } from "./incident-log.ts";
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

// Incident state lives in append-only state records (see incident-log.ts);
// the issue body is a summary rendered from them. A writer reads the records,
// decides with the replayed state whether its run changes anything, appends a
// record when it does, and then refreshes the summary from all records.

// What identifies an incident: its fingerprint and the workflow and branch it
// tracks. Constant for the life of the issue.
interface IncidentIdentity {
  fingerprint: string;
  workflowName: string;
  branch: string | null | undefined;
}

// An incident as one writer read it.
interface IncidentView {
  number: number;
  /** Issue state when it was listed. */
  state: string | undefined;
  /** Body when it was listed, or as this writer created it. */
  body: string;
  labels: string[];
  identity: IncidentIdentity;
  /** The baseline record, or the state migrated from an earlier release's body. */
  baseline: IncidentBaseline;
  /** Whether `baseline` was migrated from the body and has no record yet. */
  baselinePending: boolean;
  derived: DerivedIncident;
}

// Comment id assumed for a record that is about to be appended: it will come
// after every record read so far.
const NEXT_RECORD = Number.MAX_SAFE_INTEGER;

// How many times one writer re-renders a summary because other writers kept
// appending records; each writer's own records are safe either way.
const SUMMARY_REWRITES = 5;

function incidentFingerprintOf(body: string, config: AutomationConfig): string | null {
  // The prefix is validated to letters, digits and hyphens.
  return new RegExp(`<!-- ${config.gate.incidentMarkerPrefix}:([0-9a-f]+) -->`).exec(body)?.[1] ?? null;
}

function describeRun(run: NamedWorkflowRun): string {
  const label = `run ${run.id}, attempt ${run.run_attempt || 1}`;
  return run.html_url ? `[${label}](${run.html_url})` : label;
}

// The state an earlier release stored in the body, as a baseline. A legacy
// failure (from before the run ledger) never had its completion time
// recorded; it is resolved here once and kept in the baseline record. A run
// that can no longer be read keeps an unknown time and is ordered by id and
// attempt.
async function bodyBaseline(client: CiClient, issue: IssueWithBody, config: AutomationConfig): Promise<IncidentBaseline> {
  const state = parseIncidentState(issue.body);
  let { ledger } = state;
  if (state.legacyFailureId !== undefined) {
    // The run's latest attempt may be a rerun that finished later; use the
    // newest attempt that failed. Only a missing run (404) leaves the time
    // unknown; any other error propagates so the event is retried instead of
    // recording an unknown time permanently.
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
    ledger = { ...ledger, entries: ledger.entries.map((entry) => (entry.time === null && entry.kind === "f" ? { ...entry, time } : entry)) };
  }
  return {
    occurrences: state.occurrences,
    recoveryStreak: state.recoveryStreak,
    verificationStatus: state.verificationStatus,
    open: issue.state !== "closed",
    ledger,
    latest: failureDetailsFromBody(issue.body, labelNames(issue.labels).includes(config.incidents.infrastructureLabel)),
  };
}

async function readIncident(client: CiClient, issue: IssueWithBody, identity: IncidentIdentity, config: AutomationConfig): Promise<IncidentView> {
  const log = readIncidentLog(await client.listIssueComments(issue.number));
  // A body without the summary marker was written by an earlier release and
  // holds the state itself, until a baseline record copies it.
  const migrating = log.baseline === undefined && !isIncidentSummary(issue.body);
  const baseline = log.baseline ?? (migrating ? await bodyBaseline(client, issue, config) : EMPTY_BASELINE);
  return {
    number: issue.number,
    state: issue.state,
    body: issue.body,
    labels: labelNames(issue.labels),
    identity,
    baseline,
    baselinePending: migrating,
    derived: deriveIncident(baseline, log.events, config.incidents.recoverySuccesses),
  };
}

function renderSummary(view: Pick<IncidentView, "identity" | "body">, derived: DerivedIncident, config: AutomationConfig): string {
  return renderIncidentBody({
    ...view.identity,
    runUrl: derived.latest?.runUrl,
    sha: derived.latest?.sha,
    failedJobs: derived.latest?.failedJobs ?? [],
    occurrences: derived.occurrences,
    recoveryStreak: derived.recoveryStreak,
    verificationStatus: derived.verificationStatus,
    // Written by repository reconciliation; kept so the two do not fight.
    latestBranchCommit: view.body.match(/\| Latest branch commit \| `([^`]+)` \|/)?.[1],
  }, config);
}

function stateRequest(derived: Pick<DerivedIncident, "open">, listedState: string | undefined): IssueRequest {
  if (!derived.open) return { state: "closed", state_reason: "completed" };
  return listedState === "closed" ? { state: "open", state_reason: "reopened" } : { state: "open" };
}

async function ensureBaseline(client: CiClient, view: IncidentView): Promise<void> {
  if (!view.baselinePending) return;
  // Racing writers may both append one; replay uses the first, and both copy
  // the same body because the body is only rewritten after a baseline exists.
  await client.createIssueComment(view.number, encodeIncidentRecord(
    { kind: "baseline", baseline: view.baseline },
    "Migrated the incident state from the issue body written by an earlier release.",
  ));
}

// Rewrites the summary, and the issue state when this writer decides it, from
// all records, then lists the records again. Another writer may have appended
// a record after the listing and finished first, so this write can replace a
// newer summary; it is then rendered again. Each writer stops only after a
// listing that follows its last write shows no new record, so whichever write
// lands last reflects every record appended before its writer finished.
//
// The issue state is set only by the writer of the record that last decided
// it (`lastTransition`) or of a later record, and by a writer that already
// reopened the issue before appending: a writer never reverts a decision it
// did not see, and a manual close stands until a new failure. The flaky
// label follows the replayed occurrences too, and a failure's writer syncs
// the infrastructure label to the replayed latest failure: racing writers
// may each have judged them from state that missed the other's record.
async function refreshIncident(
  client: CiClient,
  view: Pick<IncidentView, "number" | "state" | "body" | "labels" | "identity" | "baseline">,
  event: IncidentEvent | null,
  reopened: boolean,
  config: AutomationConfig,
): Promise<void> {
  let seen: string | undefined;
  let known = view.body;
  let flaky = view.labels.includes(config.incidents.flakyLabel);
  let infrastructure = view.labels.includes(config.incidents.infrastructureLabel);
  for (let rewrites = 0; ; rewrites += 1) {
    const log = readIncidentLog(await client.listIssueComments(view.number));
    const version = log.ids.join(",");
    if (version === seen) return;
    if (rewrites === SUMMARY_REWRITES) {
      throw new Error(`Incident #${view.number} kept receiving records; its counts are recorded and the next event refreshes its summary`);
    }
    seen = version;
    const derived = deriveIncident(log.baseline ?? view.baseline, log.events, config.incidents.recoverySuccesses);
    if (!flaky && derived.occurrences >= config.incidents.flakyOccurrences) {
      await client.addIssueLabels(view.number, [config.incidents.flakyLabel]);
      flaky = true;
    }
    const latestInfrastructure = derived.latest?.infrastructure === true;
    if (event?.kind === "failure" && latestInfrastructure !== infrastructure) {
      if (latestInfrastructure) await client.addIssueLabels(view.number, [config.incidents.infrastructureLabel]);
      else await client.removeIssueLabel(view.number, config.incidents.infrastructureLabel);
      infrastructure = latestInfrastructure;
    }
    const own = event ? firstRecordId(log, event) : undefined;
    const decides = reopened || (own !== undefined && derived.lastTransition !== null && derived.lastTransition >= own);
    const body = renderSummary(view, derived, config);
    if (body === known && !decides) continue;
    await client.updateIssue(view.number, { body, ...(decides ? stateRequest(derived, view.state) : {}) });
    known = body;
  }
}

// Counts `event` toward an incident unless replay says it changes nothing.
// The labels and a reopen are written before the record, so a retry after a
// failure part-way through still writes them (once the record exists, the
// run is counted and a retry stops early). A failure after the record leaves
// at most a stale summary, which any later event touching the incident
// repairs. An event that changes nothing still repairs a stale summary or
// migrates an incident written by an earlier release.
async function recordIncidentEvent(client: CiClient, view: IncidentView, event: IncidentEvent, note: string, config: AutomationConfig): Promise<IncidentEffect | null> {
  const applied = applyIncidentEvent(view.derived, event, config.incidents.recoverySuccesses, NEXT_RECORD);
  if (!applied) {
    // The summary and the state are written in one request, so a stale
    // summary means the writer of this run's record never finished: the
    // repair may then also complete the state its record decided (a close
    // whose write failed). A current summary means that request landed, and
    // any state change since is a maintainer's, which stands.
    if (view.baselinePending || renderSummary(view, view.derived, config) !== view.body) {
      await ensureBaseline(client, view);
      await refreshIncident(client, view, event, false, config);
    }
    return null;
  }
  await ensureBaseline(client, view);
  const desired = new Set(view.labels);
  if (applied.state.occurrences >= config.incidents.flakyOccurrences) desired.add(config.incidents.flakyLabel);
  if (applied.effect === "failure") {
    desired.add(config.incidents.failureLabel);
    if (applied.state.latest?.infrastructure) desired.add(config.incidents.infrastructureLabel);
    else desired.delete(config.incidents.infrastructureLabel);
  }
  await applyLabels(client, view.number, view.labels, desired);
  const reopened = applied.effect === "failure" && view.state === "closed";
  if (reopened) await client.updateIssue(view.number, stateRequest(applied.state, view.state));
  await client.createIssueComment(view.number, encodeIncidentRecord(event, note));
  await refreshIncident(client, { ...view, labels: [...desired] }, event, reopened, config);
  return applied.effect;
}

// Opens an incident for a fingerprint that has none, then records the failure.
async function createIncident(client: CiClient, identity: IncidentIdentity, run: NamedWorkflowRun, event: IncidentEvent, note: string, config: AutomationConfig): Promise<void> {
  const initial = initialIncident(EMPTY_BASELINE);
  const derived = applyIncidentEvent(initial, event, config.incidents.recoverySuccesses, NEXT_RECORD)?.state ?? initial;
  const labels = [config.incidents.failureLabel];
  if (derived.latest?.infrastructure) labels.push(config.incidents.infrastructureLabel);
  if (derived.occurrences >= config.incidents.flakyOccurrences) labels.push(config.incidents.flakyLabel);
  // The body already shows the failure; without its record (a failure right
  // after creation) the incident counts nothing yet, and a retry finds the
  // issue by its marker and appends the record.
  const body = renderSummary({ identity, body: "" }, derived, config);
  const issue = await client.createIssue({ title: `[CI] ${run.name} failed on ${run.head_branch}`, body, labels });
  await client.createIssueComment(issue.number, encodeIncidentRecord(event, note));
  await refreshIncident(client, { number: issue.number, state: "open", body, labels, identity, baseline: EMPTY_BASELINE }, event, false, config);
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
  const identity: IncidentIdentity = { fingerprint, workflowName: run.name, branch: run.head_branch };
  const event: IncidentEvent = {
    kind: "failure",
    point: runPoint(run),
    details: { runUrl: run.html_url ?? null, sha: run.head_sha, failedJobs: failedJobs.map(incidentJob), infrastructure: isInfrastructureFailure(failedJobs) },
  };
  const issues = await client.listIssues("all", [config.incidents.failureLabel]);
  const existing = reusableIncident(issues, incidentMarker(fingerprint, config));
  const view = existing ? await readIncident(client, existing, identity, config) : null;
  const effect = view ? applyIncidentEvent(view.derived, event, config.incidents.recoverySuccesses, NEXT_RECORD)?.effect : "failure";
  // A new failure of the workflow and branch restarts the recovery of its
  // other open incidents: recovery needs consecutive successes. A failure
  // that is already counted, or that completed before runs its own incident
  // already counted, restarts nothing. The resets are recorded before this
  // incident's record, so a retry after a partial failure still makes them;
  // replay applies each reset once.
  if (effect === "failure") {
    const related = issues.filter((issue): issue is IssueWithBody => issue.number !== existing?.number && issue.state === "open" && !issue.pull_request && incidentMatchesWorkflow(issue.body, run.name, run.head_branch));
    for (const issue of related) {
      const relatedFingerprint = incidentFingerprintOf(issue.body, config);
      if (!relatedFingerprint) continue;
      const relatedView = await readIncident(client, issue, { ...identity, fingerprint: relatedFingerprint }, config);
      await recordIncidentEvent(client, relatedView, { kind: "reset", point: event.point }, `Recorded failed ${describeRun(run)} with other failing jobs; recovery restarts.`, config);
    }
  }
  const note = `Recorded failed ${describeRun(run)} at commit \`${run.head_sha}\`.`;
  if (view) await recordIncidentEvent(client, view, event, note, config);
  else await createIncident(client, identity, run, event, note, config);
}

// Counts a successful run attempt toward the recovery of every open incident
// of its workflow and branch; the success that completes the streak closes it.
async function updateIncidentOnSuccess(client: CiClient, run: NamedWorkflowRun, config: AutomationConfig): Promise<void> {
  const issues = await client.listOpenIssues([config.incidents.failureLabel]);
  const matching = issues.filter((issue): issue is IssueWithBody => !issue.pull_request && incidentMatchesWorkflow(issue.body, run.name, run.head_branch));
  const event: IncidentEvent = { kind: "success", point: runPoint(run) };
  for (const issue of matching) {
    const fingerprint = incidentFingerprintOf(issue.body, config);
    if (!fingerprint) continue;
    const view = await readIncident(client, issue, { fingerprint, workflowName: run.name, branch: run.head_branch }, config);
    await recordIncidentEvent(client, view, event, `Recorded successful ${describeRun(run)}.`, config);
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
