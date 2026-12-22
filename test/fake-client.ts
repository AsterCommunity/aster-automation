/**
 * In-memory stand-in for the GitHub API client.
 *
 * A test supplies only the operations its scenario reaches. Every other
 * operation throws the same TypeError a missing method would, so an
 * unexpected API call still fails the test. GraphQL is only present when the
 * test provides it, because CI diagnostics skips readiness without it.
 */

import type { GitHubApi } from "../src/github-client.ts";

/** Every client operation except GraphQL. */
export type FakeBase = Omit<GitHubApi, "graphql">;

function missing(name: string): () => never {
  return () => {
    throw new TypeError(`client.${name} is not a function`);
  };
}

function defaults(): FakeBase {
  return {
    owner: "",
    repo: "",
    ensureLabel: missing("ensureLabel"),
    listPullFiles: missing("listPullFiles"),
    listPullCommits: missing("listPullCommits"),
    listPullReviews: missing("listPullReviews"),
    createPullReview: missing("createPullReview"),
    dismissPullReview: missing("dismissPullReview"),
    getAuthenticatedUser: missing("getAuthenticatedUser"),
    getPull: missing("getPull"),
    listOpenPulls: missing("listOpenPulls"),
    getIssue: missing("getIssue"),
    addIssueLabels: missing("addIssueLabels"),
    removeIssueLabel: missing("removeIssueLabel"),
    listIssueComments: missing("listIssueComments"),
    listIssueTimeline: missing("listIssueTimeline"),
    createIssueComment: missing("createIssueComment"),
    updateIssueComment: missing("updateIssueComment"),
    listCheckRuns: missing("listCheckRuns"),
    getWorkflowRun: missing("getWorkflowRun"),
    listWorkflowRunJobs: missing("listWorkflowRunJobs"),
    listWorkflowRunsForSha: missing("listWorkflowRunsForSha"),
    getWorkflowRunAttempt: missing("getWorkflowRunAttempt"),
    listWorkflowRunAttemptJobs: missing("listWorkflowRunAttemptJobs"),
    listPullsForCommit: missing("listPullsForCommit"),
    listOpenPullsByHead: missing("listOpenPullsByHead"),
    createCheckRun: missing("createCheckRun"),
    updateCheckRun: missing("updateCheckRun"),
    listOpenIssues: missing("listOpenIssues"),
    listIssues: missing("listIssues"),
    listMilestones: missing("listMilestones"),
    getBranch: missing("getBranch"),
    getRepository: missing("getRepository"),
    createIssue: missing("createIssue"),
    updateIssue: missing("updateIssue"),
    getBranchRef: missing("getBranchRef"),
    createBranchRef: missing("createBranchRef"),
    resetBranchRef: missing("resetBranchRef"),
    getFile: missing("getFile"),
    getFileText: missing("getFileText"),
    putFile: missing("putFile"),
    createPull: missing("createPull"),
    updatePull: missing("updatePull"),
  };
}

/**
 * Builds a fake client.
 *
 * @param overrides - The operations (and owner or repo) the test provides;
 *   extra properties such as label-state helpers are kept.
 * @returns A client whose other operations throw when called. `NoInfer`
 *   keeps the expected client type at a call site from being inferred as the
 *   overrides, so the overrides are checked as written.
 */
export function fakeClient<O extends Partial<GitHubApi>>(overrides: O): FakeBase & NoInfer<O> {
  return { ...defaults(), ...overrides };
}
