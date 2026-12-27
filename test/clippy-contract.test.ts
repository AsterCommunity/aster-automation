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
  contractGates,
  loadClippyContract,
  lockedVersions,
  planClippyContract,
  readLockfile,
  requiredEntries,
  rootCrate,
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
  const required = (...versions: string[]) => requiredEntries(contract, contractGates(contract, readLockfile(lock(...versions)))).map((entry) => entry.path);
  assert.deepEqual(required(), []);
  assert.deepEqual(required("0.1.0-alpha.5"), []);
  assert.deepEqual(required("0.1.0-alpha.6"), ["sea_orm::TransactionTrait::begin"]);
  assert.deepEqual(required("0.1.0-alpha.7", "0.1.0-alpha.6"), ["sea_orm::TransactionTrait::begin"]);
  assert.equal(required("0.1.0").length, 2);
});

const GIT_REV = "6d70c5879468f1264ead05f5c4d2f2a7538ad4f8";

function gitLock(...versions: string[]): string {
  return `version = 4\n\n${versions.map((version) => `[[package]]\nname = "aster_forge_db"\nversion = "${version}"\nsource = "git+https://github.com/AsterCommunity/AsterForge?rev=${GIT_REV}#${GIT_REV}"\n`).join("\n")}\n[[package]]\nname = "sea-orm"\nversion = "9.9.9"\n`;
}

test("a git-pinned gate crate is a source checkout and carries every entry", async () => {
  // Its manifest version can lag the release that added the replacement, as
  // AsterForge's crate versions stay at the last release until the next one
  // is cut: a git pin at Forge HEAD carries all entries regardless of version.
  const lockfile = gitLock("0.1.0-alpha.1");
  assert.deepEqual(lockedVersions(readLockfile(lockfile).get("aster_forge_db") ?? []), []);
  const gates = contractGates(contract, readLockfile(lockfile));
  assert.deepEqual(gates.map((gate) => [gate.crate, gate.version, gate.lockedVersions]), [["aster_forge_db", "git", []]]);
  assert.deepEqual(requiredEntries(contract, gates).map((entry) => entry.path), contract.entries.map((entry) => entry.path));
  await withWorkspace({}, async (root) => {
    await writeFile(join(root, "Cargo.lock"), gitLock("0.1.0-alpha.6"));
    const plan = await planClippyContract({ workspace: root, contract });
    assert.deepEqual(plan.entries.map((entry) => entry.path), contract.entries.map((entry) => entry.path));
    assert.equal(plan.required, 2);
    await assert.rejects(validateClippyContractFile({ workspace: root, contract }), /out of sync \(the aster_forge_db git dependency, 2 required entries\)/);
    assert.match(await sync(root), /sea_orm::DbErr::sql_err/);
  });
});

test("a git-pinned AsterForge HEAD receives the 0.1.0-beta.1 contract entries (AsterDrive migration)", async () => {
  const shipped = await loadClippyContract();
  const git = (name: string, version: string) =>
    `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "git+https://github.com/AsterCommunity/AsterForge?rev=${GIT_REV}#${GIT_REV}"\n`;
  const registry = (name: string, version: string) =>
    `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
  const extra = [registry("sea-orm", "2.0.0"), registry("sea-orm-migration", "2.0.0"), registry("chrono", "0.4.46")].join("\n");
  const gitHead = [
    git("aster_forge_db", "0.1.0-alpha.6"),
    git("aster_forge_db_migration", "0.1.0-alpha.3"),
    git("aster_forge_utils", "0.1.0-alpha.5"),
    extra,
  ].join("\n");
  const gitGates = contractGates(shipped, readLockfile(gitHead));
  assert.deepEqual(gitGates.map((gate) => [gate.crate, gate.version]), [
    ["aster_forge_db", "git"],
    ["aster_forge_db_migration", "git"],
    ["aster_forge_utils", "git"],
  ]);
  const gitRequired = requiredEntries(shipped, gitGates);
  assert.equal(gitRequired.length, shipped.entries.length);
  for (const path of [
    "sea_orm::TransactionTrait::begin",
    "sea_orm::ConnectionTrait::execute_unprepared",
    "sea_orm_migration::MigratorTrait::up",
    "aster_forge_utils::time::TimeSource::now",
    "chrono::Utc::now",
  ]) {
    assert.ok(gitRequired.some((entry) => entry.path === path), path);
  }
  // A registry copy at the same versions still follows the release: the
  // 0.1.0-beta.1 entries stay out; only the 0.1.0-alpha.6 entries apply.
  const registryCopies = [
    registry("aster_forge_db", "0.1.0-alpha.6"),
    registry("aster_forge_db_migration", "0.1.0-alpha.3"),
    registry("aster_forge_utils", "0.1.0-alpha.5"),
    extra,
  ].join("\n");
  const registryGates = contractGates(shipped, readLockfile(registryCopies));
  assert.deepEqual(registryGates.map((gate) => [gate.crate, gate.version]), [
    ["aster_forge_db", "0.1.0-alpha.6"],
    ["aster_forge_db_migration", "0.1.0-alpha.3"],
    ["aster_forge_utils", "0.1.0-alpha.5"],
  ]);
  const registryRequired = requiredEntries(shipped, registryGates).map((entry) => entry.path);
  assert.ok(registryRequired.includes("sea_orm::TransactionTrait::begin"));
  assert.ok(!registryRequired.includes("sea_orm::ConnectionTrait::execute_unprepared"));
  assert.ok(!registryRequired.includes("sea_orm_migration::MigratorTrait::up"));
  assert.ok(!registryRequired.includes("chrono::Utc::now"));
  // The git lockfile plans the full block and validates once synced.
  await withWorkspace({}, async (root) => {
    await writeFile(join(root, "Cargo.lock"), gitHead);
    const plan = await planClippyContract({ workspace: root, contract: shipped });
    assert.equal(plan.entries.length, shipped.entries.length);
    assert.deepEqual(plan.dropped, []);
    await writeFile(join(root, "clippy.toml"), defined(plan.content));
    assert.equal((await validateClippyContractFile({ workspace: root, contract: shipped })).required, shipped.entries.length);
  });
});

// A contract whose last two entries are gated on another crate, as the
// MigratorTrait entries are gated on aster_forge_db_migration.
const mixed = validateClippyContract({
  version: 1,
  crate: "aster_forge_db",
  entries: [
    { path: "sea_orm::TransactionTrait::begin", reason: "use with_transaction", since: "0.1.0-alpha.6" },
    { path: "sea_orm_migration::MigratorTrait::up", reason: "use run_product_migrations", since: "0.1.0-beta.1", crate: "aster_forge_db_migration" },
    { path: "sea_orm_migration::MigratorTrait::down", reason: "use run_product_migrations", since: "0.1.0-beta.2", crate: "aster_forge_db_migration" },
  ],
});

function mixedLock(packages: Record<string, string>): string {
  const base = { "sea-orm": "9.9.9", "sea-orm-migration": "9.9.9" };
  return Object.entries({ ...base, ...packages }).map(([name, version]) => `[[package]]\nname = "${name}"\nversion = "${version}"${version === "local" ? "" : `\nsource = "registry+https://github.com/rust-lang/crates.io-index"`}\n`)
    .join("\n").replaceAll('version = "local"', 'version = "0.1.0-alpha.1"');
}

test("an entry without a crate keeps the top-level crate, and one with a crate is gated on it", () => {
  assert.deepEqual(mixed.entries.map((entry) => entry.crate), ["aster_forge_db", "aster_forge_db_migration", "aster_forge_db_migration"]);
  assert.throws(() => validateClippyContract({ ...mixed, entries: [{ ...item(mixed.entries, 1), crate: "Not A Crate" }] }), /entries\[0\]\.crate must be a crate name/);
  const required = (packages: Record<string, string>) => {
    const gates = contractGates(mixed, readLockfile(mixedLock(packages)));
    return { gates: gates.map((gate) => [gate.crate, gate.version]), paths: requiredEntries(mixed, gates).map((entry) => entry.path) };
  };
  // The gate crate is missing from the lockfile: its entries are inactive.
  assert.deepEqual(required({ aster_forge_db: "0.1.0-beta.1" }), {
    gates: [["aster_forge_db", "0.1.0-beta.1"], ["aster_forge_db_migration", undefined]],
    paths: ["sea_orm::TransactionTrait::begin"],
  });
  // Below since, with a prerelease that sorts below beta.1 (alpha.4 < beta.1).
  assert.deepEqual(required({ aster_forge_db: "0.1.0-alpha.6", aster_forge_db_migration: "0.1.0-alpha.4" }).paths, ["sea_orm::TransactionTrait::begin"]);
  // At since, and above since.
  assert.deepEqual(required({ aster_forge_db: "0.1.0-alpha.6", aster_forge_db_migration: "0.1.0-beta.1" }).paths, ["sea_orm::TransactionTrait::begin", "sea_orm_migration::MigratorTrait::up"]);
  assert.deepEqual(required({ aster_forge_db_migration: "0.1.0" }).paths, ["sea_orm_migration::MigratorTrait::up", "sea_orm_migration::MigratorTrait::down"]);
  // Each entry follows its own crate: the migration crate's version never
  // gates an aster_forge_db entry, nor the other way round.
  assert.deepEqual(required({ aster_forge_db: "0.1.0-alpha.5", aster_forge_db_migration: "0.1.0-beta.2" }).paths, ["sea_orm_migration::MigratorTrait::up", "sea_orm_migration::MigratorTrait::down"]);
  assert.deepEqual(required({ aster_forge_db: "0.1.0", aster_forge_db_migration: "0.1.0-alpha.4" }).paths, ["sea_orm::TransactionTrait::begin"]);
  // A workspace member of a gate crate requires that crate's entries only.
  assert.deepEqual(required({ aster_forge_db: "0.1.0-alpha.5", aster_forge_db_migration: "local" }), {
    gates: [["aster_forge_db", "0.1.0-alpha.5"], ["aster_forge_db_migration", "local"]],
    paths: ["sea_orm_migration::MigratorTrait::up", "sea_orm_migration::MigratorTrait::down"],
  });
});

test("validation and sync report every gate crate", async () => {
  const root = await mkdtemp(join(tmpdir(), "aster-automation-clippy-"));
  try {
    await writeFile(join(root, "Cargo.lock"), mixedLock({ aster_forge_db: "0.1.0-alpha.6", aster_forge_db_migration: "0.1.0-beta.1" }));
    await assert.rejects(
      validateClippyContractFile({ workspace: root, contract: mixed }),
      /out of sync \(aster_forge_db 0\.1\.0-alpha\.6, aster_forge_db_migration 0\.1\.0-beta\.1, 2 required entries\)/,
    );
    const plan = await planClippyContract({ workspace: root, contract: mixed });
    await writeFile(join(root, "clippy.toml"), defined(plan.content));
    assert.match(defined(plan.content), /sea_orm_migration::MigratorTrait::up", reason = "use run_product_migrations"/);
    assert.doesNotMatch(defined(plan.content), /MigratorTrait::down/);
    assert.deepEqual(await validateClippyContractFile({ workspace: root, contract: mixed }), {
      outcome: "validated_clippy_contract",
      gates: [{ crate: "aster_forge_db", version: "0.1.0-alpha.6" }, { crate: "aster_forge_db_migration", version: "0.1.0-beta.1" }],
      required: 2,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the crate's own workspace requires every entry regardless of its lagging locked version", async () => {
  const root = await mkdtemp(join(tmpdir(), "aster-automation-clippy-"));
  try {
    await writeFile(join(root, "Cargo.lock"), "[[package]]\nname = \"aster_forge_db\"\nversion = \"0.1.0-alpha.1\"\ndependencies = [\n \"sea-orm\",\n]\n\n[[package]]\nname = \"sea-orm\"\nversion = \"9.9.9\"\n");
    await assert.rejects(validateClippyContractFile({ workspace: root, contract }), /aster_forge_db workspace member, 2 required entries/);
    const content = await sync(root);
    assert.match(content, /sea_orm::DbErr::sql_err/);
    assert.deepEqual((await validateClippyContractFile({ workspace: root, contract })).gates, [{ crate: "aster_forge_db", version: "local" }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a repository on a release without replacements needs no clippy.toml", async () => {
  await withWorkspace({ lockVersions: ["0.1.0-alpha.5"] }, async (root) => {
    const result = await validateClippyContractFile({ workspace: root, contract });
    assert.deepEqual(result, { outcome: "validated_clippy_contract", gates: [{ crate: "aster_forge_db", version: "0.1.0-alpha.5" }], required: 0 });
  });
  await withWorkspace({}, async (root) => {
    assert.deepEqual((await validateClippyContractFile({ workspace: root, contract })).gates, [{ crate: "aster_forge_db", version: null }]);
  });
});

test("entries whose root crate is not in Cargo.lock are omitted and reported (AsterCommunity/aster-automation#50)", async () => {
  const clocked = validateClippyContract({
    version: 1,
    crate: "aster_forge_db",
    entries: [
      { path: "chrono::Utc::now", reason: "use Clock", since: "0.1.0-beta.1", crate: "aster_forge_utils" },
      { path: "chrono::Local::now", reason: "use Clock", since: "0.1.0-beta.1", crate: "aster_forge_utils" },
      { path: "std::time::SystemTime::now", reason: "use Clock", since: "0.1.0-beta.1", crate: "aster_forge_utils" },
    ],
  });
  const lockWithoutChrono = "[[package]]\nname = \"aster_forge_utils\"\nversion = \"0.1.0-beta.1\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n";
  const lockWithChrono = `${lockWithoutChrono}\n[[package]]\nname = "chrono"\nversion = "0.4.46"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
  await withWorkspace({}, async (root) => {
    await writeFile(join(root, "Cargo.lock"), lockWithoutChrono);
    const withoutChrono = await planClippyContract({ workspace: root, contract: clocked });
    assert.deepEqual(withoutChrono.entries.map((entry) => entry.path), ["std::time::SystemTime::now"]);
    assert.deepEqual(withoutChrono.dropped.map((entry) => entry.path), ["chrono::Utc::now", "chrono::Local::now"]);
    assert.equal(withoutChrono.required, 1);
    await writeFile(join(root, "clippy.toml"), defined(withoutChrono.content));
    assert.deepEqual(await validateClippyContractFile({ workspace: root, contract: clocked }), {
      outcome: "validated_clippy_contract",
      gates: [{ crate: "aster_forge_db", version: null }, { crate: "aster_forge_utils", version: "0.1.0-beta.1" }],
      required: 1,
    });
    await writeFile(join(root, "Cargo.lock"), lockWithChrono);
    const withChrono = await planClippyContract({ workspace: root, contract: clocked });
    assert.deepEqual(withChrono.entries.map((entry) => entry.path), ["chrono::Utc::now", "chrono::Local::now", "std::time::SystemTime::now"]);
    assert.deepEqual(withChrono.dropped, []);
    // The added entries make the block out of sync: the repository must sync again.
    await assert.rejects(validateClippyContractFile({ workspace: root, contract: clocked }), /out of sync \(.*3 required entries\)/);
  });
});

test("root crate names are compared after hyphen-to-underscore normalisation", async () => {
  const hyphenated = validateClippyContract({
    version: 1,
    crate: "aster_forge_db",
    entries: [
      { path: "sea_orm::EntityTrait::delete_many", reason: "use KeyOrdered", since: "0.1.0-beta.1" },
      { path: "sea_orm::sea_query::Query::update", reason: "use KeyOrdered", since: "0.1.0-beta.1" },
    ],
  });
  assert.equal(rootCrate("sea_orm::sea_query::Query::update"), "sea_orm");
  assert.equal(rootCrate("std::time::SystemTime::now"), "std");
  await withWorkspace({ lockVersions: ["0.1.0-beta.1"] }, async (root) => {
    assert.deepEqual((await planClippyContract({ workspace: root, contract: hyphenated })).entries.map((entry) => entry.path), [
      "sea_orm::EntityTrait::delete_many",
      "sea_orm::sea_query::Query::update",
    ]);
  });
  await withWorkspace({ lockVersions: ["0.1.0-beta.1"] }, async (root) => {
    // The helper's lock package is `sea-orm`; without it the entries are dropped.
    await writeFile(join(root, "Cargo.lock"), "[[package]]\nname = \"aster_forge_db\"\nversion = \"0.1.0-beta.1\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n");
    const plan = await planClippyContract({ workspace: root, contract: hyphenated });
    assert.deepEqual(plan.entries, []);
    assert.deepEqual(plan.dropped.map((entry) => entry.path), ["sea_orm::EntityTrait::delete_many", "sea_orm::sea_query::Query::update"]);
  });
  // Always-present roots need no Cargo.lock package.
  const stdOnly = validateClippyContract({
    version: 1,
    crate: "aster_forge_db",
    entries: [
      { path: "std::time::SystemTime::now", reason: "use Clock", since: "0.1.0-beta.1" },
      { path: "core::cell::Cell::get", reason: "always kept", since: "0.1.0-beta.1" },
      { path: "alloc::vec::Vec::new", reason: "always kept", since: "0.1.0-beta.1" },
    ],
  });
  await withWorkspace({ lockVersions: ["0.1.0-beta.1"] }, async (root) => {
    const plan = await planClippyContract({ workspace: root, contract: stdOnly });
    assert.equal(plan.entries.length, 3);
    assert.deepEqual(plan.dropped, []);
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
  // Within each gate crate, entries are listed by introduction.
  for (const crate of new Set(shipped.entries.map((entry) => entry.crate))) {
    const since = shipped.entries.filter((entry) => entry.crate === crate).map((entry) => entry.since);
    assert.deepEqual(since, [...since].sort(compareVersions), crate);
  }
  const migrator = shipped.entries.filter((entry) => entry.path.startsWith("sea_orm_migration::MigratorTrait::"));
  assert.deepEqual(migrator.map((entry) => entry.path.split("::").at(-1)), ["up", "down", "fresh", "refresh", "reset"]);
  for (const entry of migrator) {
    assert.equal(entry.crate, "aster_forge_db_migration");
    assert.equal(entry.since, "0.1.0-beta.1");
    assert.match(entry.reason, /aster_forge_db_migration::run_product_migrations/);
  }
  // Entities never create tables: every SeaORM entry point that builds or applies DDL from an
  // entity, gated with the MigratorTrait entries on the release that ships run_product_migrations.
  const entityDdl = shipped.entries.filter((entry) => entry.path.startsWith("sea_orm::Schema::") || entry.path.startsWith("sea_orm::SchemaBuilder::"));
  assert.deepEqual(entityDdl.map((entry) => entry.path), [
    "sea_orm::Schema::create_table_from_entity",
    "sea_orm::Schema::create_table_with_index_from_entity",
    "sea_orm::Schema::create_index_from_entity",
    "sea_orm::Schema::create_enum_from_entity",
    "sea_orm::Schema::create_enum_from_active_enum",
    "sea_orm::SchemaBuilder::register",
    "sea_orm::SchemaBuilder::apply",
  ]);
  for (const entry of entityDdl) {
    assert.equal(entry.crate, "aster_forge_db_migration");
    assert.equal(entry.since, "0.1.0-beta.1");
    assert.match(entry.reason, /^entities never create tables: .*migration entries.*aster_forge_db_migration::run_product_migrations.*assert_schema_equals_entities/);
  }
  // No direct system clock reads: utils ships the TimeSource, db the Clock every reading goes
  // through (AsterForge #219, #273, #404). The gate stays on aster_forge_utils on purpose, so
  // a crate without aster_forge_db (which reads an injected TimeSource) is covered too.
  const clock = shipped.entries.filter((entry) => entry.crate === "aster_forge_utils");
  assert.deepEqual(clock.map((entry) => entry.path), [
    "chrono::Utc::now",
    "chrono::Local::now",
    "std::time::SystemTime::now",
  ]);
  for (const entry of clock) {
    assert.equal(entry.since, "0.1.0-beta.1");
    assert.match(entry.reason, /^read time through aster_forge_db::clock::Clock \(one handle over SystemClock in production, ManualClock in tests; now\(&held\) after a lock, now_unlocked\(WaitBound\) otherwise\); a crate without aster_forge_db reads an injected aster_forge_utils::time::TimeSource/);
  }
  assert.match(item(clock, 2).reason, /for elapsed time use std::time::Instant$/);
  // They follow the aster_forge_utils lock alone: a repository below beta.1 keeps its block.
  const clockPaths = clock.map((entry) => entry.path);
  const shippedRequired = (packages: Record<string, string>) =>
    requiredEntries(shipped, contractGates(shipped, readLockfile(mixedLock(packages)))).map((entry) => entry.path);
  const before = shippedRequired({ aster_forge_db: "0.1.0-alpha.6", aster_forge_db_migration: "0.1.0-beta.1", aster_forge_utils: "0.1.0-alpha.9" });
  assert.ok(before.length > 0);
  assert.ok(before.every((path) => !clockPaths.includes(path)));
  assert.deepEqual(shippedRequired({ aster_forge_utils: "0.1.0-beta.1" }), clockPaths);
  assert.deepEqual(shippedRequired({ aster_forge_utils: "local" }), clockPaths);
  // A TimeSource is only implemented: time is read through aster_forge_db::clock::Clock, which
  // takes a lock witness (AsterForge #404). Gated on the aster_forge_db release that ships it.
  const source = shipped.entries.filter((entry) => entry.path === "aster_forge_utils::time::TimeSource::now");
  assert.equal(source.length, 1);
  assert.equal(item(source, 0).crate, "aster_forge_db");
  assert.equal(item(source, 0).since, "0.1.0-beta.1");
  assert.match(item(source, 0).reason, /^a TimeSource is only implemented: read time through aster_forge_db::clock::Clock, with now\(&held\) after a lock/);
  assert.ok(!shippedRequired({ aster_forge_db: "0.1.0-alpha.7" }).includes("aster_forge_utils::time::TimeSource::now"));
  assert.ok(shippedRequired({ aster_forge_db: "0.1.0-beta.1" }).includes("aster_forge_utils::time::TimeSource::now"));
  // SQL text goes through aster_forge_db::ExecuteSql, which the query metrics see (AsterForge #191),
  // gated on the aster_forge_db release that ships it: a repository on alpha.6 keeps its block.
  const unprepared = shipped.entries.filter((entry) => entry.path === "sea_orm::ConnectionTrait::execute_unprepared");
  assert.equal(unprepared.length, 1);
  assert.equal(item(unprepared, 0).crate, "aster_forge_db");
  assert.equal(item(unprepared, 0).since, "0.1.0-beta.1");
  assert.match(item(unprepared, 0).reason, /db\.client\.\* metrics; use aster_forge_db::ExecuteSql::execute_sql, or execute_unprepared_sql/);
  const dbOnly = (version: string) => shippedRequired({ aster_forge_db: version });
  assert.ok(!dbOnly("0.1.0-alpha.7").includes("sea_orm::ConnectionTrait::execute_unprepared"));
  assert.ok(dbOnly("0.1.0-alpha.7").includes("sea_orm::TransactionTrait::begin"));
  assert.ok(dbOnly("0.1.0-beta.1").includes("sea_orm::ConnectionTrait::execute_unprepared"));
  assert.ok(dbOnly("local").includes("sea_orm::ConnectionTrait::execute_unprepared"));
  // Bulk writes go through KeyOrdered, which the aster_forge_db beta.1 release ships (AsterForge #543):
  // a product on alpha.6 keeps its block; one that locks beta.1 gets all six entries.
  const bulkWrites = [
    "sea_orm::EntityTrait::delete_many",
    "sea_orm::EntityTrait::update_many",
    "sea_orm::Delete::many",
    "sea_orm::Update::many",
    "sea_orm::sea_query::Query::delete",
    "sea_orm::sea_query::Query::update",
  ];
  const bulk = shipped.entries.filter((entry) => bulkWrites.includes(entry.path));
  assert.deepEqual(bulk.map((entry) => entry.path), bulkWrites);
  for (const entry of bulk) {
    assert.equal(entry.crate, "aster_forge_db");
    assert.equal(entry.since, "0.1.0-beta.1");
    assert.match(entry.reason, /^use aster_forge_db::lock::KeyOrdered: .*AsterCommunity\/AsterForge#543\)$/);
  }
  assert.ok(bulkWrites.every((path) => !dbOnly("0.1.0-alpha.6").includes(path)));
  assert.ok(bulkWrites.every((path) => dbOnly("0.1.0-beta.1").includes(path)));
  assert.ok(bulkWrites.every((path) => dbOnly("local").includes(path)));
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
