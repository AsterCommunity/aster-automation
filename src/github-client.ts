/**
 * Minimal GitHub REST and GraphQL client built on `fetch`.
 *
 * Every response is decoded at this boundary (see github-types.ts), so the
 * rest of the action only sees typed values. The client has no retry logic:
 * a failed request throws, and the triggering workflow or the next scheduled
 * reconciliation retries the whole operation, which is idempotent.
 */

import { isUnknownArray, property } from "./decode.ts";
import type { Decoder } from "./decode.ts";
import {
  decodeAuthenticatedUser,
  decodeBranch,
  decodeCheckRun,
  decodeContentFile,
  decodeIssue,
  decodeIssueComment,
  decodeMilestone,
  decodeOpenPull,
  decodePullCommit,
  decodePullFile,
  decodePullReference,
  decodePullRequest,
  decodePullReview,
  decodeRepository,
  decodeTimelineEvent,
  decodeWorkflowJob,
  decodeWorkflowRun,
} from "./github-types.ts";
import type {
  AuthenticatedUser,
  Branch,
  CheckRun,
  CheckRunRequest,
  CheckRunUpdate,
  ContentFile,
  Issue,
  IssueComment,
  IssueRequest,
  LabelDefinitionRequest,
  Milestone,
  OpenPull,
  PullCommit,
  PullFile,
  PullReference,
  PullRequest,
  PullRequestRequest,
  PullReview,
  PullReviewRequest,
  PutFileRequest,
  Repository,
  TimelineEvent,
  WorkflowJob,
  WorkflowRun,
} from "./github-types.ts";

/** Options for {@link GitHubClient}. */
export interface GitHubClientOptions {
  /** GitHub App installation token or workflow `GITHUB_TOKEN`. */
  token: string;
  /** `owner/repo`, normally `GITHUB_REPOSITORY`. */
  repository: string | undefined;
  /** REST base URL, normally `GITHUB_API_URL`; defaults to github.com. */
  apiUrl?: string | undefined;
}

/**
 * The operations the automation performs against one repository. Entry
 * points depend on this interface rather than the class so tests can supply
 * in-memory fakes.
 */
export interface GitHubApi {
  /** Repository owner, passed to GraphQL queries. */
  readonly owner: string;
  /** Repository name, passed to GraphQL queries. */
  readonly repo: string;
  /** Creates the label with `definition` unless it already exists. */
  ensureLabel(name: string, definition: LabelDefinitionRequest): Promise<void>;
  /** All changed files of a pull request. */
  listPullFiles(number: number): Promise<PullFile[]>;
  /** All commits of a pull request, each with its full message. */
  listPullCommits(number: number): Promise<PullCommit[]>;
  /** All reviews of a pull request. */
  listPullReviews(number: number): Promise<PullReview[]>;
  /** Creates a pull request review. */
  createPullReview(number: number, body: PullReviewRequest): Promise<unknown>;
  /** Dismisses one pull request review with a reason. */
  dismissPullReview(number: number, reviewId: number, message: string): Promise<unknown>;
  /** The authenticated identity behind the client's token. */
  getAuthenticatedUser(): Promise<AuthenticatedUser>;
  /** The current state of a pull request. */
  getPull(number: number): Promise<PullRequest>;
  /** All open pull requests. */
  listOpenPulls(): Promise<OpenPull[]>;
  /** One issue (or pull request) from the issue endpoint. */
  getIssue(number: number): Promise<Issue>;
  /** Adds labels without touching the others. */
  addIssueLabels(number: number, labels: string[]): Promise<unknown>;
  /** Removes one label; a label that is already absent is not an error. */
  removeIssueLabel(number: number, label: string): Promise<unknown>;
  /** All comments of an issue or pull request. */
  listIssueComments(number: number): Promise<IssueComment[]>;
  /** All timeline events of an issue or pull request. */
  listIssueTimeline(number: number): Promise<TimelineEvent[]>;
  createIssueComment(number: number, body: string): Promise<unknown>;
  updateIssueComment(commentId: number, body: string): Promise<unknown>;
  /** All check runs of a commit. */
  listCheckRuns(sha: string): Promise<CheckRun[]>;
  /** A workflow run, describing its latest attempt. */
  getWorkflowRun(runId: number): Promise<WorkflowRun>;
  /** Jobs of the latest attempt of a run. */
  listWorkflowRunJobs(runId: number): Promise<WorkflowJob[]>;
  /** All runs (each as its latest attempt) for a head sha. */
  listWorkflowRunsForSha(sha: string): Promise<WorkflowRun[]>;
  /** One attempt of a run; `getWorkflowRun` describes the latest attempt. */
  getWorkflowRunAttempt(runId: number, attempt: number): Promise<WorkflowRun>;
  /** Jobs of one attempt; `listWorkflowRunJobs` returns the latest attempt's. */
  listWorkflowRunAttemptJobs(runId: number, attempt: number): Promise<WorkflowJob[]>;
  /** Pull requests whose history contains the commit. */
  listPullsForCommit(sha: string): Promise<PullReference[]>;
  /** Open pull requests from `owner:branch`, including forks. */
  listOpenPullsByHead(owner: string, branch: string): Promise<PullReference[]>;
  createCheckRun(body: CheckRunRequest): Promise<unknown>;
  updateCheckRun(id: number, body: CheckRunUpdate): Promise<unknown>;
  /** Open issues (and pull requests) carrying all of `labels`. */
  listOpenIssues(labels?: string[]): Promise<Issue[]>;
  /** Issues (and pull requests) in `state` carrying all of `labels`. */
  listIssues(state?: string, labels?: string[]): Promise<Issue[]>;
  listMilestones(state?: string): Promise<Milestone[]>;
  getBranch(branch: string): Promise<Branch>;
  getRepository(): Promise<Repository>;
  /** Creates an issue and returns it, including its number. */
  createIssue(body: IssueRequest): Promise<Issue>;
  updateIssue(number: number, body: IssueRequest): Promise<unknown>;
  /** The branch ref, or null when the branch does not exist. */
  getBranchRef(branch: string): Promise<unknown>;
  createBranchRef(branch: string, sha: string): Promise<unknown>;
  /** Force-moves an existing branch to `sha`. */
  resetBranchRef(branch: string, sha: string): Promise<unknown>;
  /** A file at `ref`, or null when it does not exist. */
  getFile(path: string, ref: string): Promise<ContentFile | null>;
  /**
   * The text of a file at `ref`, or null when it does not exist. Unlike
   * {@link getFile} it is not limited to the 1 MB of inlined base64 content.
   */
  getFileText(path: string, ref: string): Promise<string | null>;
  /** Creates or replaces a file with one commit on `body.branch`. */
  putFile(path: string, body: PutFileRequest): Promise<unknown>;
  createPull(body: PullRequestRequest): Promise<PullReference>;
  updatePull(number: number, body: PullRequestRequest): Promise<unknown>;
  /**
   * Runs a GraphQL query. The response is returned undecoded; each caller
   * decodes the shape of its own query.
   */
  graphql(query: string, variables: Record<string, unknown>): Promise<unknown>;
}

/**
 * The message of a thrown value.
 *
 * @param error - Anything caught by `catch`.
 * @returns `error.message` for an Error, otherwise its string form.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether `error` is a failed API request with the given HTTP status; request
 * errors carry the status as `(404)` in their message.
 */
export function isHttpError(error: unknown, status: number): boolean {
  return error instanceof Error && error.message.includes(`(${status})`);
}

function contentsPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** {@link GitHubApi} over the GitHub REST and GraphQL HTTP APIs. */
export class GitHubClient implements GitHubApi {
  readonly owner: string;
  readonly repo: string;
  readonly apiUrl: string;
  readonly headers: Readonly<Record<string, string>>;

  /**
   * @throws Error when the token is empty or the repository is not `owner/repo`.
   */
  constructor({ token, repository, apiUrl = "https://api.github.com" }: GitHubClientOptions) {
    if (!token) throw new Error("GITHUB_TOKEN is required");
    if (!repository?.includes("/")) throw new Error("GITHUB_REPOSITORY must be owner/repo");
    // `includes("/")` guarantees both parts.
    const [owner = "", repo = ""] = repository.split("/", 2);
    this.owner = owner;
    this.repo = repo;
    this.apiUrl = apiUrl.replace(/\/$/, "");
    this.headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "astercommunity-automation",
    };
  }

  /**
   * Sends one request.
   *
   * @param method - HTTP method.
   * @param path - Path below the API base URL.
   * @param body - JSON request body, if any.
   * @returns The parsed JSON response (undecoded), or null for 204 and empty bodies.
   * @throws Error `METHOD path failed (status): message` for a non-2xx response.
   */
  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(`${this.apiUrl}${path}`, {
      method,
      headers: this.headers,
      body: body === undefined ? null : JSON.stringify(body),
    });
    if (response.status === 204) return null;
    const text = await response.text();
    const payload: unknown = text ? JSON.parse(text) : null;
    if (!response.ok) {
      throw new Error(`${method} ${path} failed (${response.status}): ${String(property(payload, "message") || text)}`);
    }
    return payload;
  }

  /**
   * Reads every page of a list endpoint, 100 items at a time.
   *
   * @param path - List path, with or without a query string.
   * @param decode - Decoder for one item.
   * @param collectionKey - Property holding the items when the endpoint wraps
   *   them in an object (for example `check_runs`); null for a bare array.
   * @returns All items, in API order.
   * @throws Error when a page is not an array, an item is malformed, or a request fails.
   */
  async paginate<T>(path: string, decode: Decoder<T>, collectionKey: string | null = null): Promise<T[]> {
    const separator = path.includes("?") ? "&" : "?";
    const items: T[] = [];
    for (let page = 1; ; page += 1) {
      const payload = await this.request("GET", `${path}${separator}per_page=100&page=${page}`);
      const batch = collectionKey ? property(payload, collectionKey) : payload;
      if (!isUnknownArray(batch)) {
        throw new Error(`Expected an array from ${path}${collectionKey ? ` at ${collectionKey}` : ""}`);
      }
      items.push(...batch.map((item, index) => decode(item, `${path}[${(page - 1) * 100 + index}]`)));
      // A short page is the last one; this saves the request for an empty page.
      if (batch.length < 100) return items;
    }
  }

  /** Prefixes `path` with this repository's REST path. */
  repoPath(path: string): string {
    return `/repos/${this.owner}/${this.repo}${path}`;
  }

  async ensureLabel(name: string, definition: LabelDefinitionRequest): Promise<void> {
    try {
      await this.request("GET", this.repoPath(`/labels/${encodeURIComponent(name)}`));
    } catch (error) {
      if (!isHttpError(error, 404)) throw error;
      await this.request("POST", this.repoPath("/labels"), { name, ...definition });
    }
  }

  listPullFiles(number: number): Promise<PullFile[]> {
    return this.paginate(this.repoPath(`/pulls/${number}/files`), decodePullFile);
  }

  listPullCommits(number: number): Promise<PullCommit[]> {
    return this.paginate(this.repoPath(`/pulls/${number}/commits`), decodePullCommit);
  }

  listPullReviews(number: number): Promise<PullReview[]> {
    return this.paginate(this.repoPath(`/pulls/${number}/reviews`), decodePullReview);
  }

  createPullReview(number: number, body: PullReviewRequest): Promise<unknown> {
    return this.request("POST", this.repoPath(`/pulls/${number}/reviews`), body);
  }

  dismissPullReview(number: number, reviewId: number, message: string): Promise<unknown> {
    return this.request("PUT", this.repoPath(`/pulls/${number}/reviews/${reviewId}/dismissals`), { message });
  }

  async getAuthenticatedUser(): Promise<AuthenticatedUser> {
    return decodeAuthenticatedUser(await this.request("GET", "/user"), "/user");
  }

  async getPull(number: number): Promise<PullRequest> {
    const path = this.repoPath(`/pulls/${number}`);
    return decodePullRequest(await this.request("GET", path), path);
  }

  listOpenPulls(): Promise<OpenPull[]> {
    return this.paginate(this.repoPath("/pulls?state=open"), decodeOpenPull);
  }

  async getIssue(number: number): Promise<Issue> {
    const path = this.repoPath(`/issues/${number}`);
    return decodeIssue(await this.request("GET", path), path);
  }

  addIssueLabels(number: number, labels: string[]): Promise<unknown> {
    return this.request("POST", this.repoPath(`/issues/${number}/labels`), { labels });
  }

  removeIssueLabel(number: number, label: string): Promise<unknown> {
    return this.requestOptional("DELETE", this.repoPath(`/issues/${number}/labels/${encodeURIComponent(label)}`));
  }

  listIssueComments(number: number): Promise<IssueComment[]> {
    return this.paginate(this.repoPath(`/issues/${number}/comments`), decodeIssueComment);
  }

  listIssueTimeline(number: number): Promise<TimelineEvent[]> {
    return this.paginate(this.repoPath(`/issues/${number}/timeline`), decodeTimelineEvent);
  }

  createIssueComment(number: number, body: string): Promise<unknown> {
    return this.request("POST", this.repoPath(`/issues/${number}/comments`), { body });
  }

  updateIssueComment(commentId: number, body: string): Promise<unknown> {
    return this.request("PATCH", this.repoPath(`/issues/comments/${commentId}`), { body });
  }

  listCheckRuns(sha: string): Promise<CheckRun[]> {
    return this.paginate(this.repoPath(`/commits/${sha}/check-runs`), decodeCheckRun, "check_runs");
  }

  async getWorkflowRun(runId: number): Promise<WorkflowRun> {
    const path = this.repoPath(`/actions/runs/${runId}`);
    return decodeWorkflowRun(await this.request("GET", path), path);
  }

  listWorkflowRunJobs(runId: number): Promise<WorkflowJob[]> {
    return this.paginate(this.repoPath(`/actions/runs/${runId}/jobs`), decodeWorkflowJob, "jobs");
  }

  listWorkflowRunsForSha(sha: string): Promise<WorkflowRun[]> {
    return this.paginate(this.repoPath(`/actions/runs?head_sha=${encodeURIComponent(sha)}`), decodeWorkflowRun, "workflow_runs");
  }

  async getWorkflowRunAttempt(runId: number, attempt: number): Promise<WorkflowRun> {
    const path = this.repoPath(`/actions/runs/${runId}/attempts/${attempt}`);
    return decodeWorkflowRun(await this.request("GET", path), path);
  }

  listWorkflowRunAttemptJobs(runId: number, attempt: number): Promise<WorkflowJob[]> {
    return this.paginate(this.repoPath(`/actions/runs/${runId}/attempts/${attempt}/jobs`), decodeWorkflowJob, "jobs");
  }

  listPullsForCommit(sha: string): Promise<PullReference[]> {
    return this.paginate(this.repoPath(`/commits/${sha}/pulls`), decodePullReference);
  }

  listOpenPullsByHead(owner: string, branch: string): Promise<PullReference[]> {
    const head = encodeURIComponent(`${owner}:${branch}`);
    return this.paginate(this.repoPath(`/pulls?state=open&head=${head}`), decodePullReference);
  }

  createCheckRun(body: CheckRunRequest): Promise<unknown> {
    return this.request("POST", this.repoPath("/check-runs"), body);
  }

  updateCheckRun(id: number, body: CheckRunUpdate): Promise<unknown> {
    return this.request("PATCH", this.repoPath(`/check-runs/${id}`), body);
  }

  listOpenIssues(labels: string[] = []): Promise<Issue[]> {
    return this.listIssues("open", labels);
  }

  listIssues(state = "open", labels: string[] = []): Promise<Issue[]> {
    const query = labels.length > 0 ? `&labels=${encodeURIComponent(labels.join(","))}` : "";
    return this.paginate(this.repoPath(`/issues?state=${encodeURIComponent(state)}${query}`), decodeIssue);
  }

  listMilestones(state = "open"): Promise<Milestone[]> {
    return this.paginate(this.repoPath(`/milestones?state=${encodeURIComponent(state)}`), decodeMilestone);
  }

  async getBranch(branch: string): Promise<Branch> {
    const path = this.repoPath(`/branches/${encodeURIComponent(branch)}`);
    return decodeBranch(await this.request("GET", path), path);
  }

  async getRepository(): Promise<Repository> {
    const path = this.repoPath("");
    return decodeRepository(await this.request("GET", path), path);
  }

  async createIssue(body: IssueRequest): Promise<Issue> {
    const path = this.repoPath("/issues");
    return decodeIssue(await this.request("POST", path, body), path);
  }

  updateIssue(number: number, body: IssueRequest): Promise<unknown> {
    return this.request("PATCH", this.repoPath(`/issues/${number}`), body);
  }

  /**
   * {@link request} that returns null for a 404 instead of throwing.
   *
   * @throws Error for any other failed request.
   */
  async requestOptional(method: string, path: string, body?: unknown): Promise<unknown> {
    try {
      return await this.request(method, path, body);
    } catch (error) {
      if (isHttpError(error, 404)) return null;
      throw error;
    }
  }

  getBranchRef(branch: string): Promise<unknown> {
    return this.requestOptional("GET", this.repoPath(`/git/ref/heads/${contentsPath(branch)}`));
  }

  createBranchRef(branch: string, sha: string): Promise<unknown> {
    return this.request("POST", this.repoPath("/git/refs"), { ref: `refs/heads/${branch}`, sha });
  }

  resetBranchRef(branch: string, sha: string): Promise<unknown> {
    return this.request("PATCH", this.repoPath(`/git/refs/heads/${contentsPath(branch)}`), { sha, force: true });
  }

  async getFile(path: string, ref: string): Promise<ContentFile | null> {
    const url = this.repoPath(`/contents/${contentsPath(path)}?ref=${encodeURIComponent(ref)}`);
    const payload = await this.requestOptional("GET", url);
    return payload === null ? null : decodeContentFile(payload, url);
  }

  async getFileText(path: string, ref: string): Promise<string | null> {
    const url = this.repoPath(`/contents/${contentsPath(path)}?ref=${encodeURIComponent(ref)}`);
    // The raw media type returns the file itself for files up to 100 MB,
    // where the JSON representation omits the content above 1 MB.
    const response = await fetch(`${this.apiUrl}${url}`, {
      method: "GET",
      headers: { ...this.headers, Accept: "application/vnd.github.raw+json" },
    });
    // The status is checked directly rather than through `requestOptional`,
    // so absence is not inferred from an error message.
    if (response.status === 404) return null;
    const text = await response.text();
    if (!response.ok) throw new Error(`GET ${url} failed (${response.status}): ${text}`);
    return text;
  }

  putFile(path: string, body: PutFileRequest): Promise<unknown> {
    return this.request("PUT", this.repoPath(`/contents/${contentsPath(path)}`), body);
  }

  async createPull(body: PullRequestRequest): Promise<PullReference> {
    const path = this.repoPath("/pulls");
    return decodePullReference(await this.request("POST", path, body), path);
  }

  updatePull(number: number, body: PullRequestRequest): Promise<unknown> {
    return this.request("PATCH", this.repoPath(`/pulls/${number}`), body);
  }

  graphql(query: string, variables: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "/graphql", { query, variables });
  }
}
