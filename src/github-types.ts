/**
 * Decoders and types for the GitHub REST and GraphQL payloads the action
 * reads, and the request bodies it sends.
 *
 * Each decoder checks only the fields the action uses; GitHub returns many
 * more, which pass through untouched. Fields the code reads unconditionally
 * are required, and fields it reads with a fallback are optional, so the types
 * describe exactly what the automation relies on. Every response type is the
 * return type of its decoder.
 */

import {
  arrayOf,
  boolean,
  field,
  nullable,
  number,
  optionalField,
  requireObject,
  string,
  unknownValue,
} from "./decode.ts";

/**
 * Decodes a label object.
 *
 * @throws Error when the label has no string `name`.
 */
export function decodeLabel(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "name", `${path}.name`, string);
  return value;
}

/** A label object as returned on pull requests and issues. */
export type Label = ReturnType<typeof decodeLabel>;

function decodeIssueLabelObject(value: unknown, path: string) {
  requireObject(value, path);
  // The issue label schema does not require a name.
  optionalField(value, "name", `${path}.name`, string);
  return value;
}

/**
 * Decodes an issue label, which the REST API may return as a plain name.
 *
 * @throws Error when the label is neither a string nor a label object.
 */
export function decodeIssueLabel(value: unknown, path: string) {
  return typeof value === "string" ? value : decodeIssueLabelObject(value, path);
}

/** An issue label: a label object, or a plain label name. */
export type IssueLabel = ReturnType<typeof decodeIssueLabel>;

/**
 * Decodes a reference that only identifies a pull request, as returned by
 * commit-to-pull lookups, head-branch searches and pull creation.
 *
 * @throws Error when `number` is missing.
 */
export function decodePullReference(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "number", `${path}.number`, number);
  return value;
}

/** A pull request identified only by its number. */
export type PullReference = ReturnType<typeof decodePullReference>;

/**
 * Decodes an open pull request from the repository listing; reconciliation
 * reads its number and its body for tracking-issue links.
 *
 * @throws Error when `number` is missing or `body` is not a string or null.
 */
export function decodeOpenPull(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "number", `${path}.number`, number);
  optionalField(value, "body", `${path}.body`, nullable(string));
  return value;
}

/** A pull request from the open-pull listing. */
export type OpenPull = ReturnType<typeof decodeOpenPull>;

/**
 * Decodes a full pull request (`GET /pulls/{number}`).
 *
 * @throws Error when a field the action reads is missing or malformed.
 */
export function decodePullRequest(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "number", `${path}.number`, number);
  // `open` or `closed`; readiness never reads it.
  optionalField(value, "state", `${path}.state`, string);
  // Set once a closed pull request is merged.
  optionalField(value, "merged", `${path}.merged`, boolean);
  optionalField(value, "body", `${path}.body`, nullable(string));
  field(value, "head", `${path}.head`, decodeCommitRef);
  field(value, "labels", `${path}.labels`, arrayOf(decodeLabel));
  return value;
}

/** A pull request with its current head commit and labels. */
export type PullRequest = ReturnType<typeof decodePullRequest>;

/**
 * Decodes an object that names a commit by `sha`.
 *
 * @throws Error when `sha` is not a string.
 */
export function decodeCommitRef(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "sha", `${path}.sha`, string);
  return value;
}

/**
 * Decodes one changed file of a pull request.
 *
 * @throws Error when `filename` is not a string.
 */
export function decodePullFile(value: unknown, path: string) {
  requireObject(value, path);
  // Repository-relative path after the change.
  field(value, "filename", `${path}.filename`, string);
  return value;
}

/** A changed file of a pull request. */
export type PullFile = ReturnType<typeof decodePullFile>;

/**
 * Decodes an issue; the issue endpoints also return pull requests, which
 * carry a `pull_request` field.
 *
 * @throws Error when a field the action reads is missing or malformed.
 */
export function decodeIssue(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "number", `${path}.number`, number);
  // State and labels are optional: incident sweeps only read number and body.
  optionalField(value, "state", `${path}.state`, string);
  optionalField(value, "title", `${path}.title`, string);
  // Incident and dashboard issues carry their machine-readable state here.
  optionalField(value, "body", `${path}.body`, nullable(string));
  optionalField(value, "labels", `${path}.labels`, arrayOf(decodeIssueLabel));
  // Present (with any value) when the issue is a pull request.
  optionalField(value, "pull_request", `${path}.pull_request`, unknownValue);
  optionalField(value, "milestone", `${path}.milestone`, nullable(decodeMilestoneReference));
  optionalField(value, "created_at", `${path}.created_at`, string);
  optionalField(value, "updated_at", `${path}.updated_at`, string);
  // The author; forge adoption issues are only trusted from bot authors.
  optionalField(value, "user", `${path}.user`, nullable(decodeCommentAuthor));
  return value;
}

/** An issue or pull request from the issue endpoints. */
export type Issue = ReturnType<typeof decodeIssue>;

/** An issue whose body is known to be a string. */
export type IssueWithBody = Issue & { body: string };

function decodeMilestoneReference(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "number", `${path}.number`, number);
  return value;
}

function decodeCommentAuthor(value: unknown, path: string) {
  requireObject(value, path);
  optionalField(value, "login", `${path}.login`, string);
  // `Bot` for GitHub Apps and `github-actions`; incident state records are
  // only trusted from bot authors.
  optionalField(value, "type", `${path}.type`, string);
  return value;
}

/**
 * Decodes an issue or pull request comment.
 *
 * @throws Error when `id` is missing, `body` is not a string or a present
 *   author is malformed.
 */
export function decodeIssueComment(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "id", `${path}.id`, number);
  optionalField(value, "body", `${path}.body`, string);
  // Null for a deleted account.
  optionalField(value, "user", `${path}.user`, nullable(decodeCommentAuthor));
  return value;
}

/** An issue or pull request comment. */
export type IssueComment = ReturnType<typeof decodeIssueComment>;

/**
 * Decodes one commit of a pull request's commit listing; the AI attribution
 * gate reads its sha and message.
 *
 * @throws Error when `sha` or the commit message is missing.
 */
export function decodePullCommit(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "sha", `${path}.sha`, string);
  field(value, "commit", `${path}.commit`, (commit: unknown, commitPath: string) => {
    requireObject(commit, commitPath);
    field(commit, "message", `${commitPath}.message`, string);
    return commit;
  });
  return value;
}

/** A commit of a pull request's commit listing. */
export type PullCommit = ReturnType<typeof decodePullCommit>;

/**
 * Decodes a pull request review. Only the fields the AI attribution gate uses
 * to find, compare and dismiss its own review are required.
 *
 * @throws Error when `id` or `state` is missing, or a present body or author
 *   is malformed.
 */
export function decodePullReview(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "id", `${path}.id`, number);
  field(value, "state", `${path}.state`, string);
  optionalField(value, "body", `${path}.body`, string);
  // Null for a deleted account.
  optionalField(value, "user", `${path}.user`, nullable(decodeCommentAuthor));
  return value;
}

/** A pull request review. */
export type PullReview = ReturnType<typeof decodePullReview>;

/**
 * Decodes the authenticated identity behind the client's token, so the AI
 * attribution gate recognizes its own reviews.
 *
 * @throws Error when `login` is missing.
 */
export function decodeAuthenticatedUser(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "login", `${path}.login`, string);
  return value;
}

/** The authenticated identity behind the client's token. */
export type AuthenticatedUser = ReturnType<typeof decodeAuthenticatedUser>;

/** Body for creating a pull request review. */
export interface PullReviewRequest {
  /** The review verdict; the automation only files `REQUEST_CHANGES`. */
  event: "REQUEST_CHANGES";
  /** The review body. */
  body: string;
}

function decodeOptionalCommit(value: unknown, path: string) {
  requireObject(value, path);
  optionalField(value, "sha", `${path}.sha`, string);
  return value;
}

/**
 * Decodes an issue timeline event. Only commit and force-push events are
 * used, so every field is optional.
 *
 * @throws Error when a present field is malformed.
 */
export function decodeTimelineEvent(value: unknown, path: string) {
  requireObject(value, path);
  // Event kind, for example `committed` or `head_ref_force_pushed`.
  optionalField(value, "event", `${path}.event`, string);
  // Commit of a `committed` event.
  optionalField(value, "sha", `${path}.sha`, string);
  // Head before and after a force push.
  optionalField(value, "before_commit", `${path}.before_commit`, nullable(decodeOptionalCommit));
  optionalField(value, "after_commit", `${path}.after_commit`, nullable(decodeOptionalCommit));
  return value;
}

/** An issue timeline event. */
export type TimelineEvent = ReturnType<typeof decodeTimelineEvent>;

/**
 * Decodes a check run.
 *
 * @throws Error when `id` or `name` is missing or a present field is malformed.
 */
export function decodeCheckRun(value: unknown, path: string) {
  requireObject(value, path);
  // Increases with creation time, so the highest id is the latest run.
  field(value, "id", `${path}.id`, number);
  field(value, "name", `${path}.name`, string);
  // `queued`, `in_progress` or `completed`.
  optionalField(value, "status", `${path}.status`, string);
  // Set once the check run is completed.
  optionalField(value, "conclusion", `${path}.conclusion`, nullable(string));
  // For Actions check runs, links to the workflow run (`/actions/runs/{id}`).
  optionalField(value, "details_url", `${path}.details_url`, nullable(string));
  return value;
}

/** A check run on a commit. */
export type CheckRun = ReturnType<typeof decodeCheckRun>;

/**
 * Decodes a workflow job step.
 *
 * @throws Error when `name` is missing.
 */
export function decodeWorkflowStep(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "name", `${path}.name`, string);
  optionalField(value, "conclusion", `${path}.conclusion`, nullable(string));
  return value;
}

/** A step of a workflow job. */
export type WorkflowStep = ReturnType<typeof decodeWorkflowStep>;

/**
 * Decodes a workflow job.
 *
 * @throws Error when `name` is missing or a present field is malformed.
 */
export function decodeWorkflowJob(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "name", `${path}.name`, string);
  optionalField(value, "status", `${path}.status`, string);
  optionalField(value, "conclusion", `${path}.conclusion`, nullable(string));
  // Nullable in the REST contract.
  optionalField(value, "html_url", `${path}.html_url`, nullable(string));
  optionalField(value, "steps", `${path}.steps`, nullable(arrayOf(decodeWorkflowStep)));
  return value;
}

/** A job of one workflow run attempt. */
export type WorkflowJob = ReturnType<typeof decodeWorkflowJob>;

function decodeHeadOwner(value: unknown, path: string) {
  requireObject(value, path);
  optionalField(value, "login", `${path}.login`, string);
  return value;
}

function decodeHeadRepository(value: unknown, path: string) {
  requireObject(value, path);
  optionalField(value, "owner", `${path}.owner`, nullable(decodeHeadOwner));
  return value;
}

/**
 * Decodes a workflow run, from the API or a `workflow_run` event payload. A
 * run describes its latest attempt unless it was read per attempt.
 *
 * @throws Error when a field the action reads is missing or malformed.
 */
export function decodeWorkflowRun(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "id", `${path}.id`, number);
  // Workflow name; incidents and gates match workflows by name. Nullable in
  // the REST contract: a run without a name never matches a workflow.
  optionalField(value, "name", `${path}.name`, nullable(string));
  // Triggering event, for example `push`, `pull_request` or `schedule`.
  optionalField(value, "event", `${path}.event`, string);
  // Nullable in the REST contract.
  optionalField(value, "status", `${path}.status`, nullable(string));
  optionalField(value, "conclusion", `${path}.conclusion`, nullable(string));
  field(value, "head_sha", `${path}.head_sha`, string);
  // Null for some runs (for example after the branch was deleted).
  optionalField(value, "head_branch", `${path}.head_branch`, nullable(string));
  optionalField(value, "html_url", `${path}.html_url`, string);
  // 1 for the first attempt; a rerun keeps the id and increments it.
  optionalField(value, "run_attempt", `${path}.run_attempt`, number);
  optionalField(value, "run_started_at", `${path}.run_started_at`, string);
  optionalField(value, "created_at", `${path}.created_at`, string);
  // Last update of the attempt; for a completed run, its completion time.
  optionalField(value, "updated_at", `${path}.updated_at`, string);
  // Pull requests GitHub associated with the run; empty for fork pull requests.
  optionalField(value, "pull_requests", `${path}.pull_requests`, nullable(arrayOf(decodePullReference)));
  optionalField(value, "head_repository", `${path}.head_repository`, nullable(decodeHeadRepository));
  return value;
}

/** A workflow run attempt. */
export type WorkflowRun = ReturnType<typeof decodeWorkflowRun>;

/** A workflow run attempt whose workflow name is known. */
export type NamedWorkflowRun = WorkflowRun & { name: string };

/** Whether a run has a workflow name to match configured workflows and incidents by. */
export function hasWorkflowName(run: WorkflowRun): run is NamedWorkflowRun {
  return typeof run.name === "string";
}

/**
 * Decodes a repository.
 *
 * @throws Error when `default_branch` is not a string.
 */
export function decodeRepository(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "default_branch", `${path}.default_branch`, string);
  return value;
}

/** A repository and its default branch. */
export type Repository = ReturnType<typeof decodeRepository>;

/**
 * Decodes a branch.
 *
 * @throws Error when the branch has no `commit.sha`.
 */
export function decodeBranch(value: unknown, path: string) {
  requireObject(value, path);
  // The branch head.
  field(value, "commit", `${path}.commit`, decodeCommitRef);
  return value;
}

/** A branch and its head commit. */
export type Branch = ReturnType<typeof decodeBranch>;

/**
 * Decodes a milestone.
 *
 * @throws Error when a field the dashboard reads is missing or malformed.
 */
export function decodeMilestone(value: unknown, path: string) {
  requireObject(value, path);
  field(value, "number", `${path}.number`, number);
  field(value, "title", `${path}.title`, string);
  field(value, "open_issues", `${path}.open_issues`, number);
  field(value, "closed_issues", `${path}.closed_issues`, number);
  optionalField(value, "due_on", `${path}.due_on`, nullable(string));
  return value;
}

/** A milestone with its issue counts. */
export type Milestone = ReturnType<typeof decodeMilestone>;

/**
 * Decodes a repository contents response. The fields are only checked for
 * type here; the caller decides whether the response is a base64 file, so a
 * directory listing or a symlink is reported there with its path.
 *
 * @throws Error when the response is not an object or a field has the wrong type.
 */
export function decodeContentFile(value: unknown, path: string) {
  requireObject(value, path);
  // `file`, `dir`, `symlink` or `submodule`.
  optionalField(value, "type", `${path}.type`, string);
  optionalField(value, "encoding", `${path}.encoding`, string);
  optionalField(value, "content", `${path}.content`, string);
  optionalField(value, "path", `${path}.path`, string);
  // Blob sha; required by the API to replace an existing file.
  optionalField(value, "sha", `${path}.sha`, string);
  return value;
}

/** A repository contents response. */
export type ContentFile = ReturnType<typeof decodeContentFile>;

/**
 * The text of a contents response.
 *
 * @param file - A `GitHubApi.getFile` result; null when the file does not exist.
 * @returns The UTF-8 text, or undefined when the file does not exist.
 * @throws Error when the path is not a file or the content is not inlined as
 *   base64 (GitHub omits it for files larger than 1 MB).
 */
export function contentFileText(file: ContentFile | null): string | undefined {
  if (!file) return undefined;
  if (file.type !== "file" || file.encoding !== "base64" || file.content === undefined) throw new Error(`unexpected contents response for ${file.path}`);
  return Buffer.from(file.content, "base64").toString("utf8");
}

// Dispatch inputs are strings, or numbers when the caller declares a number
// input; both are converted with `Number` by the entry points.
function stringOrNumber(value: unknown, path: string): string | number {
  if (typeof value !== "string" && typeof value !== "number") throw new Error(`${path} must be a string or a number`);
  return value;
}

function decodeEventInputs(value: unknown, path: string) {
  requireObject(value, path);
  optionalField(value, "pull_request_number", `${path}.pull_request_number`, stringOrNumber);
  optionalField(value, "workflow_run_id", `${path}.workflow_run_id`, stringOrNumber);
  return value;
}

/**
 * Decodes the subset of a webhook event payload the entry points read.
 *
 * @throws Error when a present field is malformed.
 */
export function decodeActionEvent(value: unknown, path: string) {
  requireObject(value, path);
  // Activity type, for example `opened`, `synchronize` or `closed`.
  optionalField(value, "action", `${path}.action`, string);
  // Previous head sha of a `synchronize` event.
  optionalField(value, "before", `${path}.before`, string);
  // `workflow_dispatch` inputs; null when the workflow declares none.
  optionalField(value, "inputs", `${path}.inputs`, nullable(decodeEventInputs));
  optionalField(value, "pull_request", `${path}.pull_request`, decodePullReference);
  optionalField(value, "repository", `${path}.repository`, decodeRepository);
  optionalField(value, "workflow_run", `${path}.workflow_run`, decodeWorkflowRun);
  return value;
}

/** A webhook event payload. */
export type ActionEvent = ReturnType<typeof decodeActionEvent>;

/** Output of a check run: a title and a Markdown summary. */
export interface CheckRunOutput {
  title: string;
  summary: string;
}

/** Body of a check-run create request. */
export interface CheckRunRequest {
  name: string;
  head_sha: string;
  /** `in_progress` or `completed`. */
  status: string;
  /** Required when `status` is `completed`. */
  conclusion?: string;
  output: CheckRunOutput;
}

/** Body of a check-run update request; the name and head sha are fixed at creation. */
export type CheckRunUpdate = Omit<CheckRunRequest, "name" | "head_sha">;

/**
 * The update body for an existing check run: the create body without the
 * fields that are fixed at creation.
 */
export function checkRunUpdate(body: CheckRunRequest): CheckRunUpdate {
  const { name: _name, head_sha: _headSha, ...update } = body;
  return update;
}

/** Label attributes used when a managed label has to be created. */
export interface LabelDefinitionRequest {
  /** Six hex digits without `#`. */
  color: string;
  description: string;
}

/** Body of an issue create or update request. */
export interface IssueRequest {
  title?: string;
  body?: string;
  /** Replaces the whole label list; only sent when the issue is (re)written as a whole. */
  labels?: string[];
  state?: "open" | "closed";
  /** Undefined leaves the reason to GitHub. */
  state_reason?: "completed" | "reopened" | undefined;
}

/** Body of a contents create or update request. */
export interface PutFileRequest {
  message: string;
  /** Base64-encoded file content. */
  content: string;
  branch: string;
  /** Blob sha of the file being replaced; omitted when creating it. */
  sha?: string;
}

/** Body of a pull request create or update request. */
export interface PullRequestRequest {
  title?: string;
  head?: string;
  base?: string;
  body?: string;
  state?: "open" | "closed";
}
