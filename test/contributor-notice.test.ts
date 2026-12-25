import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { NOTICE_MARKER, renderNoticeBody, runContributorNotice } from "../src/contributor-notice.ts";
import type { IssueComment } from "../src/github-types.ts";
import { fakeClient } from "./fake-client.ts";
import { config } from "./fixture-config.ts";

const NOTICE = "# Before you continue\n\nThis project is maintained on a best-effort basis.\n";

const noticeConfig = { ...config, contributorNotice: { noticePath: "contributor-notice.md" } };

function comment(overrides: Partial<IssueComment> = {}): IssueComment {
  return { id: 1, body: renderNoticeBody(NOTICE), user: { login: "aster-automation[bot]" }, ...overrides };
}

function recording(): { created: string[]; updated: { id: number; body: string }[] } {
  return { created: [], updated: [] };
}

async function workspace(notice: string = NOTICE): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "contributor-notice-"));
  await writeFile(join(root, "contributor-notice.md"), notice);
  return root;
}

function client(recorder: ReturnType<typeof recording>, comments: IssueComment[] = []) {
  return fakeClient({
    owner: "AsterCommunity",
    repo: "AsterDrive",
    // The notice never calls GraphQL; a call fails the scenario loudly.
    graphql: async (): Promise<unknown> => {
      throw new Error("unexpected graphql call");
    },
    getPull: async () => ({ number: 517, head: { sha: "abc123def456" }, labels: [] }),
    listIssueComments: async () => comments,
    createIssueComment: async (_number: number, body: string) => {
      recorder.created.push(body);
      return {};
    },
    updateIssueComment: async (id: number, body: string) => {
      recorder.updated.push({ id, body });
      return {};
    },
  });
}

test("renderNoticeBody starts with the marker and quotes the notice verbatim", () => {
  const body = renderNoticeBody(NOTICE);
  assert.ok(body.startsWith(`${NOTICE_MARKER}\n\n`));
  assert.ok(body.includes("# Before you continue"));
  assert.ok(body.endsWith("This project is maintained on a best-effort basis."));
  assert.equal(body, renderNoticeBody(NOTICE));
});

test("runContributorNotice posts the notice on a fresh pull request", async () => {
  const recorder = recording();
  const outcome = await runContributorNotice({
    client: client(recorder),
    number: 517,
    config: noticeConfig,
    workspace: await workspace(),
  });
  assert.equal(outcome.outcome, "contributor_notice");
  assert.equal(outcome.action, "posted");
  assert.equal(outcome.pull, 517);
  assert.equal(outcome.sha, "abc123def456");
  assert.deepEqual(recorder.updated, []);
  assert.deepEqual(recorder.created, [renderNoticeBody(NOTICE)]);
});

test("runContributorNotice leaves its current comment untouched", async () => {
  const recorder = recording();
  const outcome = await runContributorNotice({
    client: client(recorder, [comment({ id: 7 })]),
    number: 517,
    config: noticeConfig,
    workspace: await workspace(),
  });
  assert.equal(outcome.action, "current");
  assert.deepEqual(recorder.created, []);
  assert.deepEqual(recorder.updated, []);
});

test("runContributorNotice updates its comment in place when the notice changes", async () => {
  const recorder = recording();
  const changed = "# Status\n\nReview is paused until the next release.\n";
  const outcome = await runContributorNotice({
    client: client(recorder, [comment({ id: 7, body: renderNoticeBody("old notice") })]),
    number: 517,
    config: noticeConfig,
    workspace: await workspace(changed),
  });
  assert.equal(outcome.action, "updated");
  assert.deepEqual(recorder.created, []);
  assert.deepEqual(recorder.updated, [{ id: 7, body: renderNoticeBody(changed) }]);
});

test("runContributorNotice never treats a person's comment as its own", async () => {
  const recorder = recording();
  const outcome = await runContributorNotice({
    client: client(recorder, [comment({ id: 9, user: { login: "AptS-1547" } })]),
    number: 517,
    config: noticeConfig,
    workspace: await workspace(),
  });
  assert.equal(outcome.action, "posted");
  assert.deepEqual(recorder.updated, []);
  assert.equal(recorder.created.length, 1);
});

test("runContributorNotice requires the marker at the start of a bot comment", async () => {
  const recorder = recording();
  const outcome = await runContributorNotice({
    client: client(recorder, [comment({ id: 11, body: `Quoted:\n${NOTICE_MARKER}` })]),
    number: 517,
    config: noticeConfig,
    workspace: await workspace(),
  });
  assert.equal(outcome.action, "posted");
  assert.deepEqual(recorder.updated, []);
  assert.equal(recorder.created.length, 1);
});

test("runContributorNotice updates the oldest of its marker comments", async () => {
  const recorder = recording();
  const outcome = await runContributorNotice({
    client: client(recorder, [comment({ id: 12, body: renderNoticeBody("newer") }), comment({ id: 5, body: renderNoticeBody("older") })]),
    number: 517,
    config: noticeConfig,
    workspace: await workspace(),
  });
  assert.equal(outcome.action, "updated");
  assert.deepEqual(recorder.updated, [{ id: 5, body: renderNoticeBody(NOTICE) }]);
});

test("runContributorNotice throws without the configuration section", async () => {
  const { contributorNotice: _unused, ...withoutNotice } = config;
  await assert.rejects(
    async () => runContributorNotice({ client: client(recording()), number: 517, config: withoutNotice, workspace: await workspace() }),
    /contributorNotice configuration section/,
  );
});

test("runContributorNotice throws when the notice file is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "contributor-notice-"));
  await assert.rejects(
    async () => runContributorNotice({ client: client(recording()), number: 517, config: noticeConfig, workspace: root }),
    (error: Error) => error.message.includes("ENOENT"),
  );
});

test("runContributorNotice throws when the notice file is empty", async () => {
  await assert.rejects(
    async () => runContributorNotice({ client: client(recording()), number: 517, config: noticeConfig, workspace: await workspace(" \n\t") }),
    /contributor-notice\.md is empty/,
  );
});

test("runContributorNotice throws when the notice file exceeds the comment budget", async () => {
  await assert.rejects(
    async () => runContributorNotice({ client: client(recording()), number: 517, config: noticeConfig, workspace: await workspace("x".repeat(50_001)) }),
    /too large to post as a comment/,
  );
});
