import assert from "node:assert/strict";
import test from "node:test";

import { manifestString, readManifestTables } from "../src/cargo-manifest.ts";
import { defined } from "./support.ts";

test("tables hold their single-line pairs with comments removed and line numbers", () => {
  const tables = readManifestTables([
    "cargo-features = [\"x\"]",
    "",
    "[ workspace . lints . rust ] # spaced",
    "# a comment",
    "unsafe_code = \"deny\" # why",
    "edition.workspace = true",
    "",
    "[[bin]]",
    "name = \"skipped\"",
    "",
    "[target.'cfg(unix)'.dependencies]",
    "libc = \"1\"",
  ].join("\r\n"));
  assert.deepEqual([...tables.keys()], ["", "workspace.lints.rust", "target.'cfg(unix)'.dependencies"]);
  assert.deepEqual(defined(tables.get("")).entries.get("cargo-features"), { value: "[\"x\"]", line: 1 });
  const rust = defined(tables.get("workspace.lints.rust"));
  assert.equal(rust.line, 3);
  assert.deepEqual(rust.entries.get("unsafe_code"), { value: "\"deny\"", line: 5 });
  assert.deepEqual(rust.entries.get("edition.workspace"), { value: "true", line: 6 });
  // `[[bin]]` keys belong to no table.
  assert.equal(rust.entries.has("name"), false);
  assert.deepEqual(rust.unreadable, []);
});

test("lines that are not a single-line pair are recorded as unreadable", () => {
  const tables = readManifestTables("[workspace]\nmembers = [\n  \"a\",\n]\n\"quoted\" = 1\n");
  assert.deepEqual(defined(tables.get("workspace")).unreadable, [3, 4, 5]);
});

test("a table or key defined twice is rejected with both lines", () => {
  assert.throws(() => readManifestTables("[workspace]\n\n[workspace]\n"), /^Error: Cargo\.toml defines \[workspace\] twice \(lines 1 and 3\)$/);
  assert.throws(() => readManifestTables("[a]\nx = 1\nx = 2\n", "rust/Cargo.toml"), /^Error: rust\/Cargo\.toml \[a\] defines x twice \(lines 2 and 3\)$/);
  assert.throws(() => readManifestTables("x = 1\nx = 2\n"), /the root table defines x twice/);
  // Arrays of tables repeat by design.
  assert.doesNotThrow(() => readManifestTables("[[bin]]\nname = \"a\"\n[[bin]]\nname = \"b\"\n"));
});

test("strings are read only when they are a whole single-line string without escapes", () => {
  assert.equal(manifestString("\"deny\""), "deny");
  assert.equal(manifestString("'deny'"), "deny");
  assert.equal(manifestString("\"\""), "");
  assert.equal(manifestString("\"deny\" extra"), undefined);
  assert.equal(manifestString("\"de\\\"ny\""), undefined);
  assert.equal(manifestString("\"deny'"), undefined);
  assert.equal(manifestString("{ level = \"deny\" }"), undefined);
  assert.equal(manifestString(undefined), undefined);
});
