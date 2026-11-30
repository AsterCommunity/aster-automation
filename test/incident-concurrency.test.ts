/**
 * Concurrent diagnostics events for different commits updating one incident,
 * driven through `runCiDiagnostics` against a shared in-memory store, plus
 * redelivery, partial failures and incidents written by earlier releases.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { runCiDiagnostics } from "./test-ci-diagnostics.ts";
import { incidentFingerprint } from "./test-core.ts";
import type { IssueRequest, WorkflowRun } from "../src/github-types.ts";
import { encodeIncidentRecord } from "../src/incident-log.ts";
import { barrier, earlierReleaseBody, gate, incidentStore } from "./incident-store.ts";
import { defined, item } from "./support.ts";

const FINGERPRINT = incidentFingerprint({ workflowName: "Rust CI", branch: "master", failedJobs: [{ name: "Tests" }] });

function run(id: number, conclusion: string, completed: string, sha = `sha-${id}`): WorkflowRun {
  return {
    id,
    run_attempt: 1,
    updated_at: completed,
    name: "Rust CI",
    event: "push",
    status: "completed",
    conclusion,
    head_branch: "master",
    head_sha: sha,
    html_url: `https://example.test/actions/runs/${id}`,
  };
}

const event = (source: WorkflowRun) => ({ repository: { default_branch: "master" }, workflow_run: { ...source, pull_requests: [] } });

// A store whose sweeps list exactly the given runs for their commit.
function storeWith(...runs: WorkflowRun[]) {
  return incidentStore((sha) => runs.filter((candidate) => candidate.head_sha === sha));
}

const kinds = (store: ReturnType<typeof incidentStore>, number = 1) => store.records(number).map((record) => record.kind);

test("two successes for different commits that both read before either writes both count", async () => {
  const failure = run(100, "failure", "2026-11-30T01:00:00Z");
  const first = run(101, "success", "2026-11-30T02:00:00Z");
  const second = run(102, "success", "2026-11-30T03:00:00Z");
  const store = storeWith(failure, first, second);
  await runCiDiagnostics({ client: store.client(), event: event(failure) });
  // Each writer pauses after reading the incident's records until both have read.
  const bothRead = barrier(2);
  const writer = () => store.client({ after: { listIssueComments: (call) => (call === 1 ? bothRead() : undefined) } });
  await Promise.all([
    runCiDiagnostics({ client: writer(), event: event(first) }),
    runCiDiagnostics({ client: writer(), event: event(second) }),
  ]);
  const incident = item(store.issues, 0);
  assert.match(incident.body, /Recovery streak \| 2 \/ 2/, "neither recovery step is lost");
  assert.equal(incident.state, "closed");
  assert.equal(incident.state_reason, "completed");
  assert.deepEqual(kinds(store), ["failure", "success", "success"]);
});

test("two failures for different commits that both read before either writes both count", async () => {
  const original = run(100, "failure", "2026-11-30T01:00:00Z");
  const first = run(110, "failure", "2026-11-30T02:00:00Z");
  const second = run(120, "failure", "2026-11-30T03:00:00Z");
  const store = storeWith(original, first, second);
  await runCiDiagnostics({ client: store.client(), event: event(original) });
  const bothRead = barrier(2);
  const writer = () => store.client({ after: { listIssueComments: (call) => (call === 1 ? bothRead() : undefined) } });
  await Promise.all([
    runCiDiagnostics({ client: writer(), event: event(second) }),
    runCiDiagnostics({ client: writer(), event: event(first) }),
  ]);
  const incident = item(store.issues, 0);
  assert.match(incident.body, /\| Occurrences \| 3 \|/, "no counted failure is lost");
  assert.match(incident.body, /actions\/runs\/120\)/, "the newest failure is the latest run, whatever order the records landed in");
  assert.ok(incident.labels.includes("CI: Flaky"));
  assert.deepEqual(kinds(store), ["failure", "failure", "failure"]);
});

test("a stale summary and close that land last are rewritten by their own writer", async () => {
  const failure = run(100, "failure", "2026-11-30T01:00:00Z");
  const recovering = run(101, "success", "2026-11-30T02:00:00Z");
  const closing = run(102, "success", "2026-11-30T03:00:00Z");
  const regression = run(104, "failure", "2026-11-30T04:00:00Z");
  const store = storeWith(failure, recovering, closing, regression);
  await runCiDiagnostics({ client: store.client(), event: event(failure) });
  await runCiDiagnostics({ client: store.client(), event: event(recovering) });
  // A records the closing success and lists the records to render its
  // summary; only then does B record the regression. A's write (closed,
  // one occurrence) is held until B has finished, so it lands last.
  const aListed = gate();
  const bDone = gate();
  const bothRead = barrier(2);
  const aPatches: IssueRequest[] = [];
  const a = store.client({
    after: { listIssueComments: (call) => (call === 1 ? bothRead() : call === 2 ? aListed.release() : undefined) },
    before: { updateIssue: (call) => (call === 1 ? bDone.wait : undefined) },
  });
  const aUpdate = a.updateIssue;
  a.updateIssue = async (number, patch) => {
    const result = await aUpdate(number, patch);
    aPatches.push(patch);
    return result;
  };
  const b = store.client({
    after: { listIssueComments: (call) => (call === 1 ? bothRead() : undefined) },
    before: { createIssueComment: () => aListed.wait },
  });
  await Promise.all([
    runCiDiagnostics({ client: a, event: event(closing) }),
    runCiDiagnostics({ client: b, event: event(regression) }).then(() => bDone.release()),
  ]);
  const incident = item(store.issues, 0);
  assert.deepEqual(kinds(store), ["failure", "success", "success", "failure"]);
  assert.equal(incident.state, "open", "the regression recorded after the close reopens the incident");
  assert.match(incident.body, /\| Occurrences \| 2 \|/);
  assert.match(incident.body, /Recovery streak \| 0 \/ 2/);
  assert.match(incident.body, /actions\/runs\/104\)/);
  assert.equal(aPatches.length, 2, "A wrote its stale summary, then repaired it");
  assert.equal(item(aPatches, 0).state, "closed");
  assert.match(defined(item(aPatches, 0).body), /\| Occurrences \| 1 \|/);
  assert.equal(item(aPatches, 1).state, "open");
  assert.match(defined(item(aPatches, 1).body), /\| Occurrences \| 2 \|/);
});

test("the same run recorded twice by racing writers counts once", async () => {
  const failure = run(100, "failure", "2026-11-30T01:00:00Z");
  const success = run(101, "success", "2026-11-30T02:00:00Z");
  const store = storeWith(failure, success);
  await runCiDiagnostics({ client: store.client(), event: event(failure) });
  const bothRead = barrier(2);
  const writer = () => store.client({ after: { listIssueComments: (call) => (call === 1 ? bothRead() : undefined) } });
  await Promise.all([runCiDiagnostics({ client: writer(), event: event(success) }), runCiDiagnostics({ client: writer(), event: event(success) })]);
  assert.deepEqual(kinds(store), ["failure", "success", "success"], "both writers appended");
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/, "replay counts the run once");
  assert.equal(item(store.issues, 0).state, "open");
});

test("a summary left stale by a failed write is repaired by a redelivery without a new record", async () => {
  const failure = run(100, "failure", "2026-11-30T01:00:00Z");
  const success = run(101, "success", "2026-11-30T02:00:00Z");
  const store = storeWith(failure, success);
  await runCiDiagnostics({ client: store.client(), event: event(failure) });
  const failing = store.client({ before: { updateIssue: () => {
    throw new Error("PATCH /issues/1 failed (502): Bad Gateway");
  } } });
  await assert.rejects(runCiDiagnostics({ client: failing, event: event(success) }), /\(502\)/);
  assert.match(item(store.issues, 0).body, /Recovery streak \| 0 \/ 2/, "the summary is stale");
  assert.deepEqual(kinds(store), ["failure", "success"], "but the success is recorded");
  await runCiDiagnostics({ client: store.client(), event: event(success) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/);
  assert.deepEqual(kinds(store), ["failure", "success"]);
});

test("a close whose write failed is completed by a redelivery", async () => {
  const failure = run(100, "failure", "2026-11-30T01:00:00Z");
  const first = run(101, "success", "2026-11-30T02:00:00Z");
  const second = run(102, "success", "2026-11-30T03:00:00Z");
  const store = storeWith(failure, first, second);
  await runCiDiagnostics({ client: store.client(), event: event(failure) });
  await runCiDiagnostics({ client: store.client(), event: event(first) });
  const failing = store.client({ before: { updateIssue: () => {
    throw new Error("PATCH /issues/1 failed (502): Bad Gateway");
  } } });
  await assert.rejects(runCiDiagnostics({ client: failing, event: event(second) }), /\(502\)/);
  assert.equal(item(store.issues, 0).state, "open");
  await runCiDiagnostics({ client: store.client(), event: event(second) });
  assert.equal(item(store.issues, 0).state, "closed");
  assert.deepEqual(kinds(store), ["failure", "success", "success"]);
  // Once that write landed, a maintainer's reopen stands through redeliveries.
  item(store.issues, 0).state = "open";
  await runCiDiagnostics({ client: store.client(), event: event(second) });
  assert.equal(item(store.issues, 0).state, "open");
});

test("a success recorded before a new incident's first failure record keeps the failure details", async () => {
  const failure = run(100, "failure", "2026-11-30T01:00:00Z");
  const success = run(101, "success", "2026-11-30T02:00:00Z");
  const store = storeWith(failure, success);
  // The failure's writer creates the issue, then the success's writer runs
  // completely before the failure record is appended.
  const created = gate();
  const successDone = gate();
  const failureWriter = store.client({
    after: { createIssue: () => created.release() },
    before: { createIssueComment: () => successDone.wait },
  });
  await Promise.all([
    runCiDiagnostics({ client: failureWriter, event: event(failure) }),
    created.wait.then(() => runCiDiagnostics({ client: store.client(), event: event(success) })).then(() => successDone.release()),
  ]);
  const incident = item(store.issues, 0);
  assert.deepEqual(kinds(store), ["success", "failure"]);
  assert.match(incident.body, /Recovery streak \| 1 \/ 2/, "the same streak as the completion order gives");
  assert.match(incident.body, /actions\/runs\/100\)/, "the failure details are kept");
  assert.equal(incident.state, "open");
});

test("racing failures leave the infrastructure label of the newest failure", async () => {
  const original = run(100, "failure", "2026-11-30T01:00:00Z");
  const older = run(110, "failure", "2026-11-30T02:00:00Z");
  const newer = run(120, "failure", "2026-11-30T03:00:00Z");
  const store = storeWith(original, older, newer);
  const jobs = (step: string) => [{ name: "Tests", status: "completed", conclusion: "failure", html_url: null, steps: [{ name: step, conclusion: "failure" }] }];
  const first = store.client();
  first.listWorkflowRunAttemptJobs = async () => jobs("Check network");
  await runCiDiagnostics({ client: first, event: event(original) });
  assert.ok(item(store.issues, 0).labels.includes("CI: Infrastructure"));
  // Both writers see the label and predict their own failure as the newest:
  // the older, non-infrastructure one removes it, the newer one keeps it.
  const bothRead = barrier(2);
  const writer = (step: string) => {
    const client = store.client({ after: { listIssueComments: (call) => (call === 1 ? bothRead() : undefined) } });
    client.listWorkflowRunAttemptJobs = async () => jobs(step);
    return client;
  };
  await Promise.all([
    runCiDiagnostics({ client: writer("Check network"), event: event(newer) }),
    runCiDiagnostics({ client: writer("Run tests"), event: event(older) }),
  ]);
  const incident = item(store.issues, 0);
  assert.match(incident.body, /actions\/runs\/120\)/);
  assert.ok(incident.labels.includes("CI: Infrastructure"), `labels: ${incident.labels.join(", ")}`);
});

test("a manual close stands on redelivery and late failures, and yields to a new failure", async () => {
  const failure = run(100, "failure", "2026-11-30T01:00:00Z");
  const late = run(90, "failure", "2026-11-30T00:30:00Z");
  const regression = run(110, "failure", "2026-11-30T02:00:00Z");
  const store = storeWith(failure, late, regression);
  await runCiDiagnostics({ client: store.client(), event: event(failure) });
  item(store.issues, 0).state = "closed";
  await runCiDiagnostics({ client: store.client(), event: event(failure) });
  assert.equal(item(store.issues, 0).state, "closed");
  await runCiDiagnostics({ client: store.client(), event: event(late) });
  assert.equal(item(store.issues, 0).state, "closed", "a failure older than counted runs does not reopen");
  assert.match(item(store.issues, 0).body, /\| Occurrences \| 2 \|/);
  await runCiDiagnostics({ client: store.client(), event: event(regression) });
  assert.equal(item(store.issues, 0).state, "open");
  assert.equal(item(store.issues, 0).state_reason, "reopened");
});

test("state records from authors other than bots are ignored", async () => {
  const failure = run(100, "failure", "2026-11-30T01:00:00Z");
  const success = run(103, "success", "2026-11-30T04:00:00Z");
  const store = storeWith(failure, success);
  await runCiDiagnostics({ client: store.client(), event: event(failure) });
  for (const id of [101, 102]) {
    store.comment(1, encodeIncidentRecord({ kind: "success", point: { key: `${id}.1`, time: 1_800_000_000 } }, "forged"));
  }
  await runCiDiagnostics({ client: store.client(), event: event(success) });
  assert.match(item(store.issues, 0).body, /Recovery streak \| 1 \/ 2/);
  assert.equal(item(store.issues, 0).state, "open");
});

test("an incident written by the ledger release migrates once and keeps its counting rules", async () => {
  const at = (minutes: number) => new Date(Date.UTC(2025, 10, 30, 0, minutes)).toISOString();
  const store = storeWith(
    run(500, "failure", at(0), "s-500"),
    run(501, "success", at(1), "s-501"),
    run(450, "failure", "2025-11-29T23:40:00Z", "s-450"),
    run(502, "success", at(20), "s-502"),
  );
  store.issues.push({
    number: 1,
    state: "open",
    labels: ["CI: Failure"],
    body: earlierReleaseBody({
      fingerprint: FINGERPRINT,
      runUrl: "https://example.test/actions/runs/500",
      occurrences: 2,
      recoveryStreak: 1,
      verificationStatus: "recovering",
      jobs: [{ name: "Tests \\| unit", step: "Run tests", url: "https://example.test/job" }],
      ledger: {
        floor: 1764460000,
        entries: [
          { kind: "f", key: "490.1", time: 1764460700 },
          { kind: "f", key: "500.1", time: 1764460800 },
          { kind: "s", key: "501.1", time: 1764460860 },
        ],
      },
    }),
  });
  const client = store.client();
  // Redeliveries of counted runs, and a failure from before the floor, count nothing.
  await runCiDiagnostics({ client, event: event(run(500, "failure", at(0), "s-500")) });
  await runCiDiagnostics({ client, event: event(run(501, "success", at(1), "s-501")) });
  await runCiDiagnostics({ client, event: event(run(450, "failure", "2025-11-29T23:40:00Z", "s-450")) });
  const incident = item(store.issues, 0);
  assert.deepEqual(kinds(store), ["baseline"], "the first touch migrates the body once");
  assert.match(incident.body, /aster-automation-incident-summary: v1/);
  assert.doesNotMatch(incident.body, /aster-automation-ledger/);
  assert.match(incident.body, /\| Occurrences \| 2 \|/);
  assert.match(incident.body, /Recovery streak \| 1 \/ 2/);
  assert.match(incident.body, /\| Tests \\\| unit \| Run tests \| \[logs\]\(https:\/\/example\.test\/job\) \|/, "the failed jobs table survives");
  // The next success completes the streak the earlier release started.
  await runCiDiagnostics({ client, event: event(run(502, "success", at(20), "s-502")) });
  assert.equal(incident.state, "closed");
  assert.deepEqual(kinds(store), ["baseline", "success"]);
});

test("racing migrations of one incident agree on the first baseline", async () => {
  const store = storeWith(run(501, "success", "2026-11-30T02:00:00Z"), run(502, "success", "2026-11-30T03:00:00Z"));
  store.issues.push({ number: 1, state: "open", labels: ["CI: Failure"], body: earlierReleaseBody({ fingerprint: FINGERPRINT, runUrl: "https://example.test/actions/runs/500", occurrences: 4 }) });
  const bothRead = barrier(2);
  const writer = () => store.client({ after: { listIssueComments: (call) => (call === 1 ? bothRead() : undefined) } });
  await Promise.all([
    runCiDiagnostics({ client: writer(), event: event(run(501, "success", "2026-11-30T02:00:00Z")) }),
    runCiDiagnostics({ client: writer(), event: event(run(502, "success", "2026-11-30T03:00:00Z")) }),
  ]);
  assert.deepEqual(kinds(store), ["baseline", "baseline", "success", "success"]);
  const incident = defined(store.issues.at(0));
  assert.match(incident.body, /\| Occurrences \| 4 \|/, "the second baseline does not add to the first");
  assert.equal(incident.state, "closed");
});
