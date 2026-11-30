import assert from "node:assert/strict";
import test from "node:test";

import { incidentFingerprint } from "./test-core.ts";
import { runCiDiagnostics } from "./test-ci-diagnostics.ts";
import type { GitHubApi } from "../src/github-client.ts";
import type { WorkflowRun } from "../src/github-types.ts";
import type { CheckRunRequest, CheckRunUpdate, IssueRequest } from "../src/github-types.ts";
import { fakeClient } from "./fake-client.ts";
import { defined, item } from "./support.ts";
import { labelState } from "./label-state.ts";
import { earlierReleaseBody, failedTests, incidentStore } from "./incident-store.ts";
import type { EarlierReleaseIncident, StoredIssue } from "./incident-store.ts";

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

const FINGERPRINT = incidentFingerprint({ workflowName: "Rust CI", branch: "master", failedJobs: [{ name: "Tests" }] });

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

const succeeded = (id: number, at: string, attempt = 1) => ({ ...failingRun(id, attempt, at), conclusion: "success" });
const pushEvent = (run: Partial<WorkflowRun>) => eventFor({ ...run, pull_requests: [] });

// An incident an earlier release created, before or with the run ledger.
function earlierIncident(store: ReturnType<typeof incidentStore>, input: Omit<EarlierReleaseIncident, "fingerprint">, state = "open"): StoredIssue {
  const issue: StoredIssue = { number: store.issues.length + 1, state, labels: ["CI: Failure"], body: earlierReleaseBody({ fingerprint: FINGERPRINT, ...input }) };
  store.issues.push(issue);
  return issue;
}

test("default branch failure creates one fingerprinted incident with a state record", async () => {
  const store = incidentStore();
  const issueQueries: { labels: string[] | undefined }[] = [];
  const client = store.client();
  const listIssues = client.listIssues;
  client.listIssues = async (state, labels) => {
    issueQueries.push({ labels });
    assert.equal(state, "all");
    return listIssues(state, labels);
  };
  await runCiDiagnostics({ client, event: pushEvent({ head_branch: "master" }) });
  assert.equal(store.issues.length, 1);
  assert.deepEqual(issueQueries, [{ labels: ["CI: Failure"] }]);
  assert.deepEqual(item(store.issues, 0).labels, ["CI: Failure"]);
  assert.match(item(store.issues, 0).body, /asterdrive-ci-incident:/);
  assert.match(item(store.issues, 0).body, /aster-automation-incident-summary: v1/);
  assert.match(item(store.issues, 0).body, /\| Occurrences \| 1 \|/);
  assert.deepEqual(store.records(1).map((record) => record.kind), ["failure"]);
});

test("workflow-level failure without failed jobs still creates an incident", async () => {
  const store = incidentStore();
  const client = store.client();
  client.listWorkflowRunAttemptJobs = async () => [];
  await runCiDiagnostics({ client, event: pushEvent({ head_branch: "master", conclusion: "action_required" }) });
  assert.equal(store.issues.length, 1);
  assert.match(item(store.issues, 0).body, /Workflow-level failure/);
});

test("recurring incident reopens the latest closed issue and accumulates occurrences", async () => {
  const store = incidentStore();
  earlierIncident(store, { runUrl: "https://example.test/runs/old", sha: "old", occurrences: 2 }, "closed");
  const updates: IssueRequest[] = [];
  const client = store.client();
  const update = client.updateIssue;
  client.updateIssue = async (number, body) => {
    updates.push(body);
    return update(number, body);
  };
  await runCiDiagnostics({ client, event: pushEvent({ head_branch: "master" }) });
  assert.equal(store.issues.length, 1, "a closed incident is reused");
  assert.deepEqual(item(updates, 0), { state: "open", state_reason: "reopened" }, "the reopen is written before the record");
  assert.equal(item(store.issues, 0).state, "open");
  assert.equal(item(store.issues, 0).state_reason, "reopened");
  assert.match(item(store.issues, 0).body, /Occurrences \| 3/);
  assert.match(item(store.issues, 0).body, /Commit \| `abc123`/);
  assert.deepEqual(store.records(1).map((record) => record.kind), ["baseline", "failure"]);
});

test("recurring incident prefers an open issue over a newer closed duplicate", async () => {
  const store = incidentStore();
  const open = earlierIncident(store, { runUrl: "https://example.test/runs/77", occurrences: 4 });
  const closed = earlierIncident(store, { runUrl: "https://example.test/runs/88", occurrences: 1 }, "closed");
  Object.assign(open, { updated_at: "2026-08-12T00:00:00Z" });
  Object.assign(closed, { updated_at: "2026-08-13T00:00:00Z" });
  await runCiDiagnostics({ client: store.client(), event: pushEvent({ head_branch: "master" }) });
  assert.match(open.body, /Occurrences \| 5/);
  assert.equal(open.state_reason, undefined, "an open incident is not reopened");
  assert.equal(closed.state, "closed");
  assert.equal(store.records(closed.number).length, 0);
});

test("redelivered failure run does not increment the incident twice", async () => {
  const store = incidentStore();
  earlierIncident(store, { runUrl: "https://example.test/runs/100", occurrences: 3 });
  const client = store.client();
  await runCiDiagnostics({ client, event: pushEvent({ head_branch: "master" }) });
  assert.match(item(store.issues, 0).body, /Occurrences \| 3/);
  // The first touch migrated the incident; a further redelivery writes nothing.
  assert.deepEqual(store.records(1).map((record) => record.kind), ["baseline"]);
  client.createIssueComment = async () => assert.fail("a redelivery must not record anything");
  client.updateIssue = async () => assert.fail("a redelivery must not mutate the issue");
  await runCiDiagnostics({ client, event: pushEvent({ head_branch: "master" }) });
});

test("incident closes only after two consecutive successes", async () => {
  const store = incidentStore();
  earlierIncident(store, { runUrl: "https://example.test/failure" });
  const client = store.client();
  const success = (id: number) => pushEvent({ ...succeeded(id, "2026-11-30T01:00:00Z"), id });
  await runCiDiagnostics({ client, event: success(101) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/);
  assert.equal(item(store.issues, 0).state, "open");
  // A redelivery of the same success does not count again.
  const records = store.records(1).length;
  await runCiDiagnostics({ client, event: success(101) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/);
  assert.equal(store.records(1).length, records);
  await runCiDiagnostics({ client, event: success(102) });
  assert.equal(item(store.issues, 0).state, "closed");
  assert.equal(item(store.issues, 0).state_reason, "completed");
  assert.match(item(store.issues, 0).body, /Verification status \| recovered/);
});

test("a success older than the failing run does not count toward recovery", async () => {
  const store = incidentStore();
  earlierIncident(store, { runUrl: "https://example.test/actions/runs/500" });
  await runCiDiagnostics({ client: store.client(), event: pushEvent({ ...succeeded(450, "2026-11-30T01:00:00Z") }) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 0 \/ 2/);
  assert.ok(!store.records(1).some((record) => record.kind === "success"));
});

test("a dropped default-branch event is recovered by the next event for the same commit", async () => {
  const sibling = { ...failingRun(90), html_url: "https://example.test/actions/runs/90" };
  const store = incidentStore(() => [
    sibling,
    { ...sibling, id: 91, status: "in_progress", conclusion: null },
    { ...sibling, id: 92, event: "pull_request" },
    { ...sibling, id: 93, name: "Not Configured" },
    { ...sibling, id: 94, head_branch: "feature" },
  ]);
  // The source event is a success of another workflow; the failure whose own
  // diagnostics event was displaced still produces its incident.
  const result = await runCiDiagnostics({ client: store.client(), event: pushEvent({ ...succeeded(95, "2026-11-30T02:00:00Z") }) });
  assert.deepEqual("sweptRuns" in result ? result.sweptRuns : undefined, ["90.1", "95.1"]);
  assert.equal(store.issues.length, 1);
  assert.match(item(store.issues, 0).body, /actions\/runs\/90/);
});

test("repeated sweeps count each failure once, including an older run that completes late", async () => {
  let siblings = [failingRun(100), failingRun(110)];
  const store = incidentStore(() => siblings);
  const client = store.client();
  await runCiDiagnostics({ client, event: pushEvent(failingRun(110)) });
  await runCiDiagnostics({ client, event: pushEvent(failingRun(110)) });
  await runCiDiagnostics({ client, event: pushEvent(failingRun(100)) });
  assert.equal(store.issues.length, 1);
  assert.match(item(store.issues, 0).body, /\| Occurrences \| 2 \|/);
  assert.ok(!item(store.issues, 0).labels.includes("CI: Flaky"));
  // Run 90 started earlier but completes after 100 and 110 were counted.
  const late = failingRun(90, 1, "2026-11-30T01:00:00Z");
  siblings = [late, ...siblings];
  await runCiDiagnostics({ client, event: pushEvent(late) });
  assert.match(item(store.issues, 0).body, /\| Occurrences \| 3 \|/);
  assert.match(item(store.issues, 0).body, /\| Latest run \| \[open run\]\(https:\/\/example\.test\/actions\/runs\/90\) \|/);
});

test("a successful rerun of the failing run counts toward recovery", async () => {
  const store = incidentStore();
  const client = store.client();
  await runCiDiagnostics({ client, event: pushEvent(failingRun(500)) });
  const success = (id: number, attempt: number) => pushEvent({ ...failingRun(id, attempt), conclusion: "success" });
  await runCiDiagnostics({ client, event: success(500, 2) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/);
  await runCiDiagnostics({ client, event: success(500, 2) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/);
  await runCiDiagnostics({ client, event: success(501, 1) });
  assert.equal(item(store.issues, 0).state, "closed");
});

test("a rerun attempt that fails after later runs succeeded is ordered by completion time", async () => {
  const lateFailure = failingRun(500, 2, "2026-11-30T03:00:00Z");
  const store = incidentStore(() => [succeeded(600, "2026-11-30T01:00:00Z"), succeeded(700, "2026-11-30T02:00:00Z"), lateFailure]);
  await runCiDiagnostics({ client: store.client(), event: pushEvent(lateFailure) });
  assert.equal(store.issues.length, 1);
  assert.equal(item(store.issues, 0).state, "open", "successes that finished before the failure must not recover it");
  assert.match(item(store.issues, 0).body, /Recovery streak \| 0 \/ 2/);
});

test("an event for an earlier attempt does not hide the listed newer attempt", async () => {
  const failed = failingRun(500, 1, "2026-11-30T01:00:00Z");
  const store = incidentStore(() => [succeeded(500, "2026-11-30T02:00:00Z", 2)]);
  const result = await runCiDiagnostics({ client: store.client(), event: pushEvent(failed) });
  assert.deepEqual("sweptRuns" in result ? result.sweptRuns : undefined, ["500.1", "500.2"]);
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/);
});

test("evicted ledger entries are not counted again", async () => {
  const at = (minute: number) => `2026-11-30T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00Z`;
  const failures = Array.from({ length: 205 }, (_, index) => failingRun(1000 + index, 1, at(index)));
  const store = incidentStore(() => failures);
  const client = store.client();
  const event = pushEvent(defined(failures.at(-1)));
  await runCiDiagnostics({ client, event });
  assert.match(item(store.issues, 0).body, /\| Occurrences \| 205 \|/);
  await runCiDiagnostics({ client, event });
  assert.match(item(store.issues, 0).body, /\| Occurrences \| 205 \|/, "a second sweep must not recount evicted runs");
  assert.equal(store.records(1).length, 205);
});

test("a legacy incident keeps its latest failure counted after migration", async () => {
  const store = incidentStore(() => [failingRun(500, 1, "2026-11-30T01:00:00Z")]);
  earlierIncident(store, { runUrl: "https://example.test/actions/runs/500" });
  const client = store.client();
  // A success migrates the incident, then a sweep revisits failure 500.
  await runCiDiagnostics({ client, event: pushEvent(succeeded(501, "2026-11-30T02:00:00Z")) });
  await runCiDiagnostics({ client, event: pushEvent(failingRun(500, 1, "2026-11-30T01:00:00Z")) });
  assert.match(item(store.issues, 0).body, /\| Occurrences \| 1 \|/);
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/);
});

test("a legacy failure is ordered by its real completion time", async () => {
  const store = incidentStore(() => [succeeded(501, "2026-11-30T01:00:00Z"), succeeded(502, "2026-11-30T02:00:00Z")]);
  const client = store.client();
  client.getWorkflowRun = async (id) => failingRun(id, 1, "2026-11-30T03:00:00Z");
  earlierIncident(store, { runUrl: "https://example.test/actions/runs/500" });
  await runCiDiagnostics({ client, event: pushEvent(succeeded(502, "2026-11-30T02:00:00Z")) });
  assert.equal(item(store.issues, 0).state, "open", "successes before the legacy failure must not recover it");
  assert.match(item(store.issues, 0).body, /Recovery streak \| 0 \/ 2/);
});

test("a legacy failure whose run is gone is ordered by run id, not as the earliest", async () => {
  const store = incidentStore(() => [succeeded(499, "2026-11-30T01:00:00Z"), succeeded(501, "2026-11-30T01:00:00Z")]);
  earlierIncident(store, { runUrl: "https://example.test/actions/runs/500" });
  await runCiDiagnostics({ client: store.client(), event: pushEvent(succeeded(501, "2026-11-30T01:00:00Z")) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/, "only the run after the failure counts");
  const baseline = item(store.records(1), 0);
  assert.equal(baseline.kind, "baseline");
  assert.deepEqual(baseline.kind === "baseline" ? baseline.baseline.ledger.entries : [], [{ kind: "f", key: "500.0", time: null }]);
});

test("failed jobs are read from the processed attempt, keeping the fingerprint", async () => {
  const requested: string[] = [];
  const failed = failingRun(500, 1, "2026-11-30T01:00:00Z");
  const store = incidentStore(() => [succeeded(500, "2026-11-30T02:00:00Z", 2)]);
  const client = store.client();
  client.listWorkflowRunAttemptJobs = async (id, attempt) => {
    requested.push(`${id}.${attempt}`);
    return attempt === 1 ? failedTests : [{ name: "Tests", status: "completed", conclusion: "success", html_url: "https://example.test/job", steps: [] }];
  };
  await runCiDiagnostics({ client, event: pushEvent(failed) });
  await runCiDiagnostics({ client, event: pushEvent(failed) });
  assert.deepEqual([...new Set(requested)], ["500.1"]);
  assert.equal(store.issues.length, 1, "a redelivered earlier attempt must not open a second incident");
  assert.match(item(store.issues, 0).body, /\| Tests \|/);
});

test("a failure that completed before counted runs only adds an occurrence", async () => {
  let siblings = [failingRun(100, 1, "2026-11-30T01:00:00Z"), succeeded(101, "2026-11-30T02:00:00Z"), succeeded(102, "2026-11-30T03:00:00Z")];
  const store = incidentStore(() => siblings);
  const client = store.client();
  await runCiDiagnostics({ client, event: pushEvent(succeeded(102, "2026-11-30T03:00:00Z")) });
  assert.equal(item(store.issues, 0).state, "closed");
  // Run 90 failed at 00:30 but its result arrives only now.
  siblings = [failingRun(90, 1, "2026-11-30T00:30:00Z"), ...siblings];
  await runCiDiagnostics({ client, event: pushEvent(failingRun(90, 1, "2026-11-30T00:30:00Z")) });
  assert.equal(item(store.issues, 0).state, "closed", "a late older failure must not reopen a recovered incident");
  assert.match(item(store.issues, 0).body, /\| Occurrences \| 2 \|/);
  assert.match(item(store.issues, 0).body, /Recovery streak \| 2 \/ 2/);
  assert.match(item(store.issues, 0).body, /actions\/runs\/100\)/, "the latest run stays the newest failure");
});

test("a legacy failure counts once whichever attempt actually failed", async () => {
  const store = incidentStore(() => [failingRun(500, 2, "2026-11-30T01:00:00Z")]);
  earlierIncident(store, { runUrl: "https://example.test/actions/runs/500" });
  const client = store.client();
  await runCiDiagnostics({ client, event: pushEvent(failingRun(500, 2, "2026-11-30T01:00:00Z")) });
  assert.match(item(store.issues, 0).body, /\| Occurrences \| 1 \|/);
  // A successful rerun of the same run still counts toward recovery.
  await runCiDiagnostics({ client, event: pushEvent(succeeded(500, "2026-11-30T02:00:00Z", 3)) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/);
});

test("a legacy failure takes the completion time of its failed attempt, not a later rerun", async () => {
  const store = incidentStore(() => [succeeded(501, "2026-11-30T02:00:00Z")]);
  const client = store.client();
  client.getWorkflowRun = async () => succeeded(500, "2026-11-30T03:00:00Z", 2);
  client.getWorkflowRunAttempt = async (id, attempt) => {
    assert.equal(attempt, 1);
    return failingRun(id, 1, "2026-11-30T01:00:00Z");
  };
  earlierIncident(store, { runUrl: "https://example.test/actions/runs/500" });
  await runCiDiagnostics({ client, event: pushEvent(succeeded(501, "2026-11-30T02:00:00Z")) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/, "the success after the original failure counts");
});

test("a transient error resolving a legacy failure is retried, not recorded as unknown", async () => {
  const store = incidentStore();
  const client = store.client();
  client.getWorkflowRun = async () => {
    throw new Error("GET /actions/runs/500 failed (502): Bad Gateway");
  };
  earlierIncident(store, { runUrl: "https://example.test/actions/runs/500" });
  const body = item(store.issues, 0).body;
  await assert.rejects(runCiDiagnostics({ client, event: pushEvent(succeeded(501, "2026-11-30T01:00:00Z")) }), /\(502\)/);
  assert.equal(item(store.issues, 0).body, body);
  assert.equal(store.comments.length, 0);
});

test("a late failure with another fingerprint does not reset a related incident's recovery", async () => {
  let jobs = failedTests;
  let siblings = [failingRun(100, 1, "2026-11-30T01:00:00Z"), succeeded(101, "2026-11-30T03:00:00Z")];
  const store = incidentStore(() => siblings);
  const client = store.client();
  client.listWorkflowRunAttemptJobs = async () => jobs;
  await runCiDiagnostics({ client, event: pushEvent(succeeded(101, "2026-11-30T03:00:00Z")) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/);
  // A different job failed at 02:00, but its result arrives only now.
  jobs = [{ name: "Lint", status: "completed", conclusion: "failure", html_url: "https://example.test/job", steps: [] }];
  siblings = [failingRun(90, 1, "2026-11-30T02:00:00Z")];
  await runCiDiagnostics({ client, event: pushEvent(failingRun(90, 1, "2026-11-30T02:00:00Z")) });
  assert.equal(store.issues.length, 2);
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/, "the related incident keeps its recovery");
});

test("a new failure with another fingerprint restarts a related incident's recovery once", async () => {
  let jobs = failedTests;
  let siblings = [failingRun(100, 1, "2026-11-30T01:00:00Z"), succeeded(101, "2026-11-30T02:00:00Z")];
  const store = incidentStore(() => siblings);
  const client = store.client();
  client.listWorkflowRunAttemptJobs = async () => jobs;
  await runCiDiagnostics({ client, event: pushEvent(succeeded(101, "2026-11-30T02:00:00Z")) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/);
  jobs = [{ name: "Lint", status: "completed", conclusion: "failure", html_url: "https://example.test/job", steps: [] }];
  siblings = [failingRun(110, 1, "2026-11-30T03:00:00Z")];
  await runCiDiagnostics({ client, event: pushEvent(failingRun(110, 1, "2026-11-30T03:00:00Z")) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 0 \/ 2/);
  assert.deepEqual(store.records(1).map((record) => record.kind), ["failure", "success", "reset"]);
  // Recovery restarts; a redelivered foreign failure does not reset it again.
  siblings = [succeeded(111, "2026-11-30T04:00:00Z")];
  await runCiDiagnostics({ client, event: pushEvent(succeeded(111, "2026-11-30T04:00:00Z")) });
  siblings = [failingRun(110, 1, "2026-11-30T03:00:00Z")];
  await runCiDiagnostics({ client, event: pushEvent(failingRun(110, 1, "2026-11-30T03:00:00Z")) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/);
});

test("the flaky label is added before the late failure is recorded", async () => {
  const calls: string[] = [];
  let siblings = [failingRun(100, 1, "2026-11-30T03:00:00Z"), failingRun(110, 1, "2026-11-30T04:00:00Z"), succeeded(111, "2026-11-30T05:00:00Z")];
  const store = incidentStore(() => siblings);
  const client = store.client({ before: { createIssueComment: () => {
    calls.push("record");
  } } });
  await runCiDiagnostics({ client, event: pushEvent(succeeded(111, "2026-11-30T05:00:00Z")) });
  calls.length = 0;
  const add = client.addIssueLabels;
  client.addIssueLabels = async (number, names) => {
    calls.push(`label:${names.join(",")}`);
    return add(number, names);
  };
  siblings = [failingRun(90, 1, "2026-11-30T01:00:00Z")];
  await runCiDiagnostics({ client, event: pushEvent(failingRun(90, 1, "2026-11-30T01:00:00Z")) });
  assert.deepEqual(calls, ["label:CI: Flaky", "record"]);
  assert.ok(item(store.issues, 0).labels.includes("CI: Flaky"));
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
  const unnamed = { ...failingRun(90), name: null };
  const store = incidentStore(() => [unnamed]);
  const client = store.client();
  const sibling = await runCiDiagnostics({ client, event: pushEvent({ ...failingRun(95), conclusion: "success" }) });
  assert.deepEqual("sweptRuns" in sibling ? sibling.sweptRuns : undefined, ["95.1"]);
  const source = await runCiDiagnostics({ client, event: pushEvent(unnamed) });
  assert.deepEqual("sweptRuns" in source ? source.sweptRuns : undefined, []);
  assert.equal(store.issues.length, 0);
});
