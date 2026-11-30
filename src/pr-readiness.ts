/**
 * The `PR Readiness` check run and comment.
 *
 * Readiness reports facts about the current pull request head: configured
 * external checks, mergeability, draft state, current-head human approval and
 * unresolved current review threads. It publishes these facts only; it never
 * dismisses reviews, resolves threads or merges.
 */

import { escapeMarkdownCell } from "./automation-core.ts";
import type { AutomationConfig } from "./config.ts";
import {
  arrayOf,
  field,
  isUnknownArray,
  nullable,
  optionalField,
  property,
  requireObject,
  string,
  unknownValue,
} from "./decode.ts";
import { errorMessage } from "./github-client.ts";
import type { GitHubApi } from "./github-client.ts";
import { checkRunUpdate } from "./github-types.ts";
import type { CheckRun, CheckRunRequest, PullReference, PullRequest } from "./github-types.ts";

/** Readiness facts for one pull request head. */
export interface ReadinessFacts {
  /** Conditions that fail the check. */
  blockers: string[];
  /** Conditions that keep the check in progress when nothing blocks. */
  waiting: string[];
  /** Informational findings that never affect the conclusion. */
  warnings: string[];
  /** Unresolved review threads that are not outdated. */
  currentThreads: number;
  /** Latest human reviews per author that approve the current head. */
  currentApprovals: number;
  /** Latest human reviews per author made on an earlier head. */
  staleReviews: number;
  /** GraphQL `MergeableState`: `MERGEABLE`, `CONFLICTING` or `UNKNOWN`. */
  mergeable: string | null | undefined;
}

/** Result of publishing readiness for one pull request. */
export interface ReadinessResult extends ReadinessFacts {
  outcome: "reconciled_pull_readiness";
  pull: number;
  sha: string;
  status: "in_progress" | "completed";
  conclusion: "success" | "failure" | null;
}

/** Readiness that could not be published; the caller's own work still counts. */
export interface ReadinessError {
  outcome: "readiness_error";
  pull: number;
  error: string;
}

/** Either readiness result. */
export type ReadinessOutcome = ReadinessResult | ReadinessError;

function readinessQuery(): string {
  return `query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        isDraft
        mergeable
        reviewDecision
        reviews(last: 100) { nodes { state submittedAt commit { oid } author { login } } }
        reviewThreads(first: 100) { nodes { isResolved isOutdated } pageInfo { hasNextPage endCursor } }
      }
    }
  }`;
}

function decodeLogin(value: unknown, path: string) {
  requireObject(value, path);
  optionalField(value, "login", `${path}.login`, string);
  return value;
}

function decodeOid(value: unknown, path: string) {
  requireObject(value, path);
  optionalField(value, "oid", `${path}.oid`, string);
  return value;
}

function decodeReview(value: unknown, path: string) {
  requireObject(value, path);
  optionalField(value, "state", `${path}.state`, string);
  optionalField(value, "submittedAt", `${path}.submittedAt`, nullable(string));
  optionalField(value, "commit", `${path}.commit`, nullable(decodeOid));
  optionalField(value, "author", `${path}.author`, nullable(decodeLogin));
  return value;
}

type Review = ReturnType<typeof decodeReview>;

function decodeReviews(value: unknown, path: string) {
  requireObject(value, path);
  optionalField(value, "nodes", `${path}.nodes`, nullable(arrayOf(decodeReview)));
  return value;
}

function decodeReadinessPull(value: unknown, path: string) {
  requireObject(value, path);
  // Draft state only matters when truthy.
  optionalField(value, "isDraft", `${path}.isDraft`, unknownValue);
  optionalField(value, "mergeable", `${path}.mergeable`, nullable(string));
  optionalField(value, "reviewDecision", `${path}.reviewDecision`, nullable(string));
  // GraphQL may return a null connection or null nodes when data is not
  // accessible. Readiness never treats missing reviews as "no reviews": the
  // decode fails and the caller reports a readiness error, as before.
  field(value, "reviews", `${path}.reviews`, decodeReviews);
  // Checked page by page inside the thread scan, where a malformed page
  // withholds success instead of failing readiness.
  optionalField(value, "reviewThreads", `${path}.reviewThreads`, unknownValue);
  return value;
}

function decodeReadinessResponse(value: unknown) {
  const pullRequest = property(property(property(value, "data"), "repository"), "pullRequest");
  return decodeReadinessPull(pullRequest, "data.repository.pullRequest");
}

// `new Date(submittedAt)` as GitHub data would produce it: null is the epoch
// and a missing time is an invalid date that never compares as newer.
function reviewTime(submittedAt: string | null | undefined): Date {
  if (submittedAt === null) return new Date(0);
  return new Date(submittedAt ?? Number.NaN);
}

function latestReviewsByAuthor(reviews: readonly Review[]): Review[] {
  const latest = new Map<string, Review>();
  for (const review of reviews) {
    const login = review.author?.login;
    if (!login) continue;
    const current = latest.get(login);
    if (!current || reviewTime(review.submittedAt) >= reviewTime(current.submittedAt)) latest.set(login, review);
  }
  return [...latest.values()];
}

function humanReview(review: Review): boolean {
  return !review.author?.login?.endsWith("[bot]");
}

// The newest check run per name; the readiness check itself is excluded so it
// never waits on its own earlier result.
function latestChecks(checks: readonly CheckRun[], excludedName: string): Map<string, CheckRun> {
  const latest = new Map<string, CheckRun>();
  for (const check of checks) {
    if (check.name === excludedName) continue;
    const current = latest.get(check.name);
    if (!current || check.id > current.id) latest.set(check.name, check);
  }
  return latest;
}

// One page of review threads, checked the way the scan relies on it.
function threadPage(connection: unknown): { nodes: unknown[]; hasNextPage: boolean; endCursor: unknown } {
  const nodes = property(connection, "nodes");
  const pageInfo = property(connection, "pageInfo");
  const hasNextPage = property(pageInfo, "hasNextPage");
  if (!isUnknownArray(nodes) || typeof hasNextPage !== "boolean") {
    throw new Error("Incomplete review-thread connection");
  }
  return { nodes, hasNextPage, endCursor: property(pageInfo, "endCursor") };
}

function isCurrentThread(thread: unknown): boolean {
  if (thread === null || thread === undefined) throw new Error("Incomplete review-thread node");
  return !property(thread, "isResolved") && !property(thread, "isOutdated");
}

/**
 * Collects readiness facts for a pull request head.
 *
 * Review threads are paginated completely; a missing page, a failed request
 * or a cursor that does not advance makes the scan incomplete, which waits
 * instead of reporting success on partial data.
 *
 * @param client - API client.
 * @param pull - The pull request at the head being reported.
 * @param config - Automation configuration.
 * @throws Error when the readiness query or check-run listing fails.
 */
export async function collectReadiness(client: GitHubApi, pull: Pick<PullRequest, "number" | "head" | "labels">, config: AutomationConfig): Promise<ReadinessFacts> {
  const response = await client.graphql(readinessQuery(), { owner: client.owner, repo: client.repo, number: pull.number });
  const facts = decodeReadinessResponse(response);
  const checks = latestChecks(await client.listCheckRuns(pull.head.sha), config.readiness.name);
  const blockers: string[] = [];
  const waiting: string[] = [];
  const warnings: string[] = [];
  if (facts.isDraft) blockers.push("Pull request is a draft");
  if (facts.mergeable === "CONFLICTING") blockers.push("Pull request has merge conflicts");
  // GitHub computes mergeability lazily; UNKNOWN resolves on a later run.
  if (!facts.mergeable || facts.mergeable === "UNKNOWN") waiting.push("Mergeability: waiting");
  for (const name of [config.gate.name, ...config.readiness.requiredChecks]) {
    const check = checks.get(name);
    if (!check || check.status !== "completed") waiting.push(`${name}: waiting`);
    else if (check.conclusion !== "success") blockers.push(`${name}: ${check.conclusion || "failed"}`);
  }
  let currentThreads = 0;
  let connection = facts.reviewThreads;
  const cursors = new Set<unknown>();
  try {
    for (;;) {
      const page = threadPage(connection);
      // Each page is counted and discarded, so memory stays bounded.
      currentThreads += page.nodes.filter(isCurrentThread).length;
      if (!page.hasNextPage) break;
      const cursor = page.endCursor;
      // A repeated or missing cursor would loop forever; 1000 pages is a hard cap.
      if (!cursor || cursors.has(cursor) || cursors.size >= 1000) throw new Error("Invalid review-thread cursor");
      cursors.add(cursor);
      const next = await client.graphql(`query($owner: String!, $repo: String!, $number: Int!, $cursor: String!) {
        repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
          reviewThreads(first: 100, after: $cursor) { nodes { isResolved isOutdated } pageInfo { hasNextPage endCursor } }
        } }
      }`, { owner: client.owner, repo: client.repo, number: pull.number, cursor });
      connection = property(property(property(property(next, "data"), "repository"), "pullRequest"), "reviewThreads");
    }
  } catch {
    // An incomplete scan must replace an earlier successful check with waiting.
    waiting.push("Review threads: scan incomplete");
  }
  if (config.readiness.requireResolvedThreads && currentThreads > 0) blockers.push(`${currentThreads} current review thread(s) unresolved`);
  const allHumanReviews = (facts.reviews.nodes || []).filter(humanReview);
  const reviews = latestReviewsByAuthor(allHumanReviews);
  // `reviewDecision` also counts bot reviews; only a human request blocks.
  if (facts.reviewDecision === "CHANGES_REQUESTED" && allHumanReviews.some((review) => review.state === "CHANGES_REQUESTED")) blockers.push("Human review has requested changes");
  // Only an approval of the current head counts; a later push needs a new one.
  const currentApprovals = reviews.filter((review) => review.state === "APPROVED" && review.commit?.oid === pull.head.sha).length;
  const highRisk = pull.labels.some((label) => label.name === config.readiness.highRiskLabel);
  if ((config.readiness.requireApproval || highRisk) && currentApprovals < 1) blockers.push("Current head requires a human approval");
  for (const label of pull.labels.map((item) => item.name)) {
    const targets = config.labels.applicability[label];
    if (targets && !targets.includes("pull_request")) warnings.push(`Label ${label} does not apply to pull requests`);
  }
  const staleReviews = reviews.filter((review) => review.commit?.oid && review.commit.oid !== pull.head.sha).length;
  return { blockers, waiting, warnings, currentThreads, currentApprovals, staleReviews, mergeable: facts.mergeable };
}

function renderSummary(facts: ReadinessFacts): string {
  const rows = ([
    ["Blocking conditions", facts.blockers.length],
    ["Waiting conditions", facts.waiting.length],
    ["Current unresolved threads", facts.currentThreads],
    ["Current-head approvals", facts.currentApprovals],
    ["Stale latest reviews", facts.staleReviews],
  ] as const).map(([name, value]) => `| ${name} | ${value} |`);
  const details = [
    ...facts.blockers.map((item) => `- BLOCK: ${escapeMarkdownCell(item)}`),
    ...facts.waiting.map((item) => `- WAIT: ${escapeMarkdownCell(item)}`),
    ...facts.warnings.map((item) => `- WARN: ${escapeMarkdownCell(item)}`),
  ];
  return `| Fact | Value |
| --- | --- |
${rows.join("\n")}

${details.length > 0 ? details.join("\n") : "All configured readiness conditions are satisfied."}`;
}

/**
 * Publishes the readiness check run and the update-in-place readiness comment
 * for the pull request's current head.
 *
 * The check stays in progress while it only waits; any blocker completes it
 * as failure, and no blocker or wait completes it as success. A completed
 * check whose conclusion changes is superseded by a new check run.
 *
 * @param client - API client.
 * @param pull - The pull request; its current head is read again.
 * @param config - Automation configuration.
 * @returns The published facts.
 * @throws Error from the API.
 */
export async function updateReadiness(client: GitHubApi, pull: PullReference, config: AutomationConfig): Promise<ReadinessResult> {
  const current = await client.getPull(pull.number);
  const facts = await collectReadiness(client, current, config);
  const status = facts.waiting.length > 0 && facts.blockers.length === 0 ? "in_progress" : "completed";
  const conclusion = status === "completed" ? (facts.blockers.length > 0 ? "failure" : "success") : null;
  const body: CheckRunRequest = {
    name: config.readiness.name,
    head_sha: current.head.sha,
    status,
    output: {
      title: conclusion === "success" ? "Pull request is ready" : conclusion === "failure" ? "Pull request is blocked" : "Pull request readiness is waiting",
      summary: renderSummary(facts),
    },
  };
  if (conclusion) body.conclusion = conclusion;
  const existing = (await client.listCheckRuns(current.head.sha))
    .filter((check) => check.name === config.readiness.name)
    .sort((left, right) => right.id - left.id)[0];
  if (!existing || existing.status === "completed") {
    if (!existing || existing.conclusion !== conclusion) await client.createCheckRun(body);
    else await client.updateCheckRun(existing.id, checkRunUpdate(body));
  } else {
    await client.updateCheckRun(existing.id, checkRunUpdate(body));
  }
  const comments = await client.listIssueComments(current.number);
  const old = comments.find((comment) => comment.body?.includes(config.readiness.commentMarker));
  const comment = `${config.readiness.commentMarker}
## PR readiness for \`${current.head.sha.slice(0, 12)}\`

${renderSummary(facts)}

_This report is deterministic and updated for the current pull request head._`;
  if (old) await client.updateIssueComment(old.id, comment);
  else await client.createIssueComment(current.number, comment);
  return { outcome: "reconciled_pull_readiness", pull: current.number, sha: current.head.sha, status, conclusion, ...facts };
}

/**
 * {@link updateReadiness} for callers whose own result must survive a
 * readiness failure: the error is returned as a result instead of thrown.
 */
export async function updateReadinessOrError(client: GitHubApi, pull: PullReference, config: AutomationConfig): Promise<ReadinessOutcome> {
  try {
    return await updateReadiness(client, pull, config);
  } catch (error) {
    return { outcome: "readiness_error", pull: pull.number, error: errorMessage(error) };
  }
}
