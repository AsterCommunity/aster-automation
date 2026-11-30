import assert from "node:assert/strict";
import test from "node:test";

import { applyLabels, labelNames } from "../src/labels.ts";
import { labelState } from "./label-state.ts";

test("only labels that differ from the snapshot are written", async () => {
  // PR automation added "Risk: High" after diagnostics read its snapshot.
  const labels = labelState({ 12: ["Rust", "CI: Running", "Risk: High"] });
  const changes = await applyLabels(labels, 12, ["Rust", "CI: Running"], ["Rust", "CI: Passed"]);
  assert.deepEqual(changes, { add: ["CI: Passed"], remove: ["CI: Running"] });
  assert.deepEqual(new Set(labels.final(12)), new Set(["Rust", "CI: Passed", "Risk: High"]));
});

test("no change makes no request", async () => {
  const labels = labelState({ 12: ["Rust"] });
  await applyLabels(labels, 12, ["Rust"], ["Rust"]);
  assert.deepEqual(labels.ops, []);
});

test("labels that make an issue discoverable are removed last", async () => {
  const removed: string[] = [];
  const client = { addIssueLabels: async () => {}, removeIssueLabel: async (_number: number, name: string) => removed.push(name) };
  await applyLabels(client, 7, ["Awaiting PR", "Status: In Progress"], [], { removeLast: ["Awaiting PR"] });
  assert.deepEqual(removed, ["Status: In Progress", "Awaiting PR"]);
});

test("issue label names skip label objects without a name", () => {
  assert.deepEqual(labelNames(["Bug", { name: "CI: Failure" }, {}]), ["Bug", "CI: Failure"]);
  assert.deepEqual(labelNames(undefined), []);
});
