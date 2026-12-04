import assert from "node:assert/strict";
import test from "node:test";

import { isTomlTable, parseToml } from "../src/cargo-manifest.ts";

test("documents are parsed with integers kept apart from floats", () => {
  const root = parseToml("[package]\nname = \"a\"\nedition.workspace = true\n\n[workspace.lints.clippy]\npedantic = { level = \"warn\", priority = -1 }\nratio = 1.0\n", "Cargo.toml");
  assert.deepEqual(JSON.parse(JSON.stringify(root, (_key, value: unknown) => (typeof value === "bigint" ? `${value}n` : value))), {
    package: { name: "a", edition: { workspace: true } },
    workspace: { lints: { clippy: { pedantic: { level: "warn", priority: "-1n" }, ratio: 1 } } },
  });
});

test("an invalid document fails naming the file, line and column", () => {
  assert.throws(() => parseToml("[workspace]\nmembers = [\n", "rust/Cargo.toml"), /^Error: rust\/Cargo\.toml is not valid TOML at line 3, column 1: /);
  assert.throws(() => parseToml("x = 1\nx = 2\n", "Cargo.toml"), /^Error: Cargo\.toml is not valid TOML at line 2, column 1: .*redefine/);
  assert.throws(() => parseToml("[workspace]\n\n[workspace]\n", "Cargo.toml"), /Cargo\.toml is not valid TOML at line 3/);
});

// CodeRabbit on #23: the line reader took text inside a multi-line string for
// table headers and keys.
test("header-like lines inside multi-line strings are string content", () => {
  for (const quote of ["'''", "\"\"\""]) {
    const root = parseToml(`[workspace.metadata]\nexample = ${quote}\n[workspace.lints.rust]\nunsafe_code = "deny"\n${quote}\n`, "Cargo.toml");
    const workspace = root["workspace"];
    assert.ok(isTomlTable(workspace));
    assert.equal(workspace["lints"], undefined);
  }
});

// CodeRabbit on #23: sub-tables of different array elements were reported as
// a table defined twice.
test("sub-tables of different array-of-tables elements are not duplicates", () => {
  const root = parseToml([
    "[[workspace.metadata.tools]]",
    "name = \"a\"",
    "[workspace.metadata.tools.options]",
    "enabled = true",
    "",
    "[[workspace.metadata.tools]]",
    "name = \"b\"",
    "[workspace.metadata.tools.options]",
    "enabled = false",
  ].join("\n"), "Cargo.toml");
  assert.deepEqual(JSON.parse(JSON.stringify(root)), {
    workspace: { metadata: { tools: [{ name: "a", options: { enabled: true } }, { name: "b", options: { enabled: false } }] } },
  });
  // A sub-table repeated within one element still is.
  assert.throws(() => parseToml("[[t]]\n[t.o]\n[t.o]\n", "Cargo.toml"), /not valid TOML at line 3/);
});

// CodeRabbit on #23: a key repeated inside an inline table was overwritten.
test("a key repeated inside an inline table is rejected", () => {
  assert.throws(() => parseToml("unsafe_code = { level = \"allow\", level = \"deny\" }\n", "Cargo.toml"), /Cargo\.toml is not valid TOML at line 1/);
});

test("only tables are tables", () => {
  const root = parseToml("a = {}\nb = []\nc = 1979-05-27\nd = \"x\"\n", "x.toml");
  assert.deepEqual(["a", "b", "c", "d", "missing"].map((key) => isTomlTable(root[key])), [true, false, false, false, false]);
});
