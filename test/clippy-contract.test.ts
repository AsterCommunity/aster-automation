import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  BEGIN_MARKER,
  END_MARKER,
  compareVersions,
  loadClippyContract,
  lockedVersions,
  planClippyContract,
  readLockfile,
  requiredEntries,
  validateClippyContract,
  validateClippyContractFile,
} from "../src/clippy-contract.ts";
import { parseToml } from "../src/cargo-manifest.ts";
import { validateConfig } from "../src/config.ts";
import { property } from "../src/decode.ts";
import { config } from "./fixture-config.ts";
import { defined, item } from "./support.ts";

const contract = validateClippyContract({
  version: 1,
  crate: "aster_forge_db",
  entries: [
    { path: "sea_orm::TransactionTrait::begin", reason: "use aster_forge_db::transaction::with_transaction", since: "0.1.0-alpha.6" },
    { path: "sea_orm::DbErr::sql_err", reason: "a \"quoted\" reason with a \\ backslash", since: "0.1.0-alpha.7" },
  ],
});

function lock(...versions: string[]): string {
  return `version = 4\n\n${versions.map((version) => `[[package]]\nname = "aster_forge_db"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`).join("\n")}\n[[package]]\nname = "sea-orm"\nversion = "9.9.9"\n`;
}

async function workspace({ lockVersions, clippy }: { lockVersions?: string[]; clippy?: string }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "aster-automation-clippy-"));
  if (lockVersions) await writeFile(join(root, "Cargo.lock"), lock(...lockVersions));
  if (clippy !== undefined) await writeFile(join(root, "clippy.toml"), clippy);
  return root;
}

async function withWorkspace(options: Parameters<typeof workspace>[0], body: (root: string) => Promise<void>): Promise<void> {
  const root = await workspace(options);
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function sync(root: string): Promise<string> {
  const plan = await planClippyContract({ workspace: root, contract });
  await writeFile(join(root, "clippy.toml"), defined(plan.content));
  return readFile(join(root, "clippy.toml"), "utf8");
}

test("versions follow semantic precedence including pre-releases", () => {
  const ordered = ["0.1.0-alpha.2", "0.1.0-alpha.10", "0.1.0-beta", "0.1.0-beta.1", "0.1.0", "0.1.1", "1.0.0"];
  for (let index = 1; index < ordered.length; index += 1) {
    assert.equal(compareVersions(item(ordered, index - 1), item(ordered, index)), -1, `${ordered[index - 1]} < ${ordered[index]}`);
    assert.equal(compareVersions(item(ordered, index), item(ordered, index - 1)), 1);
  }
  assert.equal(compareVersions("0.1.0-alpha.6", "0.1.0-alpha.6+build"), 0);
  assert.throws(() => compareVersions("0.1", "0.1.0"), /invalid version/);
});

test("the contract follows the oldest locked copy of the crate", () => {
  assert.deepEqual(lockedVersions(readLockfile(lock("0.1.0-alpha.7", "0.1.0-alpha.5")).get("aster_forge_db") ?? []), ["0.1.0-alpha.5", "0.1.0-alpha.7"]);
  assert.equal(readLockfile(lock()).get("aster_forge_db"), undefined);
  assert.deepEqual(requiredEntries(contract, undefined), []);
  assert.deepEqual(requiredEntries(contract, "0.1.0-alpha.5"), []);
  assert.deepEqual(requiredEntries(contract, "0.1.0-alpha.6").map((entry) => entry.path), ["sea_orm::TransactionTrait::begin"]);
  assert.equal(requiredEntries(contract, "0.1.0").length, 2);
});

test("the crate's own workspace requires every entry regardless of its lagging locked version", async () => {
  const root = await mkdtemp(join(tmpdir(), "aster-automation-clippy-"));
  try {
    await writeFile(join(root, "Cargo.lock"), "[[package]]\nname = \"aster_forge_db\"\nversion = \"0.1.0-alpha.1\"\ndependencies = [\n \"sea-orm\",\n]\n");
    await assert.rejects(validateClippyContractFile({ workspace: root, contract }), /aster_forge_db workspace member, 2 required entries/);
    const content = await sync(root);
    assert.match(content, /sea_orm::DbErr::sql_err/);
    assert.equal((await validateClippyContractFile({ workspace: root, contract })).version, "local");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a repository on a release without replacements needs no clippy.toml", async () => {
  await withWorkspace({ lockVersions: ["0.1.0-alpha.5"] }, async (root) => {
    const result = await validateClippyContractFile({ workspace: root, contract });
    assert.deepEqual(result, { outcome: "validated_clippy_contract", crate: "aster_forge_db", version: "0.1.0-alpha.5", required: 0 });
  });
  await withWorkspace({}, async (root) => {
    assert.equal((await validateClippyContractFile({ workspace: root, contract })).version, null);
  });
});

test("upgrading the crate requires syncing, and sync creates a valid block", async () => {
  await withWorkspace({ lockVersions: ["0.1.0-alpha.6"] }, async (root) => {
    await assert.rejects(validateClippyContractFile({ workspace: root, contract }), /out of sync \(aster_forge_db 0\.1\.0-alpha\.6, 1 required entries\)/);
    const content = await sync(root);
    assert.equal(content, [
      "disallowed-methods = [",
      `  ${BEGIN_MARKER}`,
      "  { path = \"sea_orm::TransactionTrait::begin\", reason = \"use aster_forge_db::transaction::with_transaction\" },",
      `  ${END_MARKER}`,
      "]",
      "",
    ].join("\n"));
    assert.equal((await validateClippyContractFile({ workspace: root, contract })).required, 1);
  });
});

test("sync preserves repository-owned entries and settings and escapes reasons", async () => {
  const owned = [
    "# product lints",
    "too-many-arguments-threshold = 9",
    "",
    "disallowed-methods = [",
    "  { path = \"std::env::set_var\", reason = \"product rule\" },",
    "]",
    "",
  ].join("\n");
  await withWorkspace({ lockVersions: ["0.1.0-alpha.7"], clippy: owned }, async (root) => {
    const content = await sync(root);
    const lines = content.split("\n");
    assert.equal(lines[0], "# product lints");
    assert.equal(lines[1], "too-many-arguments-threshold = 9");
    assert.ok(lines.includes("  { path = \"std::env::set_var\", reason = \"product rule\" },"));
    assert.ok(lines.includes("  { path = \"sea_orm::DbErr::sql_err\", reason = \"a \\\"quoted\\\" reason with a \\\\ backslash\" },"));
    assert.ok(lines.indexOf(`  ${END_MARKER}`) < lines.indexOf("  { path = \"std::env::set_var\", reason = \"product rule\" },"));
    // Idempotent.
    assert.equal(await sync(root), content);
  });
});

test("drift inside the managed block is rejected and repaired by sync", async () => {
  await withWorkspace({ lockVersions: ["0.1.0-alpha.6"] }, async (root) => {
    const content = await sync(root);
    await writeFile(join(root, "clippy.toml"), content.replace("with_transaction\"", "edited by hand\""));
    await assert.rejects(validateClippyContractFile({ workspace: root, contract }), /out of sync/);
    assert.equal(await sync(root), content);
  });
});

test("downgrading keeps the markers and drops entries the release cannot replace", async () => {
  await withWorkspace({ lockVersions: ["0.1.0-alpha.7"] }, async (root) => {
    await sync(root);
    await writeFile(join(root, "Cargo.lock"), lock("0.1.0-alpha.5"));
    const content = await sync(root);
    assert.equal(content, ["disallowed-methods = [", `  ${BEGIN_MARKER}`, `  ${END_MARKER}`, "]", ""].join("\n"));
  });
});

test("quoted keys are the same array, never a duplicate", async () => {
  for (const key of ["\"disallowed-methods\"", "'disallowed-methods'"]) {
    await withWorkspace({ lockVersions: ["0.1.0-alpha.6"], clippy: `${key} = [\n]\n` }, async (root) => {
      const content = await sync(root);
      assert.equal(content.split("\n")[0], `${key} = [`);
      assert.equal((content.match(/disallowed-methods/g) || []).length, 1, content);
    });
    await withWorkspace({ lockVersions: ["0.1.0-alpha.6"], clippy: `${key} = [\n]\ndisallowed-methods = [\n]\n` }, async (root) => {
      await assert.rejects(planClippyContract({ workspace: root, contract }), /clippy\.toml is not valid TOML at line 3/);
    });
  }
});

test("CRLF files keep their line endings", async () => {
  await withWorkspace({ lockVersions: ["0.1.0-alpha.6"], clippy: "disallowed-methods = [\r\n]\r\n" }, async (root) => {
    const content = await sync(root);
    assert.ok(content.includes(`${BEGIN_MARKER}\r\n`));
    assert.ok(!/[^\r]\n/.test(content));
  });
});

test("malformed layouts are rejected instead of producing duplicate keys", async () => {
  const cases: [string, RegExp][] = [
    ["disallowed-methods = [{ path = \"a::b\" }]\n", /multi-line array/],
    ["disallowed-methods = [\n]\ndisallowed-methods = [\n]\n", /^Error: clippy\.toml is not valid TOML at line 3, column 1: /],
    ["disallowed-methods = \"a::b\"\n", /disallowed-methods must be an array/],
    [`disallowed-methods = [\n  ${BEGIN_MARKER}\n]\n`, /unterminated/],
    [`  ${BEGIN_MARKER}\n  ${END_MARKER}\ndisallowed-methods = [\n]\n`, /inside the disallowed-methods array/],
    ["disallowed-methods = [\n  { path = \"a::b\", reason = \"x\" }]\n", /close with/],
    ["disallowed-methods = [\n  { path = \"a::b\" },\n", /^Error: clippy\.toml is not valid TOML at line 3/],
  ];
  for (const [clippy, error] of cases) {
    await withWorkspace({ lockVersions: ["0.1.0-alpha.6"], clippy }, async (root) => {
      await assert.rejects(planClippyContract({ workspace: root, contract }), error, clippy);
    });
  }
});

test("an array line TOML does not read as the top-level key is never edited", async () => {
  const cases: [string, RegExp][] = [
    // Inside a multi-line string.
    ["notes = '''\ndisallowed-methods = [\n]\n'''\n", /line that TOML does not read as the top-level key/],
    // In a table: clippy reads only the top-level key.
    ["[other]\ndisallowed-methods = [\n]\n", /line that TOML does not read as the top-level key/],
    // Beside the real key.
    ["disallowed-methods = [\n]\nnotes = \"\"\"\ndisallowed-methods = [\n\"\"\"\n", /line that TOML does not read as the top-level key/],
    // The only matching line is in a string, beside a single-line top-level
    // array whose entries are already the required ones.
    ["disallowed-methods = [{ path = \"sea_orm::TransactionTrait::begin\", reason = \"x\" }]\nnotes = \"\"\"\ndisallowed-methods = [\n]\n\"\"\"\n", /the managed block would not be read as entries of the top-level disallowed-methods array/],
    // Appending the key at the end would put it in the table.
    ["[other]\nx = 1\n", /cannot be synchronized safely: the managed block would not be read as entries of the top-level disallowed-methods array/],
  ];
  for (const [clippy, error] of cases) {
    await withWorkspace({ lockVersions: ["0.1.0-alpha.6"], clippy }, async (root) => {
      await assert.rejects(planClippyContract({ workspace: root, contract }), error, clippy);
    });
  }
});

test("the synchronized file reads back as the owned entries plus the managed block", async () => {
  const owned = [
    "too-many-arguments-threshold = 9",
    "notes = '''",
    "not = [ a table",
    "'''",
    "\"disallowed-methods\" = [ # owned first",
    "  { path = \"std::env::set_var\", reason = \"product rule\" },",
    "]",
    "",
  ].join("\n");
  await withWorkspace({ lockVersions: ["0.1.0-alpha.7"], clippy: owned }, async (root) => {
    const parsed = parseToml(await sync(root), "clippy.toml");
    assert.equal(parsed["too-many-arguments-threshold"], 9n);
    assert.equal(parsed["notes"], "not = [ a table\n");
    assert.deepEqual(JSON.parse(JSON.stringify(parsed["disallowed-methods"])), [
      ...contract.entries.map(({ path, reason }) => ({ path, reason })),
      { path: "std::env::set_var", reason: "product rule" },
    ]);
    // A second sync reads the block back and changes nothing.
    const plan = await planClippyContract({ workspace: root, contract });
    assert.equal(plan.inSync, true);
  });
});

test("the shipped contract is valid and sorted by introduction", async () => {
  const shipped = await loadClippyContract();
  assert.equal(shipped.crate, "aster_forge_db");
  assert.ok(shipped.entries.length > 0);
  assert.throws(() => validateClippyContract({ ...shipped, entries: [...shipped.entries, item(shipped.entries, 0)] }), /twice/);
  assert.throws(() => validateClippyContract({ ...shipped, entries: [{ path: "begin", reason: "x", since: "0.1.0" }] }), /not a Rust path/);
});

test("configuration accepts an opt-in repository-relative clippy contract path", () => {
  assert.equal(validateConfig({ ...config, clippyContract: { path: "clippy.toml" } }).clippyContract?.path, "clippy.toml");
  assert.throws(() => validateConfig({ ...config, clippyContract: { path: "../x/clippy.toml" } }), /repository-relative/);
  assert.throws(() => validateConfig({ ...config, clippyContract: { path: "/etc/clippy.toml" } }), /repository-relative/);
  assert.throws(() => validateConfig({ ...config, clippyContract: [] }), /must be an object/);
});

test("the CLI checks and syncs a repository", async () => {
  await withWorkspace({ lockVersions: ["0.1.0-alpha.5"] }, async (root) => {
    const run = (command: string): unknown => JSON.parse(execFileSync(process.execPath, ["scripts/clippy-contract.ts", command, root]).toString());
    assert.equal(property(run("check"), "required"), 0);
    assert.equal(property(run("sync"), "outcome"), "clippy_contract_unchanged");
  });
});
