import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BEGIN_MARKER, END_MARKER, renderClippyContent, validateClippyContract } from "../src/clippy-contract.mjs";
import { CLIPPY_SYNC_BRANCH, syncClippyContractPull } from "../src/clippy-sync.mjs";
import { config as fixture } from "./fixture-config.mjs";

const contract = validateClippyContract({
  version: 1,
  crate: "aster_forge_db",
  entries: [{ path: "sea_orm::TransactionTrait::begin", reason: "use with_transaction", since: "0.1.0-alpha.6" }],
});
const config = { ...fixture, clippyContract: { path: "clippy.toml" } };
const ref = "refs/heads/master";
const head = () => "a".repeat(40);
const lock = (version) => `[[package]]\nname = "aster_forge_db"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
const synced = renderClippyContent(undefined, contract.entries);

function encoded(content, sha = "blob-sha") {
  return { type: "file", encoding: "base64", path: "clippy.toml", sha, content: Buffer.from(content).toString("base64") };
}

// Records every write; reads are answered from the given state.
function fakeClient({ pulls = [], branch = null, branchFile = null } = {}) {
  const calls = [];
  return {
    calls,
    owner: "AsterCommunity",
    getRepository: async () => ({ default_branch: "master" }),
    listOpenPullsByHead: async (owner, name) => {
      assert.equal(name, CLIPPY_SYNC_BRANCH);
      return pulls;
    },
    getBranchRef: async () => branch,
    createBranchRef: async (...args) => calls.push(["createBranchRef", ...args]),
    resetBranchRef: async (...args) => calls.push(["resetBranchRef", ...args]),
    getFile: async (path, refName) => {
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
  };
}

async function withRepo({ version, clippy }, body) {
  const workspace = await mkdtemp(join(tmpdir(), "aster-automation-sync-"));
  try {
    if (version) await writeFile(join(workspace, "Cargo.lock"), lock(version));
    if (clippy !== undefined) await writeFile(join(workspace, "clippy.toml"), clippy);
    await body(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

const run = (client, workspace, overrides = {}) =>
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
    assert.equal(put[1], "clippy.toml");
    assert.equal(put[2].content, synced);
    assert.equal(put[2].branch, CLIPPY_SYNC_BRANCH);
    assert.equal(put[2].sha, undefined, "a new file has no blob sha");
    assert.equal(pull[1].head, CLIPPY_SYNC_BRANCH);
    assert.equal(pull[1].base, "master");
    assert.match(pull[1].title, /aster_forge_db 0\.1\.0-alpha\.6/);
    assert.match(pull[1].body, /sea_orm::TransactionTrait::begin/);
  });
});

test("a leftover branch without an open pull request is reset before reuse", async () => {
  await withRepo({ version: "0.1.0-alpha.6", clippy: "too-many-lines-threshold = 1\n" }, async (workspace) => {
    const client = fakeClient({ branch: { ref: `refs/heads/${CLIPPY_SYNC_BRANCH}` }, branchFile: encoded("old", "old-sha") });
    await run(client, workspace);
    assert.deepEqual(client.calls[0], ["resetBranchRef", CLIPPY_SYNC_BRANCH, "a".repeat(40)]);
    assert.equal(client.calls[1][2].sha, "old-sha");
    assert.match(client.calls[1][2].content, /^too-many-lines-threshold = 1\n\ndisallowed-methods = \[/);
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
    assert.equal(put[2].sha, "branch-sha");
    assert.match(put[2].content, /product rule added on the PR branch/);
    assert.match(put[2].content, /sea_orm::TransactionTrait::begin/);
  });
});

test("an open pull request that is already current only refreshes its description", async () => {
  await withRepo({ version: "0.1.0-alpha.6" }, async (workspace) => {
    const client = fakeClient({ pulls: [{ number: 9 }], branchFile: encoded(synced) });
    assert.deepEqual(await run(client, workspace), { outcome: "clippy_sync_pull_current", pull: 9 });
    assert.deepEqual(client.calls.map((call) => call[0]), ["updatePull"]);
  });
});
