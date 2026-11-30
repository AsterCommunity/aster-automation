import assert from "node:assert/strict";
import test from "node:test";

import { GitHubClient } from "../src/github-client.ts";
import { decodeActionEvent } from "../src/github-types.ts";
import { item } from "./support.ts";

// Answers every request with `payload`, so the client's decoders see exactly
// what the REST API would return.
function clientReturning(t: test.TestContext, payload: unknown): GitHubClient {
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(payload), { status: 200 }));
  return new GitHubClient({ token: "token", repository: "AsterCommunity/AsterDrive" });
}

const run = {
  id: 100,
  name: "Rust CI",
  event: "push",
  status: "completed",
  conclusion: "failure",
  head_sha: "abc123",
  head_branch: "master",
  html_url: "https://example.test/runs/100",
};

test("a job whose html_url is null is decoded", async (t) => {
  const client = clientReturning(t, { total_count: 1, jobs: [{ name: "Tests", status: "completed", conclusion: "failure", html_url: null, steps: [] }] });
  const jobs = await client.listWorkflowRunJobs(100);
  assert.equal(item(jobs, 0).html_url, null);
});

test("a workflow run whose name is null or missing is decoded", async (t) => {
  const client = clientReturning(t, { ...run, name: null, status: null });
  assert.equal((await client.getWorkflowRun(100)).name, null);
  const { name: _name, ...unnamed } = run;
  const listing = clientReturning(t, { total_count: 1, workflow_runs: [unnamed] });
  assert.equal(item(await listing.listWorkflowRunsForSha("abc123"), 0).name, undefined);
});

test("a workflow_dispatch event without inputs is decoded", () => {
  const event = decodeActionEvent({ inputs: null, repository: { default_branch: "master" } }, "event");
  assert.equal(event.inputs, null);
  assert.throws(() => decodeActionEvent({ inputs: { pull_request_number: true } }, "event"), /pull_request_number must be a string or a number/);
});
