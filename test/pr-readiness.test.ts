import assert from "node:assert/strict";
import test from "node:test";

import type { GitHubApi } from "../src/github-client.ts";
import type { CheckRunRequest, PullRequest } from "../src/github-types.ts";
import { collectReadiness, updateReadiness } from "../src/pr-readiness.ts";
import { fakeClient } from "./fake-client.ts";
import { config } from "./fixture-config.ts";
import { item } from "./support.ts";

// The readiness GraphQL response the fake client returns by default; tests
// edit a copy to describe other review states.
interface ReadinessResponse {
  data: { repository: { pullRequest: {
    isDraft: boolean;
    mergeable: string;
    reviewDecision: string | null;
    reviews: { nodes: unknown[] };
    reviewThreads: { nodes: unknown[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
  } } };
}

function readinessResponse(): ReadinessResponse {
  return { data: { repository: { pullRequest: {
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: null,
    reviews: { nodes: [{ state: "CHANGES_REQUESTED", submittedAt: "2026-01-01T00:00:00Z", author: { login: "reviewer" }, commit: { oid: "abc123" } }] },
    reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  } } } };
}

function pull(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 517,
    head: { sha: "abc123" },
    labels: [],
    ...overrides,
  };
}

function client<O extends Partial<GitHubApi>>(overrides: O) {
  return fakeClient({
    owner: "AsterCommunity",
    repo: "AsterDrive",
    graphql: async (): Promise<unknown> => readinessResponse(),
    listCheckRuns: async () => [
      { id: 1, name: "PR Gate", status: "completed", conclusion: "success" },
      { id: 2, name: "codecov/patch", status: "completed", conclusion: "failure" },
    ],
    getPull: async () => pull(),
    listIssueComments: async () => [],
    createIssueComment: async () => {},
    updateIssueComment: async () => {},
    createCheckRun: async () => {},
    updateCheckRun: async () => {},
    ...overrides,
  });
}

test("readiness reports external checks and unresolved review threads without mutating reviews", async () => {
  const facts = await collectReadiness(client({
    graphql: async () => ({ data: { repository: { pullRequest: {
      isDraft: false,
      mergeable: "MERGEABLE",
      reviewDecision: "CHANGES_REQUESTED",
      reviews: { nodes: [{ state: "CHANGES_REQUESTED", submittedAt: "2026-01-01T00:00:00Z", author: { login: "reviewer" }, commit: { oid: "abc123" } }] },
      reviewThreads: { nodes: [{ isResolved: false, isOutdated: false }], pageInfo: { hasNextPage: false, endCursor: null } },
    } } } }),
    }), pull(), config);
  assert.deepEqual(facts.blockers, [
    "codecov/patch: failure",
    "1 current review thread(s) unresolved",
    "Human review has requested changes",
  ]);
  assert.equal(facts.currentApprovals, 0);
});

test("a later comment does not erase an active human change request", async () => {
  const facts = await collectReadiness(client({
    graphql: async () => ({ data: { repository: { pullRequest: {
      isDraft: false,
      mergeable: "MERGEABLE",
      reviewDecision: "CHANGES_REQUESTED",
      reviews: { nodes: [
        { state: "CHANGES_REQUESTED", submittedAt: "2026-01-01T00:00:00Z", author: { login: "reviewer" }, commit: { oid: "old" } },
        { state: "COMMENTED", submittedAt: "2026-01-02T00:00:00Z", author: { login: "reviewer" }, commit: { oid: "abc123" } },
      ] },
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    } } } }),
  }), pull(), config);
  assert.ok(facts.blockers.includes("Human review has requested changes"));
});

test("readiness updates one check and one current-head report", async () => {
  const created: CheckRunRequest[] = [];
  const comments: string[] = [];
  await updateReadiness(client({
    createCheckRun: async (body) => created.push(body),
    createIssueComment: async (_number, body) => comments.push(body),
  }), pull(), config);
  assert.equal(item(created, 0).name, "PR Readiness");
  assert.equal(item(created, 0).conclusion, "failure");
  assert.match(item(created, 0).output.summary, /codecov\/patch/);
  assert.match(item(comments, 0), /PR readiness for `abc123`/);
});

test("readiness includes unresolved threads after the first hundred", async () => {
  let calls = 0;
  const first = readinessResponse();
  first.data.repository.pullRequest.reviewDecision = null;
  first.data.repository.pullRequest.reviewThreads = {
    nodes: Array.from({ length: 100 }, () => ({ isResolved: true, isOutdated: false })),
    pageInfo: { hasNextPage: true, endCursor: "page-1" },
  };
  const facts = await collectReadiness(client({
    graphql: async (query, variables) => {
      calls++;
      if (calls === 1) return first;
      assert.match(query, /after: \$cursor/);
      assert.equal(variables["cursor"], "page-1");
      return { data: { repository: { pullRequest: { reviewThreads: {
        nodes: [{ isResolved: false, isOutdated: false }],
        pageInfo: { hasNextPage: false, endCursor: "page-2" },
      } } } } };
    },
  }), pull(), config);
  assert.equal(calls, 2);
  assert.equal(facts.currentThreads, 1);
  assert.ok(facts.blockers.includes("1 current review thread(s) unresolved"));
});

test("pagination failure or invalid cursors cannot preserve a successful readiness check", async () => {
  for (const failure of ["request", "repeated", "missing"]) {
    const first = readinessResponse();
    first.data.repository.pullRequest.reviews.nodes = [];
    first.data.repository.pullRequest.reviewThreads.pageInfo = { hasNextPage: true, endCursor: "same" };
    let calls = 0;
    const created: CheckRunRequest[] = [];
    const result = await updateReadiness(client({
      graphql: async () => {
        if (++calls === 1) return first;
        if (failure === "request") throw new Error("network failure");
        if (failure === "missing") return { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } };
        return first;
      },
      listCheckRuns: async () => [
        { id: 1, name: "PR Gate", status: "completed", conclusion: "success" },
        { id: 2, name: "codecov/patch", status: "completed", conclusion: "success" },
        { id: 3, name: config.readiness.name, status: "completed", conclusion: "success" },
      ],
      createCheckRun: async (body) => created.push(body),
    }), pull(), config);
    assert.equal(result.status, "in_progress");
    assert.equal(result.conclusion, null);
    assert.equal(created.length, 1);
    assert.equal(item(created, 0).status, "in_progress");
    assert.ok(!("conclusion" in item(created, 0)));
    assert.ok(calls <= 2);
  }
});
