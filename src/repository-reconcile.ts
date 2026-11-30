/**
 * Scheduled repair paths: the `reconcile-repository` and `milestone-dashboard`
 * modes.
 *
 * Events can be missed (fork pull requests, App identity changes, dropped
 * deliveries). Reconciliation recomputes every open pull request's gate and
 * readiness, the `Tracking-Issue` lifecycle labels and incident metadata from
 * current state, so the repository converges without a new push.
 */

import { escapeMarkdownCell } from "./automation-core.ts";
import { reconcilePullDiagnostics } from "./ci-diagnostics.ts";
import type { PullGateResult } from "./ci-diagnostics.ts";
import type { AutomationConfig } from "./config.ts";
import { arrayOf, field, nullable, number, optionalField, property, requireObject, string } from "./decode.ts";
import type { GitHubApi } from "./github-client.ts";
import type { Issue, Milestone, OpenPull } from "./github-types.ts";
import { applyLabels, labelNames } from "./labels.ts";
import { updateReadinessOrError } from "./pr-readiness.ts";
import type { ReadinessOutcome } from "./pr-readiness.ts";

/** Lifecycle outcome for one tracked or waiting issue. */
export interface TrackingResult {
  issue: number;
  /** Open pull requests that name the issue in a `Tracking-Issue` line. */
  trackingPulls: number[];
  /** Open pull requests that close the issue through a native reference. */
  nativePulls: number[];
  hasOpenPull: boolean;
}

/** Incident metadata refreshed by reconciliation. */
export interface IncidentReconcileResult {
  issue: number;
  branch: string;
  /** Current head of the incident's branch. */
  latest: string;
  defaultBranch: boolean;
}

/** Result of the `reconcile-repository` mode. */
export interface RepositoryReconcileResult {
  outcome: "reconciled_repository";
  /** Number of open pull requests reconciled. */
  pulls: number;
  tracking: TrackingResult[];
  incidents: IncidentReconcileResult[];
  results: (PullGateResult | ReadinessOutcome)[];
}

/** Result of the `milestone-dashboard` mode. */
export interface DashboardResult {
  outcome: "updated_milestone_dashboard";
  milestones: string[];
}

/**
 * Issue numbers a pull request body names with the configured tracking
 * pattern, deduplicated in first-seen order. Only positive integers from the
 * first capture group count.
 *
 * @param body - Pull request body; null or undefined has no links.
 * @param config - Configuration with `linkedIssues.trackingPattern`.
 */
export function trackingIssueNumbers(body: string | null | undefined, config: AutomationConfig): number[] {
  const regex = new RegExp(config.linkedIssues.trackingPattern, "gim");
  const numbers = new Set<number>();
  for (const match of String(body || "").matchAll(regex)) {
    const number = Number(match[1]);
    if (Number.isInteger(number) && number > 0) numbers.add(number);
  }
  return [...numbers];
}

function issuePullsQuery(): string {
  return `query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        closedByPullRequestsReferences(first: 50) { nodes { number state } }
      }
    }
  }`;
}

function decodePullState(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "number", `${path}.number`, number);
  field(value, "state", `${path}.state`, string);
  return value;
}

// A null connection fails the decode instead of reading as "no closing pull
// request", which would remove the wait label from an issue still in progress.
function decodeClosingPulls(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "closedByPullRequestsReferences", `${path}.closedByPullRequestsReferences`, (references: unknown, referencesPath: string) => {
    requireObject(references, referencesPath);
    field(references, "nodes", `${referencesPath}.nodes`, arrayOf(decodePullState));
    return references;
  });
  return value;
}

function decodeIssuePulls(value: unknown) {
  const repository = property(property(value, "data"), "repository");
  requireObject(repository, "data.repository");
  // A missing or inaccessible issue resolves to null.
  optionalField(repository, "issue", "data.repository.issue", nullable(decodeClosingPulls));
  return repository;
}

/**
 * Synchronizes the wait and status labels of issues linked by
 * `Tracking-Issue` lines or currently labelled as waiting. An issue keeps
 * waiting while any open pull request tracks or natively closes it; otherwise
 * the temporary labels are removed, the wait label last.
 *
 * @param client - API client.
 * @param pulls - All open pull requests.
 * @param config - Automation configuration.
 * @returns One result per open issue considered.
 * @throws Error from the API.
 */
export async function reconcileTrackingIssues(client: GitHubApi, pulls: readonly OpenPull[], config: AutomationConfig): Promise<TrackingResult[]> {
  const trackedBy = new Map<number, number[]>();
  for (const pull of pulls) {
    for (const number of trackingIssueNumbers(pull.body, config)) {
      const tracking = trackedBy.get(number) ?? [];
      tracking.push(pull.number);
      trackedBy.set(number, tracking);
    }
  }
  const waitIssues = await client.listOpenIssues([config.linkedIssues.waitLabel]);
  const numbers = new Set([...trackedBy.keys(), ...waitIssues.filter((issue) => !issue.pull_request).map((issue) => issue.number)]);
  const results: TrackingResult[] = [];
  for (const number of numbers) {
    const pullNumbers = trackedBy.get(number) || [];
    const issue = await client.getIssue(number);
    if (issue.pull_request || issue.state !== "open") continue;
    const labels = labelNames(issue.labels);
    const response = decodeIssuePulls(await client.graphql(issuePullsQuery(), { owner: client.owner, repo: client.repo, number }));
    const nativeOpen = (response.issue?.closedByPullRequestsReferences.nodes || [])
      .filter((pull) => pull.state === "OPEN")
      .map((pull) => pull.number);
    const hasOpenPull = pullNumbers.length > 0 || nativeOpen.length > 0;
    let next = [...labels];
    if (hasOpenPull) {
      next = next.filter((label) => label !== config.linkedIssues.readyLabel);
      if (!next.includes(config.linkedIssues.waitLabel)) next.push(config.linkedIssues.waitLabel);
      if (!next.some((label) => label.startsWith(config.linkedIssues.statusPrefix))) next.push(config.linkedIssues.inProgressLabel);
    } else {
      next = next.filter((label) => ![config.linkedIssues.waitLabel, config.linkedIssues.inProgressLabel].includes(label));
    }
    await applyLabels(client, number, labels, next, { removeLast: [config.linkedIssues.waitLabel] });
    results.push({ issue: number, trackingPulls: pullNumbers, nativePulls: nativeOpen, hasOpenPull });
  }
  return results;
}

function renderDashboard(milestones: readonly Milestone[], issues: readonly Issue[], config: AutomationConfig): string {
  const sections: string[] = [];
  for (const milestone of milestones.filter((item) => config.dashboard.milestones.includes(item.title))) {
    const scoped = issues.filter((issue) => issue.milestone?.number === milestone.number && !issue.pull_request);
    const open = scoped.filter((issue) => issue.state === "open");
    const groups = new Map<string, Issue[]>();
    for (const issue of open) {
      const labels = labelNames(issue.labels);
      const status = labels.find((label) => label.startsWith(config.linkedIssues.statusPrefix)) || "Status: Unclassified";
      const group = groups.get(status) ?? [];
      group.push(issue);
      groups.set(status, group);
    }
    const lines = [...groups].sort(([left], [right]) => left.localeCompare(right)).flatMap(([status, entries]) => [
      `### ${escapeMarkdownCell(status)}`,
      ...entries.sort((left, right) => left.number - right.number).map((issue) => `- #${issue.number} ${escapeMarkdownCell(issue.title)}`),
    ]);
    sections.push(`## ${escapeMarkdownCell(milestone.title)}

Open: ${milestone.open_issues} | Closed: ${milestone.closed_issues} | Due: ${milestone.due_on || "not set"}

${lines.join("\n") || "No open issues."}`);
  }
  return `${config.dashboard.marker}
# ${config.dashboard.title}

${sections.join("\n\n")}

_Updated deterministically by AsterCommunity Automation._`;
}

/**
 * Writes the milestone dashboard issue, grouping the open issues of each
 * configured milestone by status label. The issue is found by its marker and
 * updated in place.
 *
 * @throws Error from the API.
 */
export async function updateMilestoneDashboard(client: Pick<GitHubApi, "listMilestones" | "listIssues" | "updateIssue" | "createIssue">, config: AutomationConfig): Promise<DashboardResult> {
  const milestones = await client.listMilestones("open");
  const issues = await client.listIssues("all");
  const body = renderDashboard(milestones, issues, config);
  const existing = issues.find((issue) => !issue.pull_request && issue.body?.includes(config.dashboard.marker));
  if (existing) await client.updateIssue(existing.number, { title: config.dashboard.title, body });
  else await client.createIssue({ title: config.dashboard.title, body });
  return { outcome: "updated_milestone_dashboard", milestones: config.dashboard.milestones };
}

// Records the current head of each open incident's branch, so a maintainer
// can see whether the failing commit is still the latest one.
async function reconcileIncidentIssues(client: GitHubApi, config: AutomationConfig): Promise<IncidentReconcileResult[]> {
  const repository = await client.getRepository();
  const incidents = await client.listOpenIssues([config.incidents.failureLabel]);
  const results: IncidentReconcileResult[] = [];
  for (const issue of incidents.filter((item) => !item.pull_request)) {
    const original = issue.body;
    const branch = original?.match(/\| Branch \| `([^`]+)` \|/)?.[1];
    if (!original || !branch) continue;
    const branchState = await client.getBranch(branch);
    let body = original;
    const latest = branchState.commit.sha;
    if (/\| Latest branch commit \|/.test(body)) {
      body = body.replace(/\| Latest branch commit \| `[^`]+` \|/, `| Latest branch commit | \`${latest}\` |`);
    } else {
      body = body.replace("| Latest run |", `| Latest branch commit | \`${latest}\` |\n| Latest run |`);
    }
    if (!/\| Verification status \|/.test(body)) {
      body = body.replace("| Recovery streak |", "| Verification status | awaiting_verification |\n| Recovery streak |");
    }
    if (body !== original) await client.updateIssue(issue.number, { body });
    results.push({ issue: issue.number, branch, latest, defaultBranch: branch === repository.default_branch });
  }
  return results;
}

/**
 * Runs the `reconcile-repository` mode.
 *
 * @param input.client - API client.
 * @param input.config - Automation configuration.
 * @returns What was reconciled.
 * @throws Error from the API; a readiness failure is reported per pull request instead.
 */
export async function reconcileRepository({ client, config }: { client: GitHubApi; config: AutomationConfig }): Promise<RepositoryReconcileResult> {
  for (const [name, definition] of Object.entries(config.labels.definitions)) await client.ensureLabel(name, definition);
  const pulls = await client.listOpenPulls();
  const results: (PullGateResult | ReadinessOutcome)[] = [];
  for (const pull of pulls) {
    results.push(await reconcilePullDiagnostics(client, pull, config));
    results.push(await updateReadinessOrError(client, pull, config));
  }
  const tracking = await reconcileTrackingIssues(client, pulls, config);
  const incidents = await reconcileIncidentIssues(client, config);
  return { outcome: "reconciled_repository", pulls: pulls.length, tracking, incidents, results };
}
