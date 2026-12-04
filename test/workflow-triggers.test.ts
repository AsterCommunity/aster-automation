import assert from "node:assert/strict";
import test from "node:test";

import { pullRequestPaths, usesReferences, workflowName } from "../src/workflow-triggers.ts";

// Joins lines into a workflow file.
function workflow(...lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

test("pull-request paths come from a block sequence with comments and quotes", () => {
  const source = workflow(
    "name: Rust CI",
    "",
    "on:",
    "  push:",
    "    branches: [master]",
    "    paths:",
    "      - 'push-only/**'",
    "  pull_request:",
    "    branches: [master, develop]",
    "    # Rust sources",
    "    paths:",
    "      - '**/*.rs' # every crate",
    "      - \"Cargo.toml\"",
    "      - Cargo.lock",
    "      - 'it''s#here'",
    "  schedule:",
    "    - cron: '17 9 * * 1'",
    "  workflow_dispatch: # manual",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
  );
  assert.deepEqual(pullRequestPaths(source), { kind: "filtered", paths: ["**/*.rs", "Cargo.toml", "Cargo.lock", "it's#here"] });
});

test("pull-request paths accept flow sequences and a sequence at the key's indent", () => {
  assert.deepEqual(
    pullRequestPaths(workflow("on:", "  pull_request:", "    paths: ['a/**', \"b, c\", d,]")),
    { kind: "filtered", paths: ["a/**", "b, c", "d"] },
  );
  assert.deepEqual(
    pullRequestPaths(workflow("on:", "  pull_request:", "    paths:", "    - a/**", "    - b")),
    { kind: "filtered", paths: ["a/**", "b"] },
  );
});

test("pull-request paths resolve an alias anchored inside on:", () => {
  const source = workflow(
    "on:",
    "  push:",
    "    paths: &paths",
    "      - 'release-plan.json'",
    "      - 'tools/**'",
    "  pull_request:",
    "    branches: [master]",
    "    paths: *paths",
  );
  assert.deepEqual(pullRequestPaths(source), { kind: "filtered", paths: ["release-plan.json", "tools/**"] });
  assert.throws(() => pullRequestPaths(workflow("on:", "  pull_request:", "    paths: *missing")), /alias \*missing, which is not anchored earlier inside on:/);
});

test("a pull-request event without a paths filter runs for every pull request", () => {
  assert.deepEqual(pullRequestPaths(workflow("on: pull_request")), { kind: "all" });
  assert.deepEqual(pullRequestPaths(workflow("on: [push, pull_request]")), { kind: "all" });
  assert.deepEqual(pullRequestPaths(workflow("\"on\":", "  - push", "  - pull_request_target")), { kind: "all" });
  assert.deepEqual(pullRequestPaths(workflow("on:", "  pull_request:", "  push:")), { kind: "all" });
  assert.deepEqual(pullRequestPaths(workflow("on:", "  pull_request: {}")), { kind: "all" });
  assert.deepEqual(pullRequestPaths(workflow("on:", "  pull_request:", "    branches: [master]")), { kind: "all" });
  assert.deepEqual(
    pullRequestPaths(workflow("on:", "  pull_request_target:", "    types: [opened, synchronize]")),
    { kind: "all" },
  );
});

test("pull_request and pull_request_target combine", () => {
  const filtered = workflow("on:", "  pull_request:", "    paths: [a, b]", "  pull_request_target:", "    paths: [b, c]");
  assert.deepEqual(pullRequestPaths(filtered), { kind: "filtered", paths: ["a", "b", "c"] });
  const unfiltered = workflow("on:", "  pull_request:", "    paths: [a]", "  pull_request_target:");
  assert.deepEqual(pullRequestPaths(unfiltered), { kind: "all" });
});

test("workflows that never run for pull requests have no pull-request paths", () => {
  assert.deepEqual(pullRequestPaths(workflow("name: Release", "on:", "  push:", "    tags:", "      - 'v*'")), { kind: "none" });
  assert.deepEqual(pullRequestPaths(workflow("on:", "  release:", "  workflow_dispatch:")), { kind: "none" });
  assert.deepEqual(pullRequestPaths(workflow("on: workflow_dispatch")), { kind: "none" });
  assert.deepEqual(pullRequestPaths(workflow("on: [push, workflow_dispatch]")), { kind: "none" });
  assert.deepEqual(pullRequestPaths(workflow("on:", "  workflow_run:", "    workflows: [pull_request]")), { kind: "none" });
  assert.deepEqual(pullRequestPaths(workflow("name: No trigger")), { kind: "none" });
  // `on` nested under another key is not the trigger.
  assert.deepEqual(pullRequestPaths(workflow("jobs:", "  on:", "    pull_request:")), { kind: "none" });
});

test("trigger syntax the reader cannot interpret is rejected, not guessed", () => {
  assert.throws(() => pullRequestPaths(workflow("on:", "  pull_request:", "    paths-ignore: ['docs/**']")), /on\.pull_request uses paths-ignore/);
  assert.throws(() => pullRequestPaths(workflow("on: { pull_request: { paths: [a] } }")), /flow mapping/);
  assert.throws(() => pullRequestPaths(workflow("on:", "  pull_request: { paths: [a] }")), /inline value the reader does not support/);
  assert.throws(() => pullRequestPaths(workflow("on:", "  pull_request:", "    paths: [[a]]")), /nests flow collections/);
  assert.throws(() => pullRequestPaths(workflow("on:", "  pull_request:", "    paths:", "      - a: b")), /sequence of scalars/);
  assert.throws(() => pullRequestPaths(workflow("on:", "  pull_request:", "    paths: ['unterminated")), /unterminated/);
  assert.throws(() => pullRequestPaths(workflow("on:", "  \tpull_request:")), /tab indentation/);
  // A later event's unreadable filter is reported even after an unfiltered one.
  assert.throws(
    () => pullRequestPaths(workflow("on:", "  pull_request:", "  pull_request_target:", "    paths-ignore: [docs/**]")),
    /on\.pull_request_target uses paths-ignore/,
  );
});

test("a tab used as indentation anywhere inside on: is rejected", () => {
  // A column-0 tab must not end on.pull_request and leave it unfiltered.
  assert.throws(() => pullRequestPaths("on:\n  pull_request:\n\tpaths: [src/**]\n"), /on: uses tab indentation, which is not valid YAML: "paths: \[src\/\*\*\]"/);
  // A tab after leading spaces.
  assert.throws(() => pullRequestPaths(workflow("on:", "  pull_request:", "    \tpaths: [src/**]")), /on: uses tab indentation/);
  // A tab-indented line that would otherwise read as a new top-level key.
  assert.throws(() => pullRequestPaths(workflow("on:", "  pull_request:", "    paths: [a]", "\tjobs:", "jobs:")), /on: uses tab indentation, which is not valid YAML: "jobs:"/);
  assert.throws(() => pullRequestPaths(workflow("on: pull_request", "\tpaths: [a]")), /on: uses tab indentation/);
  // Nor is a tab-indented `on:` or `name:` taken for the top-level key.
  assert.deepEqual(pullRequestPaths(workflow("\ton: pull_request")), { kind: "none" });
  assert.equal(workflowName(workflow("\tname: Tabbed", "name: Real")), "Real");
});

test("tabs outside on:, such as in a run script, are content", () => {
  const source = workflow("name: Release", "on:", "  pull_request:", "    paths: [src/**]", "jobs:", "  build:", "    steps:", "      - run: |", "          printf 'a\tb'", "          \techo tabbed");
  assert.equal(workflowName(source), "Release");
  assert.deepEqual(pullRequestPaths(source), { kind: "filtered", paths: ["src/**"] });
});

test("quotes inside a plain scalar do not hide a comment", () => {
  assert.deepEqual(
    pullRequestPaths(workflow("on:", "  pull_request:", "    paths:", "      - it's/** # sources", "      - \"a\\\"#b\" # escaped")),
    { kind: "filtered", paths: ["it's/**", "a\"#b"] },
  );
  assert.deepEqual(pullRequestPaths(workflow("on:", "  pull_request:", "    paths: [it's/**, 'x,y'] # flow")), { kind: "filtered", paths: ["it's/**", "x,y"] });
});

test("an alias resolves to the closest preceding anchor of its name", () => {
  const source = workflow(
    "on:",
    "  push:",
    "    paths: &paths [a/**]",
    "    branches: &paths [b/**]",
    "  pull_request:",
    "    paths: *paths",
    "  workflow_run:",
    "    workflows: &paths [c/**]",
  );
  assert.deepEqual(pullRequestPaths(source), { kind: "filtered", paths: ["b/**"] });
  assert.throws(
    () => pullRequestPaths(workflow("on:", "  pull_request:", "    paths: *later", "  push:", "    paths: &later [a]")),
    /alias \*later, which is not anchored earlier inside on:/,
  );
});

test("workflow names are unquoted and comments removed", () => {
  assert.equal(workflowName(workflow("name: Rust CI # main")), "Rust CI");
  assert.equal(workflowName(workflow("name: 'Docs: check'")), "Docs: check");
  assert.equal(workflowName(workflow("name: \"E2E\"")), "E2E");
  assert.equal(workflowName(workflow("jobs:", "  build:", "    name: Build")), undefined);
});

test("uses references are read from uses keys with their quotes removed", () => {
  const source = workflow(
    "# uses: 'a/commented@main'",
    "jobs:",
    "  call:",
    "    uses: \"a/reusable/.github/workflows/w.yml@v1\" # v1.2.0",
    "  build:",
    "    steps:",
    "      - uses: 'a/quoted@v2'",
    "      - uses: a/plain@v0.1'backup",
    "      - uses: 'it''s/escaped@v3'",
    "      - uses: \"a\\/escaped@v4\"",
    "      - 'uses': a/quoted-key@v5",
    "      - \"uses\": a/double-quoted-key@v6",
    "      - uses: ./.github/actions/local",
    "      - run: echo uses: a/text@main",
    "      - run: 'echo \"{uses: a/in-string@main}\"'",
    "      - run: |",
    "          uses: a/block-scalar@main",
    "          - uses: a/block-scalar-item@main",
    "        uses: a/after-block@v7",
    "      - { uses: 'a/flow@v8', with: { x: 1 } }",
    "    more: [{uses: a/flow-plain@v9}, {'uses': a/flow-quoted-key@v10}]",
  );
  assert.deepEqual(usesReferences(source), [
    { action: "a/reusable/.github/workflows/w.yml", ref: "v1" },
    { action: "a/quoted", ref: "v2" },
    { action: "a/plain", ref: "v0.1'backup" },
    { action: "it's/escaped", ref: "v3" },
    { action: "a/escaped", ref: "v4" },
    { action: "a/quoted-key", ref: "v5" },
    { action: "a/double-quoted-key", ref: "v6" },
    { action: "a/after-block", ref: "v7" },
    { action: "a/flow", ref: "v8" },
    { action: "a/flow-plain", ref: "v9" },
    { action: "a/flow-quoted-key", ref: "v10" },
  ]);
});

test("uses references follow quoted scalars and flow mappings across lines", () => {
  const source = workflow(
    "jobs:",
    "  build:",
    "    steps:",
    "      - run: 'echo",
    "          uses: a/in-string@main # not a comment",
    "          it''s done'",
    "      - { name: Automation, # a comment",
    "          uses: a/flow-across-lines@v1 }",
    "      - run: \"echo [x\"",
    "      - run: 'it''s {x'",
    "      - uses: a/after@v2",
  );
  assert.deepEqual(usesReferences(source), [
    { action: "a/flow-across-lines", ref: "v1" },
    { action: "a/after", ref: "v2" },
  ]);
});

test("a uses value the reader cannot decode is an error, not a skipped caller", () => {
  assert.throws(() => usesReferences(workflow("      - uses:", "          a/b@main")), /uses has no value on its line/);
  assert.throws(() => usesReferences(workflow("      - { uses: a/b@main,", "          name: x")), /a quoted scalar or flow collection is not closed: \{ uses: a\/b@main,/);
  assert.throws(() => usesReferences(workflow("      - uses: 'a/b@x' junk")), /uses has an unterminated quoted scalar/);
  assert.throws(() => usesReferences(workflow("      - uses: \"a/b@\\q\"")), /uses has a double-quoted scalar the reader cannot decode/);
  assert.throws(() => usesReferences(workflow("      - { uses: 'a/b@x' junk }")), /uses has text after its quoted scalar/);
});
