/**
 * The `pr-automation` entry point, run on pull request events.
 *
 * For an open pull request it recomputes the changed-file labels, inherits a
 * single priority from linked issues, initializes the aggregate gate, cancels
 * gates left on a superseded head, marks linked issues as waiting for the
 * pull request and publishes readiness. For a closed pull request (or a manual
 * recovery of one) it cancels every pending gate across the pull request's
 * history and releases its linked issues.
 */

import { expectedWorkflows, labelsForFiles } from "./automation-core.ts";
import { managedPullLabels } from "./config.ts";
import type { AutomationConfig } from "./config.ts";
import { arrayOf, field, number, property, requireObject, string } from "./decode.ts";
import type { GitHubApi } from "./github-client.ts";
import { decodeLabel } from "./github-types.ts";
import type { ActionEvent, CheckRunOutput, CheckRunRequest, PullRequest, TimelineEvent } from "./github-types.ts";
import { applyLabels } from "./labels.ts";
import { updateReadinessOrError } from "./pr-readiness.ts";
import type { ReadinessOutcome } from "./pr-readiness.ts";

/** Result of reconciling a closed pull request. */
export interface ClosedPullResult {
  outcome: "reconciled_closed_pull";
  pull: number;
  state: "merged" | "closed";
  sha: string | null;
  /** Workflow runs of the pull request's heads whose cancellation was requested. */
  cancelledRuns: number;
}

/** Result of one `pr-automation` run: the closed-pull result, or readiness for an open pull request. */
export type PrAutomationResult = ClosedPullResult | ReadinessOutcome;

function linkedIssueQuery(): string {
  return `query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        closingIssuesReferences(first: 50) {
          nodes {
            number
            labels(first: 50) { nodes { name } }
            closedByPullRequestsReferences(first: 50) { nodes { number state } }
          }
        }
      }
    }
  }`;
}

function decodeNodes<T>(decode: (value: unknown, path: string) => T) {
  return (value: unknown, path: string) => {
    requireObject(value, path);
    field(value, "nodes", `${path}.nodes`, arrayOf(decode));
    return value;
  };
}

function decodePullState(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "number", `${path}.number`, number);
  // GraphQL `PullRequestState`: `OPEN`, `CLOSED` or `MERGED`.
  field(value, "state", `${path}.state`, string);
  return value;
}

// Null GraphQL connections or nodes fail the decode instead of reading as "no
// linked issue", which could release an issue another pull request still holds.
function decodeLinkedIssue(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "number", `${path}.number`, number);
  field(value, "labels", `${path}.labels`, decodeNodes(decodeLabel));
  field(value, "closedByPullRequestsReferences", `${path}.closedByPullRequestsReferences`, decodeNodes(decodePullState));
  return value;
}

type LinkedIssue = ReturnType<typeof decodeLinkedIssue>;

// Issues the pull request closes through GitHub's native closing references.
async function getLinkedIssues(client: GitHubApi, pullNumber: number): Promise<LinkedIssue[]> {
  const response = await client.graphql(linkedIssueQuery(), { owner: client.owner, repo: client.repo, number: pullNumber });
  const path = "data.repository.pullRequest.closingIssuesReferences.nodes";
  const nodes = property(property(property(property(property(response, "data"), "repository"), "pullRequest"), "closingIssuesReferences"), "nodes");
  return arrayOf(decodeLinkedIssue)(nodes, path);
}

// Every head the pull request ever had: gates may still be pending on any of
// them, for example after a force push.
function pullHistoryShas(pull: PullRequest, timeline: readonly TimelineEvent[]): string[] {
  const shas = new Set([pull.head?.sha].filter(Boolean));
  for (const event of timeline) {
    if (event.event === "committed" && event.sha) shas.add(event.sha);
    if (event.event === "head_ref_force_pushed") {
      if (event.before_commit?.sha) shas.add(event.before_commit.sha);
      if (event.after_commit?.sha) shas.add(event.after_commit.sha);
    }
  }
  return [...shas];
}

// Completes the gate and readiness checks still pending on `shas` as
// cancelled, so an abandoned head does not leave a required check waiting.
async function cancelPendingPullChecks(client: GitHubApi, shas: readonly string[], config: AutomationConfig, output: CheckRunOutput): Promise<void> {
  const managedChecks = new Set([config.gate.name, config.readiness.name]);
  const pending = [];
  for (const sha of new Set(shas.filter(Boolean))) {
    for (const run of await client.listCheckRuns(sha)) {
      if (managedChecks.has(run.name) && run.status !== "completed") pending.push(run);
    }
  }
  for (const run of pending) {
    await client.updateCheckRun(run.id, {
      status: "completed",
      conclusion: "cancelled",
      output,
    });
  }
}

// The priority label of the linked issues, when they agree on exactly one.
function inheritedPriority(issues: readonly LinkedIssue[], config: AutomationConfig): string | null {
  const priorities = new Set(issues.flatMap((issue) => issue.labels.nodes.map((label) => label.name))
    .filter((name) => name.startsWith(config.linkedIssues.priorityPrefix)));
  return priorities.size === 1 ? [...priorities][0] ?? null : null;
}

async function synchronizeOpenPull(client: GitHubApi, pull: PullRequest, config: AutomationConfig, supersededSha: string | null | undefined): Promise<void> {
  if (supersededSha && supersededSha !== pull.head.sha) {
    await cancelPendingPullChecks(client, [supersededSha], config, {
      title: "Superseded by a newer pull request head",
      summary: `This gate belongs to an earlier pull request head and was cancelled when \`${pull.head.sha.slice(0, 12)}\` became current.`,
    });
  }
  const files = (await client.listPullFiles(pull.number)).map((file) => file.filename);
  const desiredManaged = new Set(labelsForFiles(files, config));
  const requiredWorkflows = expectedWorkflows(files, config);
  const existingGate = (await client.listCheckRuns(pull.head.sha))
    .filter((run) => run.name === config.gate.name)
    .sort((left, right) => right.id - left.id)[0];
  if (requiredWorkflows.length > 0) {
    if (existingGate?.status === "completed" && existingGate.conclusion === "success") desiredManaged.add(config.gate.passedLabel);
    else if (existingGate?.status !== "completed" || !existingGate) desiredManaged.add(config.gate.runningLabel);
  }
  // Managed labels are recomputed from scratch; every other label is kept.
  const currentLabels = pull.labels.map((label) => label.name);
  const managed = managedPullLabels(config);
  const preserved = currentLabels.filter((label) => !managed.includes(label));
  const linkedIssues = await getLinkedIssues(client, pull.number);
  const priority = inheritedPriority(linkedIssues, config);
  // A priority set by a human wins over an inherited one.
  if (priority && !preserved.some((label) => label.startsWith(config.linkedIssues.priorityPrefix))) preserved.push(priority);
  await applyLabels(client, pull.number, currentLabels, [...preserved, ...desiredManaged]);

  if (!existingGate) {
    const body: CheckRunRequest = {
      name: config.gate.name,
      head_sha: pull.head.sha,
      status: requiredWorkflows.length === 0 ? "completed" : "in_progress",
      output: {
        title: requiredWorkflows.length === 0 ? "No path-filtered CI required" : "Waiting for required CI",
        summary: requiredWorkflows.length === 0
          ? "No path-filtered CI workflows are required for this change."
          : requiredWorkflows.map((name) => `${name}: pending`).join("\n"),
      },
    };
    if (requiredWorkflows.length === 0) body.conclusion = "success";
    await client.createCheckRun(body);
  }

  // A head that no longer needs CI resolves an earlier failure comment.
  if (requiredWorkflows.length === 0) {
    const comments = await client.listIssueComments(pull.number);
    const diagnostics = comments.find((comment) => comment.body?.includes(config.gate.commentMarker));
    if (diagnostics) {
      await client.updateIssueComment(
        diagnostics.id,
        `${config.gate.commentMarker}\n## CI diagnostics resolved for \`${pull.head.sha.slice(0, 12)}\`\n\nNo path-filtered CI workflows are required for the latest PR head.\n\n_This comment is updated in place for the latest PR head._`,
      );
    }
  }

  for (const issue of linkedIssues) {
    const labels = issue.labels.nodes.map((label) => label.name);
    const next = labels.filter((label) => label !== config.linkedIssues.readyLabel);
    if (!next.includes(config.linkedIssues.waitLabel)) next.push(config.linkedIssues.waitLabel);
    if (!next.some((label) => label.startsWith(config.linkedIssues.statusPrefix))) next.push(config.linkedIssues.inProgressLabel);
    await applyLabels(client, issue.number, labels, next);
  }
}

async function synchronizeClosedPull(client: GitHubApi, pull: PullRequest, config: AutomationConfig): Promise<ClosedPullResult> {
  const state = pull.merged ? "merged" : "closed";
  const timeline = await client.listIssueTimeline(pull.number);
  const shas = pullHistoryShas(pull, timeline);
  await cancelPendingPullChecks(client, shas, config, {
    title: `Pull request ${state} before CI completed`,
    summary: `The pull request was ${state} before all required CI workflows reached a terminal state.`,
  });
  // GitHub keeps neither a queued nor a running workflow run of a closed pull
  // request alive on purpose - it keeps it alive on accident: no event ever
  // enters the pull request's concurrency group again (a merge pushes to the
  // default branch, whose group the pull request's runs never meet), so
  // every run still in flight keeps draining runners for a head that will
  // never be reviewed again. Cancel the ones still in flight; a run that
  // finished in between refuses the cancellation (409) and stays finished.
  let cancelledRuns = 0;
  for (const sha of new Set(shas)) {
    for (const run of await client.listWorkflowRunsForSha(sha)) {
      if (run.status !== "queued" && run.status !== "in_progress") continue;
      await client.cancelWorkflowRun(run.id).catch(() => {});
      cancelledRuns += 1;
    }
  }
  const snapshot = pull.labels.map((label) => label.name);
  const labels = snapshot.filter((label) => ![config.gate.runningLabel, config.gate.passedLabel].includes(label));
  if (pull.merged) {
    const mergedLabels = labels.filter((label) => !config.linkedIssues.mergedPullLabelsToRemove.includes(label));
    if (!mergedLabels.includes(config.linkedIssues.mergedLabel)) mergedLabels.push(config.linkedIssues.mergedLabel);
    await applyLabels(client, pull.number, snapshot, mergedLabels);
  } else {
    await applyLabels(client, pull.number, snapshot, labels);
  }
  // A linked issue stays waiting while another pull request can still close it.
  for (const issue of await getLinkedIssues(client, pull.number)) {
    const hasAnotherOpenPull = issue.closedByPullRequestsReferences.nodes.some(
      (candidate) => candidate.number !== pull.number && candidate.state === "OPEN",
    );
    if (hasAnotherOpenPull) continue;
    const current = issue.labels.nodes.map((label) => label.name);
    const next = current.filter((label) => ![config.linkedIssues.waitLabel, config.linkedIssues.inProgressLabel].includes(label));
    await applyLabels(client, issue.number, current, next, { removeLast: [config.linkedIssues.waitLabel] });
  }
  return {
    outcome: "reconciled_closed_pull",
    pull: pull.number,
    state,
    sha: pull.head?.sha || null,
    cancelledRuns,
  };
}

/**
 * Runs the `pr-automation` mode.
 *
 * @param input.client - API client.
 * @param input.event - A `pull_request_target` event, or a `workflow_dispatch`
 *   event with a `pull_request_number` input to recover a closed pull request.
 * @param input.config - Automation configuration.
 * @returns The closed-pull result, or the readiness outcome for an open pull request.
 * @throws Error when the event names no pull request, a manual recovery
 *   targets an open pull request, or the API fails.
 */
export async function runPrAutomation({ client, event, config }: { client: GitHubApi; event: ActionEvent; config: AutomationConfig }): Promise<PrAutomationResult> {
  for (const [name, definition] of Object.entries(config.labels.definitions)) await client.ensureLabel(name, definition);
  const eventPull = event.pull_request;
  const manualNumber = event.inputs?.pull_request_number;
  const pullNumber = eventPull?.number ?? Number(manualNumber);
  if (!Number.isInteger(pullNumber) || pullNumber <= 0) {
    throw new Error("pull_request payload or a positive pull_request_number is required");
  }
  const pull = await client.getPull(pullNumber);
  const isManualReconciliation = !eventPull;
  // Manual dispatch exists to repair closed pull requests whose events were missed.
  if (isManualReconciliation && pull.state !== "closed") throw new Error("manual reconciliation requires a closed pull request");
  if (isManualReconciliation || event.action === "closed") return synchronizeClosedPull(client, pull, config);
  await synchronizeOpenPull(client, pull, config, event.action === "synchronize" ? event.before : null);
  return updateReadinessOrError(client, pull, config);
}
