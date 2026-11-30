import assert from "node:assert/strict";
import test from "node:test";

import { incidentFingerprint, renderIncidentBody } from "./test-core.ts";
import { runCiDiagnostics } from "./test-ci-diagnostics.ts";
import type { GitHubApi } from "../src/github-client.ts";
import type { WorkflowRun } from "../src/github-types.ts";
import type { CiClient } from "../src/ci-diagnostics.ts";
import type { CheckRunRequest, CheckRunUpdate, IssueRequest } from "../src/github-types.ts";
import { fakeClient } from "./fake-client.ts";
import { defined, item } from "./support.ts";
import { labelState } from "./label-state.ts";

function eventFor(run: Partial<WorkflowRun> = {}) {
  return {
    repository: { default_branch: "master" },
    workflow_run: {
      id: 100,
      name: "Rust CI",
      event: "pull_request",
      status: "completed",
      conclusion: "failure",
      head_branch: "feature",
      head_sha: "abc123",
      html_url: "https://example.test/runs/100",
      pull_requests: [{ number: 12 }],
      ...run,
    },
  };
}

function requiredMethods<O extends Partial<GitHubApi>>(overrides: O) {
  return fakeClient({
    // Incident handling reads the jobs of a specific attempt; tests describe
    // them once through listWorkflowRunJobs.
    listWorkflowRunAttemptJobs: async (runId: number) => (overrides.listWorkflowRunJobs ? overrides.listWorkflowRunJobs(runId) : []),
    getWorkflowRun: async (): Promise<WorkflowRun> => {
      throw new Error("GET /actions/runs failed (404): Not Found");
    },
    ensureLabel: async () => {},
    addIssueLabels: async () => {},
    removeIssueLabel: async () => {},
    listWorkflowRunsForSha: async () => [],
    listPullsForCommit: async () => [],
    listOpenPullsByHead: async () => [],
    listIssueComments: async () => [],
    createIssueComment: async () => {},
    updateIssueComment: async () => {},
    ...overrides,
  });
}

test("fork PR is resolved by head when workflow and commit associations are empty", async () => {
  const checkUpdates: { id: number; body: CheckRunUpdate }[] = [];
  const headLookups: { owner: string; branch: string }[] = [];
  let checkListCalls = 0;
  const client = requiredMethods({
    listOpenPullsByHead: async (owner, branch) => {
      headLookups.push({ owner, branch });
      return [{ number: 12 }];
    },
    getPull: async () => ({
      number: 12,
      state: "open",
      head: { sha: "abc123" },
      labels: [{ name: "Rust" }, { name: "CI: Running" }],
    }),
    listPullFiles: async () => [{ filename: ".cargo/audit.toml" }],
    listCheckRuns: async () => {
      checkListCalls += 1;
      if (checkListCalls === 1) {
        return [{
          id: 10,
          name: "Security Audit",
          details_url: "https://github.com/AsterCommunity/AsterDrive/actions/runs/100/job/1",
        }];
      }
      return [{ id: 99, name: "PR Gate", status: "in_progress", conclusion: null }];
    },
    getWorkflowRun: async () => ({
      id: 100,
      name: "Security Audit",
      head_sha: "abc123",
      status: "completed",
      conclusion: "success",
      run_started_at: "2026-08-12T00:00:00Z",
      html_url: "https://example.test/runs/100",
    }),
    listWorkflowRunJobs: async () => [{ name: "Tests", status: "completed", conclusion: "success", steps: [] }],
    updateCheckRun: async (id, body) => checkUpdates.push({ id, body }),
  });

  await runCiDiagnostics({
    client,
    event: eventFor({
      name: "Security Audit",
      pull_requests: [],
      head_repository: { owner: { login: "fork-owner" } },
    }),
  });

  assert.deepEqual(headLookups, [{ owner: "fork-owner", branch: "feature" }]);
  assert.equal(item(checkUpdates, 0).id, 99);
  assert.equal(item(checkUpdates, 0).body.conclusion, "success");
});

test("fork head fallback ignores a PR that has advanced to another commit", async () => {
  let checkRunReads = 0;
  const client = requiredMethods({
    listOpenPullsByHead: async () => [{ number: 12 }],
    getPull: async () => ({ number: 12, state: "open", head: { sha: "new-head" }, labels: [] }),
    listCheckRuns: async () => {
      checkRunReads += 1;
      return [];
    },
  });

  await runCiDiagnostics({
    client,
    event: eventFor({ pull_requests: [], head_repository: { owner: { login: "fork-owner" } } }),
  });

  assert.equal(checkRunReads, 0);
});

test("failed PR workflow updates the existing gate and creates one diagnostics comment", async () => {
  const checkUpdates: { id: number; body: CheckRunUpdate }[] = [];
  const comments: { number: number; body: string }[] = [];
  const labels = labelState({ 12: ["Rust", "CI: Running"] });
  let checkListCalls = 0;
  const client = requiredMethods({
    getPull: async () => ({ number: 12, state: "open", head: { sha: "abc123" }, labels: [{ name: "Rust" }, { name: "CI: Running" }] }),
    listPullFiles: async () => [{ filename: "src/lib.rs" }],
    listCheckRuns: async () => {
      checkListCalls += 1;
      if (checkListCalls === 1) {
        return [{
          id: 10,
          name: "Rust CI",
          details_url: "https://github.com/AsterCommunity/AsterDrive/actions/runs/100/job/1",
          check_suite: { app: { slug: "github-actions" } },
        }];
      }
      return [{ id: 99, name: "PR Gate", status: "in_progress", conclusion: null }];
    },
    getWorkflowRun: async () => ({
      id: 100,
      name: "Rust CI",
      head_sha: "abc123",
      status: "completed",
      conclusion: "failure",
      run_started_at: "2026-08-12T00:00:00Z",
      html_url: "https://example.test/runs/100",
    }),
    listWorkflowRunJobs: async () => [{
      name: "Tests and coverage",
      status: "completed",
      conclusion: "failure",
      html_url: "https://example.test/jobs/1",
      steps: [{ name: "Run tests with coverage", conclusion: "failure" }],
    }],
    updateCheckRun: async (id, body) => checkUpdates.push({ id, body }),
    ...labels,
    createCheckRun: async () => assert.fail("existing gate should be updated"),
    listIssueComments: async () => [],
    createIssueComment: async (number, body) => comments.push({ number, body }),
    updateIssueComment: async () => assert.fail("no diagnostics comment exists yet"),
  });

  await runCiDiagnostics({ client, event: eventFor() });
  assert.equal(item(checkUpdates, 0).id, 99);
  assert.equal(item(checkUpdates, 0).body.conclusion, "failure");
  assert.deepEqual(new Set(labels.final(12)), new Set(["Rust"]));
  assert.equal(comments.length, 1);
  assert.match(item(comments, 0).body, /Tests and coverage/);
});

test("completed gate is superseded instead of reopened when rerun conclusion changes", async () => {
  const created: CheckRunRequest[] = [];
  const comments: { number: number; body: string }[] = [];
  const labels = labelState({ 12: ["Dependencies", "CI: Running"] });
  let checkListCalls = 0;
  const client = requiredMethods({
    getPull: async () => ({ number: 12, state: "open", head: { sha: "abc123" }, labels: [{ name: "Dependencies" }, { name: "CI: Running" }] }),
    listPullFiles: async () => [{ filename: ".cargo/audit.toml" }],
    listCheckRuns: async () => {
      checkListCalls += 1;
      if (checkListCalls === 1) {
        return [{
          id: 10,
          name: "Security Audit",
          details_url: "https://github.com/AsterCommunity/AsterDrive/actions/runs/100/job/1",
          check_suite: { app: { slug: "github-actions" } },
        }];
      }
      return [{ id: 99, name: "PR Gate", status: "completed", conclusion: "failure" }];
    },
    getWorkflowRun: async () => ({
      id: 100,
      name: "Security Audit",
      head_sha: "abc123",
      status: "completed",
      conclusion: "success",
      run_started_at: "2026-08-12T00:00:00Z",
      html_url: "https://example.test/runs/100",
    }),
    listWorkflowRunJobs: async () => [
      { name: "Tests", status: "completed", conclusion: "success", steps: [] },
      { name: "PR Gate", status: "in_progress", conclusion: null, steps: [] },
    ],
    createCheckRun: async (body) => created.push(body),
    ...labels,
    updateCheckRun: async () => assert.fail("completed gate should not be reopened"),
    createIssueComment: async (number, body) => comments.push({ number, body }),
  });
  await runCiDiagnostics({ client, event: eventFor({ name: "Security Audit", conclusion: "success" }) });
  assert.equal(created.length, 1);
  assert.equal(item(created, 0).conclusion, "success");
  assert.deepEqual(new Set(labels.final(12)), new Set(["Dependencies", "CI: Passed"]));
  assert.equal(comments.length, 1);
  assert.match(item(comments, 0).body, /CI diagnostics resolved/);
  assert.match(item(comments, 0).body, /Security Audit \| PASS/);
});

test("foreign pending gate is superseded when the current App cannot update it", async () => {
  const created: CheckRunRequest[] = [];
  let checkListCalls = 0;
  const client = requiredMethods({
    getPull: async () => ({ number: 12, state: "open", head: { sha: "abc123" }, labels: [{ name: "CI: Running" }] }),
    listPullFiles: async () => [{ filename: ".cargo/audit.toml" }],
    listCheckRuns: async () => {
      checkListCalls += 1;
      if (checkListCalls === 1) {
        return [{
          id: 10,
          name: "Security Audit",
          details_url: "https://github.com/AsterCommunity/AsterDrive/actions/runs/100/job/1",
        }];
      }
      return [{ id: 99, name: "PR Gate", status: "in_progress", conclusion: null }];
    },
    getWorkflowRun: async () => ({
      id: 100,
      name: "Security Audit",
      head_sha: "abc123",
      status: "completed",
      conclusion: "success",
      run_started_at: "2026-08-12T00:00:00Z",
      html_url: "https://example.test/runs/100",
    }),
    listWorkflowRunJobs: async () => [{ name: "Tests", status: "completed", conclusion: "success", steps: [] }],
    updateCheckRun: async () => {
      throw new Error("PATCH /check-runs/99 failed (403): Resource not accessible by integration");
    },
    createCheckRun: async (body) => created.push(body),
  });
  await runCiDiagnostics({ client, event: eventFor({ name: "Security Audit", conclusion: "success" }) });
  assert.equal(created.length, 1);
  assert.equal(item(created, 0).name, "PR Gate");
  assert.equal(item(created, 0).head_sha, "abc123");
  assert.equal(item(created, 0).conclusion, "success");
});

test("CI-running label remains while another required workflow is pending", async () => {
  const labels = labelState({ 12: ["Rust", "CI: Running"] });
  let checkListCalls = 0;
  const client = requiredMethods({
    getPull: async () => ({ number: 12, state: "open", head: { sha: "abc123" }, labels: [{ name: "Rust" }, { name: "CI: Running" }] }),
    listPullFiles: async () => [{ filename: "Cargo.toml" }],
    listCheckRuns: async () => {
      checkListCalls += 1;
      if (checkListCalls === 1) {
        return [{
          id: 10,
          name: "Rust CI",
          details_url: "https://github.com/AsterCommunity/AsterDrive/actions/runs/100/job/1",
          check_suite: { app: { slug: "github-actions" } },
        }];
      }
      return [{ id: 99, name: "PR Gate", status: "in_progress", conclusion: null }];
    },
    getWorkflowRun: async () => ({
      id: 100,
      name: "Rust CI",
      head_sha: "abc123",
      status: "completed",
      conclusion: "success",
      run_started_at: "2026-08-12T00:00:00Z",
      html_url: "https://example.test/runs/100",
    }),
    listWorkflowRunJobs: async () => [{ name: "Tests", status: "completed", conclusion: "success", steps: [] }],
    updateCheckRun: async () => {},
    ...labels,
    listIssueComments: async () => [],
  });
  await runCiDiagnostics({ client, event: eventFor({ conclusion: "success" }) });
  assert.deepEqual(new Set(labels.final(12)), new Set(["Rust", "CI: Running"]));
});

test("manual dispatch reconciles a historical workflow run", async () => {
  const checkUpdates: { id: number; body: CheckRunUpdate }[] = [];
  const labels = labelState({ 12: ["Rust", "CI: Running"] });
  let checkListCalls = 0;
  const sourceRun = eventFor({ name: "Security Audit", conclusion: "success" }).workflow_run;
  const client = requiredMethods({
    getWorkflowRun: async (runId) => {
      assert.equal(runId, 100);
      if (checkListCalls === 0) return sourceRun;
      return {
        ...sourceRun,
        status: "completed",
        conclusion: "success",
        run_started_at: "2026-08-12T00:00:00Z",
      };
    },
    getPull: async () => ({ number: 12, state: "open", head: { sha: "abc123" }, labels: [{ name: "Rust" }, { name: "CI: Running" }] }),
    listPullFiles: async () => [{ filename: ".cargo/audit.toml" }],
    listCheckRuns: async () => {
      checkListCalls += 1;
      if (checkListCalls === 1) {
        return [{
          id: 10,
          name: "Tests",
          details_url: "https://github.com/AsterCommunity/AsterDrive/actions/runs/100/job/1",
          check_suite: { app: { slug: "github-actions" } },
        }];
      }
      return [{ id: 99, name: "PR Gate", status: "in_progress", conclusion: null }];
    },
    listWorkflowRunJobs: async () => [{ name: "Tests", status: "completed", conclusion: "success", steps: [] }],
    updateCheckRun: async (id, body) => checkUpdates.push({ id, body }),
    ...labels,
    listIssueComments: async () => [],
  });
  await runCiDiagnostics({
    client,
    event: { repository: { default_branch: "master" }, inputs: { workflow_run_id: "100" } },
  });
  assert.equal(item(checkUpdates, 0).body.conclusion, "success");
  assert.deepEqual(new Set(labels.final(12)), new Set(["Rust", "CI: Passed"]));
});

test("manual dispatch rejects a malformed workflow run id", async () => {
  const client = requiredMethods({});
  await assert.rejects(
    runCiDiagnostics({ client, event: { repository: { default_branch: "master" }, inputs: { workflow_run_id: "nope" } } }),
    /positive workflow_run_id/,
  );
});

test("default branch failure creates one fingerprinted incident", async () => {
  const issues: IssueRequest[] = [];
  const issueQueries: { state: string | undefined; labels: string[] | undefined }[] = [];
  const client = requiredMethods({
    listWorkflowRunJobs: async () => [{
      name: "Tests",
      status: "completed",
      conclusion: "failure",
      html_url: "https://example.test/job",
      steps: [{ name: "Run tests", conclusion: "failure" }],
    }],
    listIssues: async (state, labels) => {
      issueQueries.push({ state, labels });
      return [];
    },
    createIssue: async (body) => issues.push(body),
    updateIssue: async () => assert.fail("no incident exists yet"),
  });
  await runCiDiagnostics({
    client,
    event: eventFor({ event: "push", head_branch: "master", pull_requests: [] }),
  });
  assert.equal(issues.length, 1);
  assert.deepEqual(issueQueries, [{ state: "all", labels: ["CI: Failure"] }]);
  assert.deepEqual(item(issues, 0).labels, ["CI: Failure"]);
  assert.match(defined(item(issues, 0).body), /asterdrive-ci-incident:/);
});

test("workflow-level failure without failed jobs still creates an incident", async () => {
  const issues: IssueRequest[] = [];
  const client = requiredMethods({
    listWorkflowRunJobs: async () => [],
    listIssues: async () => [],
    createIssue: async (body) => issues.push(body),
  });
  await runCiDiagnostics({
    client,
    event: eventFor({ event: "push", head_branch: "master", conclusion: "action_required", pull_requests: [] }),
  });
  assert.equal(issues.length, 1);
  assert.match(defined(item(issues, 0).body), /Workflow-level failure/);
});

test("recurring incident reopens the latest closed issue and accumulates occurrences", async () => {
  const fingerprint = incidentFingerprint({
    workflowName: "Rust CI",
    branch: "master",
    failedJobs: [{ name: "Tests" }],
  });
  const closedIssue = {
    number: 77,
    state: "closed",
    updated_at: "2026-08-12T00:00:00Z",
    body: renderIncidentBody({
      fingerprint,
      workflowName: "Rust CI",
      branch: "master",
      runUrl: "https://example.test/runs/old",
      sha: "old",
      failedJobs: [{ name: "Tests", steps: [] }],
      occurrences: 2,
    }),
  };
  const updates: { number: number; body: IssueRequest }[] = [];
  const client = requiredMethods({
    listWorkflowRunJobs: async () => [{
      name: "Tests",
      status: "completed",
      conclusion: "failure",
      html_url: "https://example.test/jobs/100",
      steps: [{ name: "Run tests", conclusion: "failure" }],
    }],
    listIssues: async () => [closedIssue],
    createIssue: async () => assert.fail("a closed incident should be reused"),
    updateIssue: async (number, body) => updates.push({ number, body }),
  });

  await runCiDiagnostics({
    client,
    event: eventFor({ event: "push", head_branch: "master", pull_requests: [] }),
  });

  assert.equal(updates.length, 1);
  assert.equal(item(updates, 0).number, 77);
  assert.equal(item(updates, 0).body.state, "open");
  assert.equal(item(updates, 0).body.state_reason, "reopened");
  assert.match(defined(item(updates, 0).body.body), /Occurrences \| 3/);
  assert.match(defined(item(updates, 0).body.body), /Commit \| `abc123`/);
});

test("recurring incident prefers an open issue over a newer closed duplicate", async () => {
  const fingerprint = incidentFingerprint({
    workflowName: "Rust CI",
    branch: "master",
    failedJobs: [{ name: "Tests" }],
  });
  const incident = (number: number, state: string, updatedAt: string, occurrences: number) => ({
    number,
    state,
    updated_at: updatedAt,
    body: renderIncidentBody({
      fingerprint,
      workflowName: "Rust CI",
      branch: "master",
      runUrl: `https://example.test/runs/${number}`,
      sha: `old-${number}`,
      failedJobs: [{ name: "Tests", steps: [] }],
      occurrences,
    }),
  });
  const updates: { number: number; body: IssueRequest }[] = [];
  const client = requiredMethods({
    listWorkflowRunJobs: async () => [{ name: "Tests", conclusion: "failure", steps: [] }],
    listIssues: async () => [
      incident(77, "open", "2026-08-12T00:00:00Z", 4),
      incident(88, "closed", "2026-08-13T00:00:00Z", 1),
    ],
    updateIssue: async (number, body) => updates.push({ number, body }),
  });

  await runCiDiagnostics({
    client,
    event: eventFor({ event: "push", head_branch: "master", pull_requests: [] }),
  });

  assert.equal(item(updates, -1).number, 77);
  assert.match(defined(item(updates, -1).body.body), /Occurrences \| 5/);
  assert.equal(item(updates, -1).body.state, undefined);
});

test("redelivered failure run does not increment the incident twice", async () => {
  const fingerprint = incidentFingerprint({
    workflowName: "Rust CI",
    branch: "master",
    failedJobs: [{ name: "Tests" }],
  });
  const client = requiredMethods({
    listWorkflowRunJobs: async () => [{ name: "Tests", conclusion: "failure", steps: [] }],
    listIssues: async () => [{
      number: 77,
      state: "open",
      body: renderIncidentBody({
        fingerprint,
        workflowName: "Rust CI",
        branch: "master",
        runUrl: "https://example.test/runs/100",
        sha: "abc123",
        failedJobs: [{ name: "Tests", steps: [] }],
        occurrences: 3,
      }),
    }],
    createIssue: async () => assert.fail("a redelivery must not create an issue"),
    updateIssue: async () => assert.fail("a redelivery must not mutate the issue"),
  });

  await runCiDiagnostics({
    client,
    event: eventFor({ event: "push", head_branch: "master", pull_requests: [] }),
  });
});

test("incident closes only after two consecutive successes", async () => {
  const fingerprint = incidentFingerprint({
    workflowName: "Rust CI",
    branch: "master",
    failedJobs: [{ name: "Tests" }],
  });
  let issue = {
    number: 77,
    body: renderIncidentBody({
      fingerprint,
      workflowName: "Rust CI",
      branch: "master",
      runUrl: "https://example.test/failure",
      sha: "failed",
      failedJobs: [{ name: "Tests", steps: [] }],
      occurrences: 1,
      recoveryStreak: 0,
    }),
  };
  const updates: IssueRequest[] = [];
  const client = requiredMethods({
    listWorkflowRunJobs: async () => [],
    listOpenIssues: async () => [issue],
    updateIssue: async (_number, body) => {
      updates.push(body);
      issue = { ...issue, ...body };
    },
  });
  const success = (id: number) => eventFor({ id, event: "push", head_branch: "master", conclusion: "success", pull_requests: [] });
  await runCiDiagnostics({ client, event: success(101) });
  assert.match(issue.body, /Recovery streak \| 1 \/ 2/);
  assert.match(issue.body, /aster-automation-ledger: -1 \| s:101\.1@0 -->/);
  assert.equal(item(updates, -1).state, "open");
  // A redelivery of the same success does not count again.
  await runCiDiagnostics({ client, event: success(101) });
  assert.match(issue.body, /Recovery streak \| 1 \/ 2/);
  assert.equal(updates.length, 1);
  await runCiDiagnostics({ client, event: success(102) });
  assert.equal(item(updates, -1).state, "closed");
  assert.equal(item(updates, -1).state_reason, "completed");
});

test("a success older than the failing run does not count toward recovery", async () => {
  const fingerprint = incidentFingerprint({ workflowName: "Rust CI", branch: "master", failedJobs: [{ name: "Tests" }] });
  const issue = {
    number: 78,
    body: renderIncidentBody({
      fingerprint,
      workflowName: "Rust CI",
      branch: "master",
      runUrl: "https://example.test/actions/runs/500",
      sha: "failed",
      failedJobs: [{ name: "Tests", steps: [] }],
    }),
  };
  const client = requiredMethods({
    listWorkflowRunJobs: async () => [],
    listOpenIssues: async () => [issue],
    updateIssue: async () => assert.fail("a success that ran before the failure must not count"),
  });
  await runCiDiagnostics({ client, event: eventFor({ id: 450, event: "push", head_branch: "master", conclusion: "success", pull_requests: [] }) });
});

test("a dropped default-branch event is recovered by the next event for the same commit", async () => {
  const created: IssueRequest[] = [];
  const sibling = {
    id: 90,
    name: "Rust CI",
    event: "push",
    status: "completed",
    conclusion: "failure",
    head_branch: "master",
    head_sha: "abc123",
    html_url: "https://example.test/actions/runs/90",
  };
  const client = requiredMethods({
    listWorkflowRunsForSha: async (sha) => {
      assert.equal(sha, "abc123");
      return [
        sibling,
        { ...sibling, id: 91, status: "in_progress", conclusion: null },
        { ...sibling, id: 92, event: "pull_request" },
        { ...sibling, id: 93, name: "Not Configured" },
        { ...sibling, id: 94, head_branch: "feature" },
      ];
    },
    listWorkflowRunJobs: async () => [{ name: "Tests", status: "completed", conclusion: "failure", html_url: "https://example.test/job", steps: [] }],
    listIssues: async () => [],
    listOpenIssues: async () => [],
    createIssue: async (body) => created.push(body),
    updateIssue: async () => {},
  });
  // The source event is a success of another workflow; the failure whose own
  // diagnostics event was displaced still produces its incident.
  const result = await runCiDiagnostics({
    client,
    event: eventFor({ id: 95, name: "Rust CI", event: "push", head_branch: "master", conclusion: "success", pull_requests: [] }),
  });
  assert.deepEqual("sweptRuns" in result ? result.sweptRuns : undefined, ["90.1", "95.1"]);
  assert.equal(created.length, 1);
  assert.match(defined(item(created, 0).body), /actions\/runs\/90/);
});

function failingRun(id: number, attempt = 1, completed = `2026-11-30T00:${String(id % 60).padStart(2, "0")}:00Z`) {
  return {
    id,
    run_attempt: attempt,
    updated_at: completed,
    name: "Rust CI",
    event: "push",
    status: "completed",
    conclusion: "failure",
    head_branch: "master",
    head_sha: "abc123",
    html_url: `https://example.test/actions/runs/${id}`,
  };
}

// An incident issue as the in-memory tracker stores it.
interface TrackedIssue {
  number: number;
  state: string;
  body: string;
  labels: string[];
  title?: string;
  state_reason?: string | undefined;
}

// An in-memory incident tracker shared by repeated diagnostics events. The
// returned client is mutable so a test can replace single operations.
function incidentTracker(siblings: () => WorkflowRun[]) {
  const issues: TrackedIssue[] = [];
  const fake = requiredMethods({
    listWorkflowRunsForSha: async () => siblings(),
    listWorkflowRunJobs: async () => [{ name: "Tests", status: "completed", conclusion: "failure", html_url: "https://example.test/job", steps: [] }],
    listIssues: async () => issues.map((issue) => ({ ...issue })),
    listOpenIssues: async () => issues.filter((issue) => issue.state === "open").map((issue) => ({ ...issue })),
    // Incidents are always created with a body and labels; the defaults only
    // give the stored record its full type.
    createIssue: async (body) => issues.push({ number: issues.length + 1, state: "open", body: "", labels: [], ...body }),
    updateIssue: async (number, patch) => Object.assign(defined(issues.find((issue) => issue.number === number)), patch),
  });
  const client: CiClient = fake;
  return { client, issues };
}

test("repeated sweeps count each failure once, including an older run that completes late", async () => {
  let siblings = [failingRun(100), failingRun(110)];
  const { client, issues } = incidentTracker(() => siblings);
  const event = (id: number) => eventFor({ ...failingRun(id), pull_requests: [] });
  await runCiDiagnostics({ client, event: event(110) });
  await runCiDiagnostics({ client, event: event(110) });
  await runCiDiagnostics({ client, event: event(100) });
  assert.equal(issues.length, 1);
  assert.match(item(issues, 0).body, /\| Occurrences \| 2 \|/);
  assert.ok(!item(issues, 0).labels.includes("CI: Flaky"));
  // Run 90 started earlier but completes after 100 and 110 were counted.
  siblings = [failingRun(90), ...siblings];
  await runCiDiagnostics({ client, event: event(90) });
  assert.match(item(issues, 0).body, /\| Occurrences \| 3 \|/);
});

test("a successful rerun of the failing run counts toward recovery", async () => {
  const { client, issues } = incidentTracker(() => []);
  await runCiDiagnostics({ client, event: eventFor({ ...failingRun(500), pull_requests: [] }) });
  const success = (id: number, attempt: number) => eventFor({ ...failingRun(id, attempt), conclusion: "success", pull_requests: [] });
  await runCiDiagnostics({ client, event: success(500, 2) });
  assert.match(item(issues, 0).body, /Recovery streak \| 1 \/ 2/);
  await runCiDiagnostics({ client, event: success(500, 2) });
  assert.match(item(issues, 0).body, /Recovery streak \| 1 \/ 2/);
  await runCiDiagnostics({ client, event: success(501, 1) });
  assert.equal(item(issues, 0).state, "closed");
});

test("a rerun attempt that fails after later runs succeeded is ordered by completion time", async () => {
  const succeeded = (id: number, at: string) => ({ ...failingRun(id, 1, at), conclusion: "success" });
  const lateFailure = failingRun(500, 2, "2026-11-30T03:00:00Z");
  const { client, issues } = incidentTracker(() => [
    succeeded(600, "2026-11-30T01:00:00Z"),
    succeeded(700, "2026-11-30T02:00:00Z"),
    lateFailure,
  ]);
  await runCiDiagnostics({ client, event: eventFor({ ...lateFailure, pull_requests: [] }) });
  assert.equal(issues.length, 1);
  assert.equal(item(issues, 0).state, "open", "successes that finished before the failure must not recover it");
  assert.match(item(issues, 0).body, /Recovery streak \| 0 \/ 2/);
});

test("an event for an earlier attempt does not hide the listed newer attempt", async () => {
  const failed = failingRun(500, 1, "2026-11-30T01:00:00Z");
  const rerun = { ...failingRun(500, 2, "2026-11-30T02:00:00Z"), conclusion: "success" };
  const { client, issues } = incidentTracker(() => [rerun]);
  const result = await runCiDiagnostics({ client, event: eventFor({ ...failed, pull_requests: [] }) });
  assert.deepEqual("sweptRuns" in result ? result.sweptRuns : undefined, ["500.1", "500.2"]);
  assert.match(item(issues, 0).body, /Recovery streak \| 1 \/ 2/);
});

test("evicted ledger entries are not counted again", async () => {
  const at = (minute: number) => `2026-11-30T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00Z`;
  const failures = Array.from({ length: 205 }, (_, index) => failingRun(1000 + index, 1, at(index)));
  const { client, issues } = incidentTracker(() => failures);
  const event = eventFor({ ...failures.at(-1), pull_requests: [] });
  await runCiDiagnostics({ client, event });
  assert.match(item(issues, 0).body, /\| Occurrences \| 205 \|/);
  await runCiDiagnostics({ client, event });
  assert.match(item(issues, 0).body, /\| Occurrences \| 205 \|/, "a second sweep must not recount evicted runs");
  assert.ok(item(issues, 0).body.length < 65536, "the ledger stays within the issue body limit");
});

test("a legacy incident keeps its latest failure counted after the first ledger write", async () => {
  const fingerprint = incidentFingerprint({ workflowName: "Rust CI", branch: "master", failedJobs: [{ name: "Tests" }] });
  const { client, issues } = incidentTracker(() => [failingRun(500, 1, "2026-11-30T01:00:00Z")]);
  issues.push({
    number: 1,
    state: "open",
    labels: ["CI: Failure"],
    body: renderIncidentBody({
      fingerprint,
      workflowName: "Rust CI",
      branch: "master",
      runUrl: "https://example.test/actions/runs/500",
      sha: "abc123",
      failedJobs: [{ name: "Tests", steps: [] }],
      occurrences: 1,
    }),
  });
  // A success writes the first ledger entry, then a sweep revisits failure 500.
  await runCiDiagnostics({
    client,
    event: eventFor({ ...failingRun(501, 1, "2026-11-30T02:00:00Z"), conclusion: "success", pull_requests: [] }),
  });
  await runCiDiagnostics({ client, event: eventFor({ ...failingRun(500, 1, "2026-11-30T01:00:00Z"), pull_requests: [] }) });
  assert.match(item(issues, 0).body, /\| Occurrences \| 1 \|/);
  assert.match(item(issues, 0).body, /Recovery streak \| 1 \/ 2/);
});

function legacyIncident(fingerprintRunId: number): TrackedIssue {
  const fingerprint = incidentFingerprint({ workflowName: "Rust CI", branch: "master", failedJobs: [{ name: "Tests" }] });
  return {
    number: 1,
    state: "open",
    labels: ["CI: Failure"],
    body: renderIncidentBody({
      fingerprint,
      workflowName: "Rust CI",
      branch: "master",
      runUrl: `https://example.test/actions/runs/${fingerprintRunId}`,
      sha: "abc123",
      failedJobs: [{ name: "Tests", steps: [] }],
      occurrences: 1,
    }),
  };
}

test("a legacy failure is ordered by its real completion time", async () => {
  const succeeded = (id: number, at: string) => ({ ...failingRun(id, 1, at), conclusion: "success" });
  const { client, issues } = incidentTracker(() => [succeeded(501, "2026-11-30T01:00:00Z"), succeeded(502, "2026-11-30T02:00:00Z")]);
  client.getWorkflowRun = async (id) => failingRun(id, 1, "2026-11-30T03:00:00Z");
  issues.push(legacyIncident(500));
  await runCiDiagnostics({ client, event: eventFor({ ...succeeded(502, "2026-11-30T02:00:00Z"), pull_requests: [] }) });
  assert.equal(item(issues, 0).state, "open", "successes before the legacy failure must not recover it");
  assert.match(item(issues, 0).body, /Recovery streak \| 0 \/ 2/);
});

test("a legacy failure whose run is gone is ordered by run id, not as the earliest", async () => {
  const succeeded = (id: number) => ({ ...failingRun(id, 1, "2026-11-30T01:00:00Z"), conclusion: "success" });
  const { client, issues } = incidentTracker(() => [succeeded(499), succeeded(501)]);
  issues.push(legacyIncident(500));
  await runCiDiagnostics({ client, event: eventFor({ ...succeeded(501), pull_requests: [] }) });
  assert.match(item(issues, 0).body, /Recovery streak \| 1 \/ 2/, "only the run after the failure counts");
  assert.match(item(issues, 0).body, /f:500\.0@\?/);
});

test("failed jobs are read from the processed attempt, keeping the fingerprint", async () => {
  const requested: string[] = [];
  const failed = failingRun(500, 1, "2026-11-30T01:00:00Z");
  const rerun = { ...failingRun(500, 2, "2026-11-30T02:00:00Z"), conclusion: "success" };
  const { client, issues } = incidentTracker(() => [rerun]);
  client.listWorkflowRunAttemptJobs = async (id, attempt) => {
    requested.push(`${id}.${attempt}`);
    return attempt === 1
      ? [{ name: "Tests", status: "completed", conclusion: "failure", html_url: "https://example.test/job", steps: [] }]
      : [{ name: "Tests", status: "completed", conclusion: "success", html_url: "https://example.test/job", steps: [] }];
  };
  await runCiDiagnostics({ client, event: eventFor({ ...failed, pull_requests: [] }) });
  await runCiDiagnostics({ client, event: eventFor({ ...failed, pull_requests: [] }) });
  assert.deepEqual([...new Set(requested)], ["500.1"]);
  assert.equal(issues.length, 1, "a redelivered earlier attempt must not open a second incident");
  assert.match(item(issues, 0).body, /\| Tests \|/);
});

test("a failure that completed before counted runs only adds an occurrence", async () => {
  const succeeded = (id: number, at: string) => ({ ...failingRun(id, 1, at), conclusion: "success" });
  let siblings = [
    failingRun(100, 1, "2026-11-30T01:00:00Z"),
    succeeded(101, "2026-11-30T02:00:00Z"),
    succeeded(102, "2026-11-30T03:00:00Z"),
  ];
  const { client, issues } = incidentTracker(() => siblings);
  await runCiDiagnostics({ client, event: eventFor({ ...succeeded(102, "2026-11-30T03:00:00Z"), pull_requests: [] }) });
  assert.equal(item(issues, 0).state, "closed");
  // Run 90 failed at 00:30 but its result arrives only now.
  siblings = [failingRun(90, 1, "2026-11-30T00:30:00Z"), ...siblings];
  await runCiDiagnostics({ client, event: eventFor({ ...failingRun(90, 1, "2026-11-30T00:30:00Z"), pull_requests: [] }) });
  assert.equal(item(issues, 0).state, "closed", "a late older failure must not reopen a recovered incident");
  assert.match(item(issues, 0).body, /\| Occurrences \| 2 \|/);
  assert.match(item(issues, 0).body, /Recovery streak \| 2 \/ 2/);
  assert.match(item(issues, 0).body, /actions\/runs\/100\)/, "the latest run stays the newest failure");
});

test("a legacy failure counts once whichever attempt actually failed", async () => {
  const { client, issues } = incidentTracker(() => [failingRun(500, 2, "2026-11-30T01:00:00Z")]);
  issues.push(legacyIncident(500));
  await runCiDiagnostics({ client, event: eventFor({ ...failingRun(500, 2, "2026-11-30T01:00:00Z"), pull_requests: [] }) });
  assert.match(item(issues, 0).body, /\| Occurrences \| 1 \|/);
  // A successful rerun of the same run still counts toward recovery.
  await runCiDiagnostics({
    client,
    event: eventFor({ ...failingRun(500, 3, "2026-11-30T02:00:00Z"), conclusion: "success", pull_requests: [] }),
  });
  assert.match(item(issues, 0).body, /Recovery streak \| 1 \/ 2/);
});

test("a legacy failure takes the completion time of its failed attempt, not a later rerun", async () => {
  const succeeded = (id: number, at: string) => ({ ...failingRun(id, 1, at), conclusion: "success" });
  const { client, issues } = incidentTracker(() => [succeeded(501, "2026-11-30T02:00:00Z")]);
  client.getWorkflowRun = async () => ({ ...failingRun(500, 2, "2026-11-30T03:00:00Z"), conclusion: "success" });
  client.getWorkflowRunAttempt = async (id, attempt) => {
    assert.equal(attempt, 1);
    return failingRun(id, 1, "2026-11-30T01:00:00Z");
  };
  issues.push(legacyIncident(500));
  await runCiDiagnostics({ client, event: eventFor({ ...succeeded(501, "2026-11-30T02:00:00Z"), pull_requests: [] }) });
  assert.match(item(issues, 0).body, /Recovery streak \| 1 \/ 2/, "the success after the original failure counts");
});

test("a transient error resolving a legacy failure is retried, not recorded as unknown", async () => {
  const { client, issues } = incidentTracker(() => []);
  client.getWorkflowRun = async () => {
    throw new Error("GET /actions/runs/500 failed (502): Bad Gateway");
  };
  issues.push(legacyIncident(500));
  const body = item(issues, 0).body;
  await assert.rejects(
    runCiDiagnostics({ client, event: eventFor({ ...failingRun(501, 1), conclusion: "success", pull_requests: [] }) }),
    /\(502\)/,
  );
  assert.equal(item(issues, 0).body, body);
});

test("a late failure with another fingerprint does not reset a related incident's recovery", async () => {
  const succeeded = (id: number, at: string) => ({ ...failingRun(id, 1, at), conclusion: "success" });
  let jobsFor = () => [{ name: "Tests", status: "completed", conclusion: "failure", html_url: "https://example.test/job", steps: [] }];
  let siblings = [failingRun(100, 1, "2026-11-30T01:00:00Z"), succeeded(101, "2026-11-30T03:00:00Z")];
  const { client, issues } = incidentTracker(() => siblings);
  client.listWorkflowRunAttemptJobs = async () => jobsFor();
  await runCiDiagnostics({ client, event: eventFor({ ...succeeded(101, "2026-11-30T03:00:00Z"), pull_requests: [] }) });
  assert.match(item(issues, 0).body, /Recovery streak \| 1 \/ 2/);
  // A different job failed at 02:00, but its result arrives only now.
  jobsFor = () => [{ name: "Lint", status: "completed", conclusion: "failure", html_url: "https://example.test/job", steps: [] }];
  siblings = [failingRun(90, 1, "2026-11-30T02:00:00Z")];
  await runCiDiagnostics({ client, event: eventFor({ ...failingRun(90, 1, "2026-11-30T02:00:00Z"), pull_requests: [] }) });
  assert.equal(issues.length, 2);
  assert.match(item(issues, 0).body, /Recovery streak \| 1 \/ 2/, "the related incident keeps its recovery");
});

test("the flaky label is added before the late failure is recorded", async () => {
  const calls: string[] = [];
  const succeeded = (id: number, at: string) => ({ ...failingRun(id, 1, at), conclusion: "success" });
  let siblings = [failingRun(100, 1, "2026-11-30T03:00:00Z"), failingRun(110, 1, "2026-11-30T04:00:00Z"), succeeded(111, "2026-11-30T05:00:00Z")];
  const { client, issues } = incidentTracker(() => siblings);
  await runCiDiagnostics({ client, event: eventFor({ ...succeeded(111, "2026-11-30T05:00:00Z"), pull_requests: [] }) });
  const update = client.updateIssue;
  client.updateIssue = async (...args) => {
    calls.push("body");
    return update(...args);
  };
  client.addIssueLabels = async (_number, names) => {
    calls.push(`label:${names.join(",")}`);
    item(issues, 0).labels = [...item(issues, 0).labels, ...names];
  };
  siblings = [failingRun(90, 1, "2026-11-30T01:00:00Z")];
  await runCiDiagnostics({ client, event: eventFor({ ...failingRun(90, 1, "2026-11-30T01:00:00Z"), pull_requests: [] }) });
  assert.deepEqual(calls, ["label:CI: Flaky", "body"]);
});

test("a failed job without a log link points at the run instead of printing null", async () => {
  const comments: { number: number; body: string }[] = [];
  let checkListCalls = 0;
  const client = requiredMethods({
    getPull: async () => ({ number: 12, state: "open", head: { sha: "abc123" }, labels: [] }),
    listPullFiles: async () => [{ filename: "src/lib.rs" }],
    listCheckRuns: async () => {
      checkListCalls += 1;
      if (checkListCalls === 1) return [{ id: 10, name: "Rust CI", details_url: "https://github.com/AsterCommunity/AsterDrive/actions/runs/100/job/1" }];
      return [{ id: 99, name: "PR Gate", status: "in_progress", conclusion: null }];
    },
    getWorkflowRun: async () => ({ id: 100, name: "Rust CI", head_sha: "abc123", status: "completed", conclusion: "failure", html_url: "https://example.test/runs/100" }),
    listWorkflowRunJobs: async () => [{ name: "Tests", status: "completed", conclusion: "failure", html_url: null, steps: [] }],
    updateCheckRun: async () => {},
    createIssueComment: async (number, body) => comments.push({ number, body }),
  });
  await runCiDiagnostics({ client, event: eventFor() });
  assert.match(item(comments, 0).body, /\(https:\/\/example\.test\/runs\/100\)/);
  assert.doesNotMatch(item(comments, 0).body, /null/);
});

test("default-branch runs without a workflow name are never swept", async () => {
  const created: IssueRequest[] = [];
  const unnamed = { ...failingRun(90), name: null };
  const client = requiredMethods({
    listWorkflowRunsForSha: async () => [unnamed],
    listIssues: async () => [],
    listOpenIssues: async () => [],
    createIssue: async (body) => created.push(body),
  });
  const sibling = await runCiDiagnostics({ client, event: eventFor({ ...failingRun(95), conclusion: "success", pull_requests: [] }) });
  assert.deepEqual("sweptRuns" in sibling ? sibling.sweptRuns : undefined, ["95.1"]);
  const source = await runCiDiagnostics({ client, event: eventFor({ ...unnamed, pull_requests: [] }) });
  assert.deepEqual("sweptRuns" in source ? source.sweptRuns : undefined, []);
  assert.equal(created.length, 0);
});
