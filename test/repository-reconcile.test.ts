import assert from "node:assert/strict";
import test from "node:test";

import { reconcileTrackingIssues, trackingIssueNumbers, updateMilestoneDashboard } from "../src/repository-reconcile.ts";
import { config } from "./fixture-config.ts";
import type { IssueRequest } from "../src/github-types.ts";
import { fakeClient } from "./fake-client.ts";
import { labelState } from "./label-state.ts";
import { defined, item } from "./support.ts";

test("tracking issue syntax is strict and deduplicated", () => {
  assert.deepEqual(trackingIssueNumbers("Tracking-Issue: #519\nTracking-Issue: #519\nRelated to #20", config), [519]);
});

test("tracking lifecycle removes temporary labels only after every PR relationship closes", async () => {
  const labels = labelState({ 519: ["Wait For PR", "Status: In Progress"] });
  const issue = { number: 519, state: "open", labels: [{ name: "Wait For PR" }, { name: "Status: In Progress" }] };
  const client = fakeClient({
    owner: "AsterCommunity",
    repo: "AsterDrive",
    listOpenIssues: async () => [issue],
    getIssue: async () => issue,
    graphql: async () => ({ data: { repository: { issue: { closedByPullRequestsReferences: { nodes: [] } } } } }),
    ...labels,
  });
  const results = await reconcileTrackingIssues(client, [], config);
  assert.equal(item(results, 0).hasOpenPull, false);
  assert.deepEqual(labels.final(519), []);
});

test("milestone dashboard is updated in place", async () => {
  const updates: { number: number; body: IssueRequest }[] = [];
  const client = fakeClient({
    listMilestones: async () => [{ number: 4, title: "v0.5.0", open_issues: 1, closed_issues: 2, due_on: "2026-08-19" }],
    listIssues: async () => [{ number: 1, state: "open", title: "Release item", milestone: { number: 4 }, labels: [{ name: "Status: Ready" }] }, {
      number: 99, state: "open", title: "Dashboard", body: config.dashboard.marker, labels: [],
    }],
    updateIssue: async (number, body) => updates.push({ number, body }),
    createIssue: async () => assert.fail("dashboard should be updated in place"),
  });
  const result = await updateMilestoneDashboard(client, config);
  assert.equal(result.outcome, "updated_milestone_dashboard");
  assert.equal(item(updates, 0).number, 99);
  assert.match(defined(item(updates, 0).body.body), /#1 Release item/);
});
