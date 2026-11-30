import assert from "node:assert/strict";
import test from "node:test";

import { applyLabels } from "../src/labels.mjs";
import { labelState } from "./label-state.mjs";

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
