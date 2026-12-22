import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { findAiAttribution, renderReviewBody, runAiAttribution } from "../src/ai-attribution.ts";
import type { PullCommit, PullReview } from "../src/github-types.ts";
import { fakeClient } from "./fake-client.ts";
import { config } from "./fixture-config.ts";

function commit(sha: string, message: string): PullCommit {
  return { sha, commit: { message } };
}

function review(overrides: Partial<PullReview> = {}): PullReview {
  return { id: 1, state: "CHANGES_REQUESTED", body: "a gate review", user: { login: "aster-automation[bot]" }, ...overrides };
}

function pull(overrides: { labels?: { name: string }[] } = {}) {
  return { number: 517, head: { sha: "abc123def456" }, labels: overrides.labels ?? [] };
}

function client(recorder: { created: unknown[]; dismissed: string[] }, overrides: {
  commits?: PullCommit[];
  reviews?: PullReview[];
  labels?: { name: string }[];
} = {}) {
  return fakeClient({
    owner: "AsterCommunity",
    repo: "AsterDrive",
    // The gate never calls GraphQL; a call fails the scenario loudly.
    graphql: async (): Promise<unknown> => {
      throw new Error("unexpected graphql call");
    },
    getPull: async () => (overrides.labels ? pull({ labels: overrides.labels }) : pull()),
    listPullCommits: async () => overrides.commits ?? [],
    listPullReviews: async () => overrides.reviews ?? [],
    getAuthenticatedUser: async () => ({ login: "aster-automation[bot]" }),
    createPullReview: async (_number: number, body: unknown) => {
      recorder.created.push(body);
      return {};
    },
    dismissPullReview: async (_number: number, reviewId: number, message: string) => {
      recorder.dismissed.push(`${reviewId}: ${message}`);
      return {};
    },
  });
}

function recording(): { created: unknown[]; dismissed: string[] } {
  return { created: [], dismissed: [] };
}

const gateConfig = { ...config, aiAttribution: { policyPath: "ai-policy.md", optOutLabel: "Review: Ignore" } };

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ai-attribution-"));
  await writeFile(join(root, "ai-policy.md"), "Contributors remain responsible for every submitted change.");
  return root;
}

test("findAiAttribution flags an AI co-author trailer by name", () => {
  const findings = findAiAttribution([commit("a".repeat(40), "Fix the upload gate\n\nCo-Authored-By: Claude <noreply@anthropic.com>")]);
  assert.deepEqual(findings.map(({ lines }) => lines), [["Co-Authored-By: Claude <noreply@anthropic.com>"]]);
});

test("findAiAttribution flags a tool email and a generated-with footer", () => {
  const findings = findAiAttribution([commit("b".repeat(40), "Add tests\n\nGenerated with Claude Code\nCo-Authored-By: Copilot <1981276+Copilot@users.noreply.github.com>")]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.lines.length, 2);
});

test("findAiAttribution flags assisted-by and robot-emoji lines", () => {
  const findings = findAiAttribution([commit("c".repeat(40), "Docs\n\nAssisted-By: Cursor\nDocs polish 🤖")]);
  assert.equal(findings[0]?.lines.length, 2);
});

test("findAiAttribution keeps human co-authors and prose clean", () => {
  const findings = findAiAttribution([
    commit("d".repeat(40), "Pair work\n\nCo-Authored-By: AptS-1738 <1738@astercosm.com>"),
    commit("e".repeat(40), "Migrate the codex CLI docs to the new URL\n\nMentions gpt-4 pricing nowhere."),
  ]);
  assert.deepEqual(findings, []);
});

test("renderReviewBody lists commits and quotes the policy verbatim", () => {
  const policy = "Contributors remain responsible.";
  const body = renderReviewBody([{ sha: "abc123def4567890", lines: ["Generated with Claude Code"] }], policy);
  assert.ok(body.startsWith("<!-- aster-automation: ai-attribution -->"));
  assert.ok(body.includes("`abc123def456`"));
  assert.ok(body.includes("`Generated with Claude Code`"));
  assert.ok(body.includes(policy));
  assert.equal(body, renderReviewBody([{ sha: "abc123def4567890", lines: ["Generated with Claude Code"] }], policy));
});

test("runAiAttribution files one review for an offending head", async () => {
  const recorder = recording();
  const outcome = await runAiAttribution({
    client: client(recorder, { commits: [commit("a".repeat(40), "Fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>")] }),
    number: 517,
    config: gateConfig,
    workspace: await workspace(),
  });
  assert.equal(outcome.action, "requested_changes");
  assert.equal(outcome.findings, 1);
  assert.deepEqual(recorder.dismissed, []);
  const created = recorder.created?.[0] as { event: string; body: string };
  assert.equal(created.event, "REQUEST_CHANGES");
  assert.ok(created.body.includes("Contributors remain responsible for every submitted change."));
});

test("runAiAttribution is idempotent while the head stays offending", async () => {
  const body = renderReviewBody(
    [{ sha: "a".repeat(40), lines: ["Co-Authored-By: Claude <noreply@anthropic.com>"] }],
    "Contributors remain responsible for every submitted change.",
  );
  const recorder = recording();
  const outcome = await runAiAttribution({
    client: client(recorder, {
      commits: [commit("a".repeat(40), "Fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>")],
      reviews: [review({ id: 9, body })],
    }),
    number: 517,
    config: gateConfig,
    workspace: await workspace(),
  });
  assert.equal(outcome.action, "current");
  assert.deepEqual(recorder.created, []);
  assert.deepEqual(recorder.dismissed, []);
});

test("runAiAttribution dismisses its review once the head is clean", async () => {
  const recorder = recording();
  const outcome = await runAiAttribution({
    client: client(recorder, { commits: [commit("f".repeat(40), "Clean commit")], reviews: [review({ id: 9 })] }),
    number: 517,
    config: gateConfig,
    workspace: await workspace(),
  });
  assert.equal(outcome.action, "dismissed");
  assert.deepEqual(recorder.dismissed, ["9: The current head no longer carries AI attribution; dismissing this review."]);
  assert.deepEqual(recorder.created, []);
});

test("runAiAttribution reports clean without an earlier review", async () => {
  const outcome = await runAiAttribution({
    client: client(recording(), { commits: [commit("f".repeat(40), "Clean commit")] }),
    number: 517,
    config: gateConfig,
    workspace: await workspace(),
  });
  assert.equal(outcome.action, "clean");
  assert.equal(outcome.optedOut, false);
});

test("runAiAttribution refiles when the offending commits change", async () => {
  const recorder = recording();
  const outcome = await runAiAttribution({
    client: client(recorder, {
      commits: [commit("b".repeat(40), "More\n\nGenerated with Claude Code")],
      reviews: [review({ id: 9, body: "an older gate review" })],
    }),
    number: 517,
    config: gateConfig,
    workspace: await workspace(),
  });
  assert.equal(outcome.action, "requested_changes");
  assert.deepEqual(recorder.dismissed, ["9: Superseded by an updated review for the current head."]);
  assert.equal(recorder.created.length, 1);
});

test("runAiAttribution dismisses its review when the pull request opts out", async () => {
  const recorder = recording();
  const outcome = await runAiAttribution({
    client: client(recorder, {
      commits: [commit("a".repeat(40), "Fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>")],
      reviews: [review({ id: 9 })],
      labels: [{ name: "Review: Ignore" }],
    }),
    number: 517,
    config: gateConfig,
    workspace: await workspace(),
  });
  assert.equal(outcome.action, "dismissed");
  assert.equal(outcome.optedOut, true);
  assert.deepEqual(recorder.created, []);
});

test("runAiAttribution never touches another reviewer's request", async () => {
  const recorder = recording();
  const outcome = await runAiAttribution({
    client: client(recorder, {
      commits: [commit("f".repeat(40), "Clean commit")],
      reviews: [review({ id: 12, user: { login: "AptS-1547" } })],
    }),
    number: 517,
    config: gateConfig,
    workspace: await workspace(),
  });
  assert.equal(outcome.action, "clean");
  assert.deepEqual(recorder.dismissed, []);
});

test("runAiAttribution throws without the configuration section", async () => {
  const { aiAttribution: _unused, ...withoutGate } = config;
  await assert.rejects(
    async () => runAiAttribution({ client: client(recording()), number: 517, config: withoutGate, workspace: await workspace() }),
    /aiAttribution configuration section/,
  );
});

test("runAiAttribution throws when the policy file is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "ai-attribution-"));
  await assert.rejects(
    async () => runAiAttribution({ client: client(recording()), number: 517, config: gateConfig, workspace: root }),
    (error: Error) => error.message.includes("ENOENT"),
  );
});
