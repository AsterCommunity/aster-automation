import assert from "node:assert/strict";
import test from "node:test";

import type { GitHubApi } from "../src/github-client.ts";
import type { CheckRunRequest, CheckRunUpdate, PullRequest } from "../src/github-types.ts";
import { fakeClient } from "./fake-client.ts";
import { labelState } from "./label-state.ts";
import { item } from "./support.ts";
import { runPrAutomation } from "./test-pr-automation.ts";

function baseClient<O extends Partial<GitHubApi>>(overrides: O) {
  return fakeClient({
    owner: "AsterCommunity",
    repo: "AsterDrive",
    ensureLabel: async () => {},
    getPull: async (number) => pull({ number }),
    listPullFiles: async () => [],
    listCheckRuns: async () => [],
    listWorkflowRunsForSha: async () => [],
    cancelWorkflowRun: async () => {},
    createCheckRun: async () => {},
    updateCheckRun: async () => {},
    listIssueComments: async () => [],
    createIssueComment: async () => {},
    listIssueTimeline: async () => [],
    updateIssueComment: async () => {},
    addIssueLabels: async () => {},
    removeIssueLabel: async () => {},
    graphql: async (query) => ({
      data: {
        repository: {
          pullRequest: query.includes("reviewThreads") ? {
            isDraft: false,
            mergeable: "MERGEABLE",
            reviewDecision: null,
            reviews: { nodes: [] },
            reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          } : { closingIssuesReferences: { nodes: [] } },
        },
      },
    }),
    ...overrides,
  });
}

function pull(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 12,
    merged: false,
    state: "open",
    labels: [],
    head: { sha: "abc123" },
    ...overrides,
  };
}

test("open PR preserves manual labels, replaces managed labels, and initializes a pending gate", async () => {
  const labels = labelState({ 12: ["Priority: High", "Scope: Storage", "CI: Passed"] });
  const gates: CheckRunRequest[] = [];
  const client = baseClient({
    getPull: async () => pull({ labels: [{ name: "Priority: High" }, { name: "Scope: Storage" }, { name: "CI: Passed" }] }),
    listPullFiles: async () => [{ filename: "src/webdav/mod.rs" }],
    ...labels,
    createCheckRun: async (body) => gates.push(body),
  });
  await runPrAutomation({
    client,
    event: { action: "opened", pull_request: pull() },
  });
  assert.deepEqual(new Set(labels.final(12)), new Set(["Priority: High", "Rust", "Scope: WebDAV", "Risk: High", "CI: Running"]));
  assert.equal(item(gates, 0).status, "in_progress");
  assert.match(item(gates, 0).output.summary, /WebDAV Compatibility: pending/);
});

test("metadata-only PR initializes a successful gate", async () => {
  const gates: CheckRunRequest[] = [];
  const labels = labelState({ 12: [] });
  const client = baseClient({
    listPullFiles: async () => [{ filename: "README.md" }],
    createCheckRun: async (body) => gates.push(body),
    ...labels,
  });
  await runPrAutomation({ client, event: { action: "opened", pull_request: pull() } });
  assert.equal(item(gates, 0).status, "completed");
  assert.equal(item(gates, 0).conclusion, "success");
  assert.ok(labels.final(12).includes("Documentation"));
  assert.ok(!labels.final(12).includes("CI: Running"));
});

test("metadata-only update resolves an existing stale diagnostics comment", async () => {
  const updates: { id: number; body: string }[] = [];
  const client = baseClient({
    listPullFiles: async () => [{ filename: "README.md" }],
    listIssueComments: async () => [{ id: 9, body: "<!-- asterdrive-ci-diagnostics -->\nold failure" }],
    updateIssueComment: async (id, body) => updates.push({ id, body }),
  });
  await runPrAutomation({ client, event: { action: "synchronize", pull_request: pull() } });
  assert.equal(item(updates, 0).id, 9);
  assert.match(item(updates, 0).body, /No path-filtered CI workflows are required/);
});

test("reopened PR preserves passed CI state from its current gate", async () => {
  const labels = labelState({ 12: ["Rust", "CI: Running"] });
  const client = baseClient({
    getPull: async () => pull({ labels: [{ name: "Rust" }, { name: "CI: Running" }] }),
    listPullFiles: async () => [{ filename: "Cargo.toml" }],
    listCheckRuns: async () => [{ id: 99, name: "PR Gate", status: "completed", conclusion: "success" }],
    ...labels,
  });
  await runPrAutomation({ client, event: { action: "reopened", pull_request: pull() } });
  assert.deepEqual(new Set(labels.final(12)), new Set(["Rust", "Dependencies", "CI: Passed"]));
});

test("closed PR keeps linked issue in progress while another closing PR is open", async () => {
  const labels = labelState({ 12: [], 44: ["Wait For PR", "Status: In Progress"] });
  const client = baseClient({
    ...labels,
    graphql: async () => ({
      data: {
        repository: {
          pullRequest: {
            closingIssuesReferences: {
              nodes: [{
                number: 44,
                labels: { nodes: [{ name: "Wait For PR" }, { name: "Status: In Progress" }] },
                closedByPullRequestsReferences: { nodes: [{ number: 12, state: "CLOSED" }, { number: 13, state: "OPEN" }] },
              }],
            },
          },
        },
      },
    }),
  });
  await runPrAutomation({ client, event: { action: "closed", pull_request: pull() } });
  assert.deepEqual(labels.ops, []);
});

test("merged PR marks itself and clears linked issue lifecycle when it is the last PR", async () => {
  const labels = labelState({ 12: ["Rust", "Status: In Progress", "CI: Running", "CI: Passed"], 44: ["Bug", "Wait For PR", "Status: In Progress"] });
  const client = baseClient({
    getPull: async () => pull({ merged: true, labels: [{ name: "Rust" }, { name: "Status: In Progress" }, { name: "CI: Running" }, { name: "CI: Passed" }] }),
    ...labels,
    graphql: async () => ({
      data: {
        repository: {
          pullRequest: {
            closingIssuesReferences: {
              nodes: [{
                number: 44,
                labels: { nodes: [{ name: "Bug" }, { name: "Wait For PR" }, { name: "Status: In Progress" }] },
                closedByPullRequestsReferences: { nodes: [{ number: 12, state: "MERGED" }] },
              }],
            },
          },
        },
      },
    }),
  });
  await runPrAutomation({
    client,
    event: { action: "closed", pull_request: pull() },
  });
  assert.deepEqual(new Set(labels.final(12)), new Set(["Rust", "Merged"]));
  assert.deepEqual(labels.final(44), ["Bug"]);
});

test("closed unmerged PR clears its CI lifecycle labels", async () => {
  const labels = labelState({ 12: ["Rust", "CI: Running", "CI: Passed"] });
  const client = baseClient({
    getPull: async () => pull({ labels: [{ name: "Rust" }, { name: "CI: Running" }, { name: "CI: Passed" }] }),
    ...labels,
  });
  await runPrAutomation({ client, event: { action: "closed", pull_request: pull() } });
  assert.deepEqual(labels.final(12), ["Rust"]);
});

test("closed PR cancels its pending gate and readiness check", async () => {
  const updates: { id: number; body: CheckRunUpdate }[] = [];
  const client = baseClient({
    getPull: async () => pull({ merged: true }),
    listCheckRuns: async () => [
      { id: 99, name: "PR Gate", status: "in_progress", conclusion: null },
      { id: 100, name: "PR Readiness", status: "in_progress", conclusion: null },
      { id: 101, name: "External Check", status: "in_progress", conclusion: null },
    ],
    updateCheckRun: async (id, body) => updates.push({ id, body }),
  });
  const result = await runPrAutomation({ client, event: { action: "closed", pull_request: pull() } });
  assert.deepEqual(updates, [99, 100].map((id) => ({
    id,
    body: {
      status: "completed",
      conclusion: "cancelled",
      output: {
        title: "Pull request merged before CI completed",
        summary: "The pull request was merged before all required CI workflows reached a terminal state.",
      },
    },
  })));
  assert.deepEqual(result, {
    outcome: "reconciled_closed_pull",
    pull: 12,
    state: "merged",
    sha: "abc123",
    cancelledRuns: 0,
  });
});

test("closed PR cancels pending gates from every historical head", async () => {
  const updates: { id: number; body: CheckRunUpdate }[] = [];
  const client = baseClient({
    getPull: async () => pull({ merged: true, head: { sha: "current" } }),
    listIssueTimeline: async () => [
      { event: "committed", sha: "old-linear" },
      {
        event: "head_ref_force_pushed",
        before_commit: { sha: "old-force-pushed" },
        after_commit: { sha: "current" },
      },
    ],
    listCheckRuns: async (sha) => ({
      current: [
        { id: 103, name: "PR Gate", status: "in_progress", conclusion: null },
        { id: 104, name: "PR Readiness", status: "queued", conclusion: null },
      ],
      "old-linear": [
        { id: 101, name: "PR Gate", status: "in_progress", conclusion: null },
        { id: 100, name: "PR Gate", status: "completed", conclusion: "failure" },
      ],
      "old-force-pushed": [{ id: 102, name: "PR Gate", status: "queued", conclusion: null }],
    })[sha] || [],
    updateCheckRun: async (id, body) => updates.push({ id, body }),
  });
  await runPrAutomation({ client, event: { action: "closed", pull_request: pull() } });
  assert.deepEqual(updates.map(({ id }) => id), [103, 104, 101, 102]);
  assert.ok(updates.every(({ body }) => body.conclusion === "cancelled"));
});

test("merged PR cancels the queued and running workflow runs of every head it had", async () => {
  const cancelled: number[] = [];
  const client = baseClient({
    getPull: async () => pull({ merged: true, head: { sha: "current" } }),
    listIssueTimeline: async () => [
      { event: "committed", sha: "old-linear" },
      {
        event: "head_ref_force_pushed",
        before_commit: { sha: "old-force-pushed" },
        after_commit: { sha: "current" },
      },
    ],
    listWorkflowRunsForSha: async (sha) =>
      ({
        current: [
          { id: 31, status: "in_progress", head_sha: sha },
          { id: 32, status: "completed", head_sha: sha },
        ],
        "old-linear": [
          { id: 33, status: "queued", head_sha: sha },
          { id: 34, status: "completed", head_sha: sha },
        ],
      })[sha] || [],
    cancelWorkflowRun: async (id) => {
      if (id === 33) throw new Error("409: the run finished before the cancellation landed");
      cancelled.push(id);
    },
  });
  const result = await runPrAutomation({ client, event: { action: "closed", pull_request: pull() } });
  // The queued and in-flight runs of both heads are cancelled; the finished
  // ones are left alone and a refusal (the run finished in between) is a
  // no-op, not a failure.
  assert.deepEqual(cancelled, [31]);
  assert.equal(result.outcome === "reconciled_closed_pull" && result.cancelledRuns, 2);
});

test("synchronize cancels the gate for the immediately superseded head", async () => {
  const updates: { id: number; body: CheckRunUpdate }[] = [];
  const client = baseClient({
    listPullFiles: async () => [{ filename: "src/webdav/mod.rs" }],
    listCheckRuns: async (sha) => sha === "previous"
      ? [{ id: 88, name: "PR Gate", status: "in_progress", conclusion: null }]
      : [],
    updateCheckRun: async (id, body) => updates.push({ id, body }),
  });
  await runPrAutomation({
    client,
    event: { action: "synchronize", before: "previous", pull_request: pull() },
  });
  assert.equal(item(updates, 0).id, 88);
  assert.equal(item(updates, 0).body.conclusion, "cancelled");
  assert.match(item(updates, 0).body.output.title, /Superseded/);
});

test("manual reconciliation finalizes a closed PR gate by number", async () => {
  const updates: { id: number; body: CheckRunUpdate }[] = [];
  const client = baseClient({
    getPull: async (number) => {
      assert.equal(number, 526);
      return pull({ merged: true, state: "closed" });
    },
    listCheckRuns: async () => [{ id: 99, name: "PR Gate", status: "in_progress", conclusion: null }],
    updateCheckRun: async (id, body) => updates.push({ id, body }),
  });
  await runPrAutomation({ client, event: { inputs: { pull_request_number: "526" } } });
  assert.equal(item(updates, 0).body.conclusion, "cancelled");
});

test("manual reconciliation rejects an open PR", async () => {
  const client = baseClient({ getPull: async () => pull({ state: "open" }) });
  await assert.rejects(
    runPrAutomation({ client, event: { inputs: { pull_request_number: "12" } } }),
    /requires a closed pull request/,
  );
});
