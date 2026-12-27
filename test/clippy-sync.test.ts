import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BEGIN_MARKER, END_MARKER, renderClippyContent, validateClippyContract } from "../src/clippy-contract.ts";
import { CLIPPY_SYNC_BRANCH, syncClippyContractPull } from "../src/clippy-sync.ts";
import type { ClippySyncClient, ClippySyncOptions } from "../src/clippy-sync.ts";
import type { ContentFile, PullReference, PullRequestRequest, PutFileRequest } from "../src/github-types.ts";
import { defined } from "./support.ts";
import { config as fixture } from "./fixture-config.ts";

const contract = validateClippyContract({
  version: 1,
  crate: "aster_forge_db",
  entries: [{ path: "sea_orm::TransactionTrait::begin", reason: "use with_transaction", since: "0.1.0-alpha.6" }],
});
const config = { ...fixture, clippyContract: { path: "clippy.toml" } };
const ref = "refs/heads/master";
const head = () => "a".repeat(40);
const lock = (version: string): string => `[[package]]\nname = "aster_forge_db"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n\n[[package]]\nname = "sea-orm"\nversion = "9.9.9"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
const synced = defined(renderClippyContent(undefined, contract.entries));

function encoded(content: string, sha = "blob-sha"): ContentFile {
  return { type: "file", encoding: "base64", path: "clippy.toml", sha, content: Buffer.from(content).toString("base64") };
}

// One recorded write: the operation name followed by its arguments.
type Call =
  | ["createBranchRef" | "resetBranchRef", string, string]
  | ["putFile", string, PutFileRequest]
  | ["createPull", PullRequestRequest]
  | ["updatePull", number, PullRequestRequest]
  | ["createIssueComment", number, string];

// The body of a recorded `putFile` call, failing the test for any other call.
function putFileBody(call: Call | undefined): PutFileRequest {
  if (call?.[0] !== "putFile") throw new assert.AssertionError({ message: "expected a putFile call", actual: call });
  return call[2];
}

// The body of a recorded `createPull` call, failing the test for any other call.
function createPullBody(call: Call | undefined): PullRequestRequest {
  if (call?.[0] !== "createPull") throw new assert.AssertionError({ message: "expected a createPull call", actual: call });
  return call[1];
}

// Records every write; reads are answered from the given state.
function fakeClient({ pulls = [], branch = null, branchFile = null }: { pulls?: PullReference[]; branch?: unknown; branchFile?: ContentFile | null } = {}) {
  const calls: Call[] = [];
  return {
    calls,
    owner: "AsterCommunity",
    getRepository: async () => ({ default_branch: "master" }),
    listOpenPullsByHead: async (_owner, name) => {
      assert.equal(name, CLIPPY_SYNC_BRANCH);
      return pulls;
    },
    getBranchRef: async () => branch,
    createBranchRef: async (...args) => calls.push(["createBranchRef", ...args]),
    resetBranchRef: async (...args) => calls.push(["resetBranchRef", ...args]),
    getFile: async (_path, refName) => {
      assert.equal(refName, CLIPPY_SYNC_BRANCH);
      return branchFile;
    },
    putFile: async (path, body) => calls.push(["putFile", path, { ...body, content: Buffer.from(body.content, "base64").toString() }]),
    createPull: async (body) => {
      calls.push(["createPull", body]);
      return { number: 7 };
    },
    updatePull: async (...args) => calls.push(["updatePull", ...args]),
    createIssueComment: async (...args) => calls.push(["createIssueComment", ...args]),
  } satisfies ClippySyncClient & { calls: Call[] };
}

async function withRepo({ version, clippy }: { version?: string; clippy?: string | undefined }, body: (workspace: string) => Promise<void>): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), "aster-automation-sync-"));
  try {
    if (version) await writeFile(join(workspace, "Cargo.lock"), lock(version));
    if (clippy !== undefined) await writeFile(join(workspace, "clippy.toml"), clippy);
    await body(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

const run = (client: ClippySyncClient, workspace: string, overrides: Partial<ClippySyncOptions> = {}) =>
  syncClippyContractPull({ client, workspace, config, ref, contract, head, ...overrides });

test("an unconfigured repository is left alone", async () => {
  const client = fakeClient();
  assert.deepEqual(await syncClippyContractPull({ client, workspace: "/nonexistent", config: fixture, ref, contract }), { outcome: "clippy_contract_not_configured" });
  assert.deepEqual(client.calls, []);
});

test("it refuses to plan from anything but the default branch", async () => {
  await withRepo({ version: "0.1.0-alpha.6" }, async (workspace) => {
    await assert.rejects(run(fakeClient(), workspace, { ref: "refs/heads/feature" }), /must run on the default branch master/);
  });
});

test("an in-sync repository writes nothing", async () => {
  await withRepo({ version: "0.1.0-alpha.6", clippy: synced }, async (workspace) => {
    const client = fakeClient();
    assert.equal((await run(client, workspace)).outcome, "clippy_contract_in_sync");
    assert.deepEqual(client.calls, []);
  });
});

test("a stale sync pull request is closed once the default branch is in sync", async () => {
  await withRepo({ version: "0.1.0-alpha.6", clippy: synced }, async (workspace) => {
    const client = fakeClient({ pulls: [{ number: 5 }] });
    assert.deepEqual(await run(client, workspace), { outcome: "closed_stale_clippy_sync_pull", pull: 5 });
    assert.deepEqual(client.calls.map((call) => call[0]), ["createIssueComment", "updatePull"]);
    assert.deepEqual(client.calls[1], ["updatePull", 5, { state: "closed" }]);
  });
});

test("drift opens a pull request from the checked-out commit", async () => {
  await withRepo({ version: "0.1.0-alpha.6" }, async (workspace) => {
    const client = fakeClient();
    assert.deepEqual(await run(client, workspace), { outcome: "opened_clippy_sync_pull", pull: 7 });
    const [create, put, pull] = client.calls;
    assert.deepEqual(create, ["createBranchRef", CLIPPY_SYNC_BRANCH, "a".repeat(40)]);
    assert.equal(defined(put)[1], "clippy.toml");
    assert.equal(putFileBody(put).content, synced);
    assert.equal(putFileBody(put).branch, CLIPPY_SYNC_BRANCH);
    assert.equal(putFileBody(put).sha, undefined, "a new file has no blob sha");
    assert.equal(createPullBody(pull).head, CLIPPY_SYNC_BRANCH);
    assert.equal(createPullBody(pull).base, "master");
    assert.match(defined(createPullBody(pull).title), /aster_forge_db 0\.1\.0-alpha\.6/);
    assert.match(defined(createPullBody(pull).body), /sea_orm::TransactionTrait::begin/);
  });
});

test("a leftover branch without an open pull request is reset before reuse", async () => {
  await withRepo({ version: "0.1.0-alpha.6", clippy: "too-many-lines-threshold = 1\n" }, async (workspace) => {
    const client = fakeClient({ branch: { ref: `refs/heads/${CLIPPY_SYNC_BRANCH}` }, branchFile: encoded("old", "old-sha") });
    await run(client, workspace);
    assert.deepEqual(client.calls[0], ["resetBranchRef", CLIPPY_SYNC_BRANCH, "a".repeat(40)]);
    assert.equal(putFileBody(client.calls[1]).sha, "old-sha");
    assert.match(putFileBody(client.calls[1]).content, /^too-many-lines-threshold = 1\n\ndisallowed-methods = \[/);
  });
});

test("an open pull request moves forward from its own branch content and is never reset", async () => {
  const pushedByMaintainer = [
    "disallowed-methods = [",
    `  ${BEGIN_MARKER}`,
    `  ${END_MARKER}`,
    "  { path = \"std::env::set_var\", reason = \"product rule added on the PR branch\" },",
    "]",
    "",
  ].join("\n");
  await withRepo({ version: "0.1.0-alpha.6" }, async (workspace) => {
    const client = fakeClient({ pulls: [{ number: 9 }], branch: { ref: "x" }, branchFile: encoded(pushedByMaintainer, "branch-sha") });
    assert.deepEqual(await run(client, workspace), { outcome: "updated_clippy_sync_pull", pull: 9 });
    assert.ok(!client.calls.some(([name]) => name === "resetBranchRef" || name === "createBranchRef"));
    const put = client.calls.find(([name]) => name === "putFile");
    assert.equal(putFileBody(put).sha, "branch-sha");
    assert.match(putFileBody(put).content, /product rule added on the PR branch/);
    assert.match(putFileBody(put).content, /sea_orm::TransactionTrait::begin/);
  });
});

test("an open pull request that is already current only refreshes its description", async () => {
  await withRepo({ version: "0.1.0-alpha.6" }, async (workspace) => {
    const client = fakeClient({ pulls: [{ number: 9 }], branchFile: encoded(synced) });
    assert.deepEqual(await run(client, workspace), { outcome: "clippy_sync_pull_current", pull: 9 });
    assert.deepEqual(client.calls.map((call) => call[0]), ["updatePull"]);
  });
});

test("a git-pinned copy syncs every entry and is described as a git dependency", async () => {
  await withRepo({}, async (workspace) => {
    await writeFile(join(workspace, "Cargo.lock"), "[[package]]\nname = \"aster_forge_db\"\nversion = \"0.1.0-alpha.1\"\nsource = \"git+https://github.com/AsterCommunity/AsterForge?rev=abc#abc\"\n\n[[package]]\nname = \"sea-orm\"\nversion = \"9.9.9\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n");
    const client = fakeClient();
    assert.deepEqual(await run(client, workspace), { outcome: "opened_clippy_sync_pull", pull: 7 });
    const pull = client.calls.find(([name]) => name === "createPull");
    assert.equal(createPullBody(pull).title, "chore(lints): sync AsterForge clippy contract");
    const body = defined(createPullBody(pull).body);
    assert.match(body, /for the `aster_forge_db` git dependency/);
    assert.match(body, /`sea_orm::TransactionTrait::begin`/);
  });
});

test("entries whose root crate is absent are omitted and reported in the pull request body (#50)", async () => {
  const withClock = validateClippyContract({
    version: 1,
    crate: "aster_forge_db",
    entries: [
      { path: "chrono::Utc::now", reason: "read time through aster_forge_db::clock::Clock", since: "0.1.0-alpha.6", crate: "aster_forge_utils" },
      { path: "std::time::SystemTime::now", reason: "read time through aster_forge_db::clock::Clock", since: "0.1.0-alpha.6", crate: "aster_forge_utils" },
    ],
  });
  // The repository locks aster_forge_utils but has no chrono package.
  const noChrono = "[[package]]\nname = \"aster_forge_utils\"\nversion = \"0.1.0-alpha.6\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n";
  await withRepo({ clippy: undefined }, async (workspace) => {
    await writeFile(join(workspace, "Cargo.lock"), noChrono);
    const client = fakeClient();
    assert.deepEqual(await run(client, workspace, { contract: withClock }), { outcome: "opened_clippy_sync_pull", pull: 7 });
    const pull = client.calls.find(([name]) => name === "createPull");
    const content = putFileBody(client.calls.find(([name]) => name === "putFile")).content;
    assert.match(content, /std::time::SystemTime::now/);
    assert.doesNotMatch(content, /chrono::Utc::now/);
    const body = defined(createPullBody(pull).body);
    assert.match(body, /Omitted because their root crate is not in this repository's `Cargo\.lock`:\n\n- `chrono::Utc::now` — /);
    assert.match(body, /- `std::time::SystemTime::now` — /);
  });
  await withRepo({ clippy: undefined }, async (workspace) => {
    await writeFile(join(workspace, "Cargo.lock"), `${noChrono}\n[[package]]\nname = "chrono"\nversion = "0.4.46"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`);
    const client = fakeClient();
    await run(client, workspace, { contract: withClock });
    const pull = client.calls.find(([name]) => name === "createPull");
    const body = defined(createPullBody(pull).body);
    assert.match(body, /chrono::Utc::now/);
    assert.doesNotMatch(body, /Omitted because their root crate/);
  });
});
