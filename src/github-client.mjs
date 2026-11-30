export class GitHubClient {
  constructor({ token, repository, apiUrl = "https://api.github.com" }) {
    if (!token) throw new Error("GITHUB_TOKEN is required");
    if (!repository?.includes("/")) throw new Error("GITHUB_REPOSITORY must be owner/repo");
    [this.owner, this.repo] = repository.split("/", 2);
    this.apiUrl = apiUrl.replace(/\/$/, "");
    this.headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "astercommunity-automation",
    };
  }

  async request(method, path, body) {
    const response = await fetch(`${this.apiUrl}${path}`, {
      method,
      headers: this.headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 204) return null;
    const text = await response.text();
    const payload = text ? JSON.parse(text) : null;
    if (!response.ok) {
      throw new Error(`${method} ${path} failed (${response.status}): ${payload?.message || text}`);
    }
    return payload;
  }

  async paginate(path, collectionKey = null) {
    const separator = path.includes("?") ? "&" : "?";
    const items = [];
    for (let page = 1; ; page += 1) {
      const payload = await this.request("GET", `${path}${separator}per_page=100&page=${page}`);
      const batch = collectionKey ? payload[collectionKey] : payload;
      if (!Array.isArray(batch)) {
        throw new Error(`Expected an array from ${path}${collectionKey ? ` at ${collectionKey}` : ""}`);
      }
      items.push(...batch);
      if (batch.length < 100) return items;
    }
  }

  repoPath(path) {
    return `/repos/${this.owner}/${this.repo}${path}`;
  }

  async ensureLabel(name, definition) {
    try {
      await this.request("GET", this.repoPath(`/labels/${encodeURIComponent(name)}`));
    } catch (error) {
      if (!error.message.includes("(404)")) throw error;
      await this.request("POST", this.repoPath("/labels"), { name, ...definition });
    }
  }

  listPullFiles(number) {
    return this.paginate(this.repoPath(`/pulls/${number}/files`));
  }

  getPull(number) {
    return this.request("GET", this.repoPath(`/pulls/${number}`));
  }

  listOpenPulls() {
    return this.paginate(this.repoPath("/pulls?state=open"));
  }

  getIssue(number) {
    return this.request("GET", this.repoPath(`/issues/${number}`));
  }

  addIssueLabels(number, labels) {
    return this.request("POST", this.repoPath(`/issues/${number}/labels`), { labels });
  }

  // A label that is already absent is not an error.
  removeIssueLabel(number, label) {
    return this.requestOptional("DELETE", this.repoPath(`/issues/${number}/labels/${encodeURIComponent(label)}`));
  }

  listIssueComments(number) {
    return this.paginate(this.repoPath(`/issues/${number}/comments`));
  }

  listIssueTimeline(number) {
    return this.paginate(this.repoPath(`/issues/${number}/timeline`));
  }

  createIssueComment(number, body) {
    return this.request("POST", this.repoPath(`/issues/${number}/comments`), { body });
  }

  updateIssueComment(commentId, body) {
    return this.request("PATCH", this.repoPath(`/issues/comments/${commentId}`), { body });
  }

  listCheckRuns(sha) {
    return this.paginate(this.repoPath(`/commits/${sha}/check-runs`), "check_runs");
  }

  getWorkflowRun(runId) {
    return this.request("GET", this.repoPath(`/actions/runs/${runId}`));
  }

  listWorkflowRunJobs(runId) {
    return this.paginate(this.repoPath(`/actions/runs/${runId}/jobs`), "jobs");
  }

  listWorkflowRunsForSha(sha) {
    return this.paginate(this.repoPath(`/actions/runs?head_sha=${encodeURIComponent(sha)}`), "workflow_runs");
  }

  // One attempt of a run; `getWorkflowRun` describes the latest attempt.
  getWorkflowRunAttempt(runId, attempt) {
    return this.request("GET", this.repoPath(`/actions/runs/${runId}/attempts/${attempt}`));
  }

  // Jobs of one attempt; `listWorkflowRunJobs` returns the latest attempt's.
  listWorkflowRunAttemptJobs(runId, attempt) {
    return this.paginate(this.repoPath(`/actions/runs/${runId}/attempts/${attempt}/jobs`), "jobs");
  }

  listPullsForCommit(sha) {
    return this.paginate(this.repoPath(`/commits/${sha}/pulls`));
  }

  listOpenPullsByHead(owner, branch) {
    const head = encodeURIComponent(`${owner}:${branch}`);
    return this.paginate(this.repoPath(`/pulls?state=open&head=${head}`));
  }

  createCheckRun(body) {
    return this.request("POST", this.repoPath("/check-runs"), body);
  }

  updateCheckRun(id, body) {
    return this.request("PATCH", this.repoPath(`/check-runs/${id}`), body);
  }

  listOpenIssues(labels = []) {
    return this.listIssues("open", labels);
  }

  listIssues(state = "open", labels = []) {
    const query = labels.length > 0 ? `&labels=${encodeURIComponent(labels.join(","))}` : "";
    return this.paginate(this.repoPath(`/issues?state=${encodeURIComponent(state)}${query}`));
  }

  listMilestones(state = "open") {
    return this.paginate(this.repoPath(`/milestones?state=${encodeURIComponent(state)}`));
  }

  getBranch(branch) {
    return this.request("GET", this.repoPath(`/branches/${encodeURIComponent(branch)}`));
  }

  getRepository() {
    return this.request("GET", this.repoPath(""));
  }

  createIssue(body) {
    return this.request("POST", this.repoPath("/issues"), body);
  }

  updateIssue(number, body) {
    return this.request("PATCH", this.repoPath(`/issues/${number}`), body);
  }

  // Returns null for a 404 instead of throwing.
  async requestOptional(method, path, body) {
    try {
      return await this.request(method, path, body);
    } catch (error) {
      if (error.message.includes("(404)")) return null;
      throw error;
    }
  }

  getBranchRef(branch) {
    return this.requestOptional("GET", this.repoPath(`/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`));
  }

  createBranchRef(branch, sha) {
    return this.request("POST", this.repoPath("/git/refs"), { ref: `refs/heads/${branch}`, sha });
  }

  resetBranchRef(branch, sha) {
    return this.request("PATCH", this.repoPath(`/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`), { sha, force: true });
  }

  getFile(path, ref) {
    return this.requestOptional("GET", this.repoPath(`/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`));
  }

  putFile(path, body) {
    return this.request("PUT", this.repoPath(`/contents/${path.split("/").map(encodeURIComponent).join("/")}`), body);
  }

  createPull(body) {
    return this.request("POST", this.repoPath("/pulls"), body);
  }

  updatePull(number, body) {
    return this.request("PATCH", this.repoPath(`/pulls/${number}`), body);
  }

  async graphql(query, variables) {
    return this.request("POST", "/graphql", { query, variables });
  }
}
