import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { errorMessage } from "../src/github-client.ts";
import {
  LINT_LEVELS,
  WORKSPACE_LINTS_RULE_URL,
  checkWorkspaceLints,
  lintLevelRank,
  loadWorkspaceLintContract,
  validateWorkspaceLintContract,
  workspaceLints,
} from "../src/workspace-lints.ts";
import type { WorkspaceLintContract, WorkspaceLintValidation } from "../src/workspace-lints.ts";
import { defined } from "./support.ts";

const contract = validateWorkspaceLintContract({
  version: 1,
  lints: {
    rust: { unsafe_code: "deny", missing_docs: "warn" },
    clippy: { cast_sign_loss: "deny" },
  },
});

// Exactly the floor of `contract`.
const AT_FLOOR = [
  "[workspace]",
  "members = [\"a\"]",
  "",
  "[workspace.lints.rust]",
  "unsafe_code = \"deny\"",
  "missing_docs = \"warn\"",
  "",
  "[workspace.lints.clippy]",
  "cast_sign_loss = \"deny\"",
  "",
].join("\n");

// Runs the check on a manifest written to a fresh checkout.
async function check(manifest: string | undefined, { manifestPath, floor = contract }: { manifestPath?: string; floor?: WorkspaceLintContract } = {}): Promise<WorkspaceLintValidation> {
  const root = await mkdtemp(join(tmpdir(), "aster-automation-lints-"));
  try {
    const path = manifestPath ?? "Cargo.toml";
    if (manifest !== undefined) {
      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), manifest);
    }
    return await checkWorkspaceLints({ workspace: root, manifestPath, contract: floor });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// The rejection message of a check.
async function checkError(...args: Parameters<typeof check>): Promise<string> {
  let message = "";
  await assert.rejects(check(...args), (error: unknown) => {
    message = errorMessage(error);
    return true;
  });
  return message;
}

function readError(manifest: string): string {
  let message = "";
  assert.throws(() => workspaceLints(manifest), (error: unknown) => {
    message = errorMessage(error);
    return true;
  });
  return message;
}

test("the bundled floor is the organization minimum, without pedantic", async () => {
  const bundled = await loadWorkspaceLintContract();
  assert.deepEqual(bundled.lints, {
    rust: { unsafe_code: "deny", unsafe_op_in_unsafe_fn: "deny", missing_docs: "warn" },
    clippy: {
      allow_attributes: "deny",
      allow_attributes_without_reason: "deny",
      cast_possible_truncation: "deny",
      cast_sign_loss: "deny",
      undocumented_unsafe_blocks: "deny",
      multiple_unsafe_ops_per_block: "deny",
      arithmetic_side_effects: "deny",
      indexing_slicing: "deny",
      string_slice: "deny",
      let_underscore_must_use: "deny",
      let_underscore_future: "deny",
      unused_result_ok: "deny",
      significant_drop_in_scrutinee: "deny",
      dbg_macro: "deny",
      wildcard_enum_match_arm: "deny",
    },
  });
});

test("the contract is validated before use", () => {
  assert.throws(() => validateWorkspaceLintContract({ version: 2, lints: {} }), /workspace lint contract version must be 1/);
  assert.throws(() => validateWorkspaceLintContract({ version: 1 }), /workspace lint contract lints must be an object of tools/);
  assert.throws(() => validateWorkspaceLintContract({ version: 1, lints: [] }), /lints must be an object of tools/);
  assert.throws(() => validateWorkspaceLintContract({ version: 1, lints: { clipy: {} } }), /lints\.clipy is not a lint tool \(rust, clippy, rustdoc\)/);
  assert.throws(() => validateWorkspaceLintContract({ version: 1, lints: { rust: "deny" } }), /lints\.rust must be an object of lint levels/);
  assert.throws(() => validateWorkspaceLintContract({ version: 1, lints: { clippy: { "clippy::cast_sign_loss": "deny" } } }), /is not a lint name/);
  // `allow` would require nothing; unknown levels are typos.
  assert.throws(() => validateWorkspaceLintContract({ version: 1, lints: { rust: { unsafe_code: "allow" } } }), /lints\.rust\.unsafe_code must be warn, deny or forbid/);
  assert.throws(() => validateWorkspaceLintContract({ version: 1, lints: { rust: { unsafe_code: "error" } } }), /must be warn, deny or forbid/);
  assert.deepEqual(validateWorkspaceLintContract({ version: 1, lints: { rustdoc: { broken_intra_doc_links: "forbid" } } }).lints, { rustdoc: { broken_intra_doc_links: "forbid" } });
});

test("levels are ordered allow < warn < deny < forbid", () => {
  assert.deepEqual(LINT_LEVELS.map(lintLevelRank), [0, 1, 2, 3]);
});

test("a manifest exactly at the floor passes", async () => {
  assert.deepEqual(await check(AT_FLOOR), { outcome: "validated_workspace_lints", manifestPath: "Cargo.toml", checked: 3 });
});

test("a stricter manifest passes: higher levels, extra lints, groups, other tools", async () => {
  const stricter = [
    "[workspace.lints.rust]",
    "unsafe_code = 'forbid' # stricter than the floor",
    "missing_docs = { level = \"deny\", priority = 1 }",
    "unused_qualifications = \"warn\"",
    "",
    "[workspace.lints.clippy]",
    "pedantic = { level = \"warn\", priority = -1 }",
    "cast_sign_loss = { priority = 0, level = \"forbid\" }",
    "module_name_repetitions = \"allow\"",
    "",
    "[workspace.lints.rustdoc]",
    "broken_intra_doc_links = \"deny\"",
  ].join("\r\n");
  assert.equal((await check(stricter)).checked, 3);
});

test("every level at, above and below each floor level is compared exactly", async () => {
  for (const floor of ["warn", "deny", "forbid"] as const) {
    const single = validateWorkspaceLintContract({ version: 1, lints: { rust: { unsafe_code: floor } } });
    for (const level of LINT_LEVELS) {
      const manifest = `[workspace.lints.rust]\nunsafe_code = "${level}"\n`;
      if (lintLevelRank(level) >= lintLevelRank(floor)) {
        assert.equal((await check(manifest, { floor: single })).checked, 1, `${level} meets ${floor}`);
      } else {
        assert.match(await checkError(manifest, { floor: single }), new RegExp(`unsafe_code is "${level}"; raise it to "${floor}" or stricter`), `${level} is below ${floor}`);
      }
    }
  }
});

test("a missing lint fails with the line to add, and every violation is listed", async () => {
  const message = await checkError("[workspace.lints.rust]\nmissing_docs = \"allow\"\n");
  assert.equal(message, [
    `Cargo.toml [workspace.lints] is below the AsterCommunity lint floor (${WORKSPACE_LINTS_RULE_URL}); a repository may be stricter than contracts/workspace-lints.json, never looser:`,
    "[workspace.lints.rust] unsafe_code is missing; add unsafe_code = \"deny\" or stricter",
    "[workspace.lints.rust] missing_docs is \"allow\"; raise it to \"warn\" or stricter",
    "[workspace.lints.clippy] cast_sign_loss is missing; add cast_sign_loss = \"deny\" or stricter",
  ].join("\n"));
});

test("a lint in another tool's table does not count", async () => {
  const misplaced = AT_FLOOR.replace("[workspace.lints.clippy]", "[workspace.lints.rustdoc]");
  assert.match(await checkError(misplaced), /\[workspace\.lints\.clippy\] cast_sign_loss is missing/);
});

test("a manifest without [workspace.lints] fails, and a package's own [lints] does not count", async () => {
  const message = await checkError("[package]\nname = \"a\"\n\n[lints.rust]\nunsafe_code = \"forbid\"\n");
  assert.match(message, /unsafe_code is missing/);
  assert.match(message, /missing_docs is missing/);
  assert.match(message, /cast_sign_loss is missing/);
});

test("a looser lint fails, including one lowered through an inline table", async () => {
  const looser = AT_FLOOR.replace("unsafe_code = \"deny\"", "unsafe_code = { level = \"warn\", priority = 2 }");
  assert.match(await checkError(looser), /^Cargo\.toml \[workspace\.lints\] is below the AsterCommunity lint floor .*\n\[workspace\.lints\.rust\] unsafe_code is "warn"; raise it to "deny" or stricter$/s);
});

test("the configured manifest path is read and named in messages", async () => {
  assert.equal((await check(AT_FLOOR, { manifestPath: "rust/Cargo.toml" })).manifestPath, "rust/Cargo.toml");
  assert.match(await checkError("", { manifestPath: "rust/Cargo.toml" }), /^rust\/Cargo\.toml \[workspace\.lints\] is below/);
  assert.match(await checkError("[workspace.lints.rust]\nunsafe_code = \"deny\"\nunsafe_code = \"warn\"\n", { manifestPath: "rust/Cargo.toml" }), /^rust\/Cargo\.toml is not valid TOML at line 3, column 1: /);
});

test("a missing manifest fails", async () => {
  assert.equal(await checkError(undefined), "workspace lint floor: Cargo.toml does not exist");
});

test("lint values that are not a known level are rejected, not read as missing", () => {
  const cases: [string, string][] = [
    ["unsafe_code = \"Deny\"", "unsafe_code: unknown level \"Deny\""],
    ["unsafe_code = 2", "unsafe_code: expected a level string or a table with a level string"],
    ["unsafe_code = [\"deny\"]", "unsafe_code: expected a level string or a table with a level string"],
    ["unsafe_code = { priority = 1 }", "unsafe_code: missing level"],
    ["unsafe_code = { level = \"high\" }", "unsafe_code: unknown level \"high\""],
    ["unsafe_code = { level = 2 }", "unsafe_code: expected a level string or a table with a level string"],
  ];
  for (const [line, expected] of cases) {
    assert.equal(readError(`[workspace.lints.rust]\n${line}\n`), [
      "Cargo.toml [workspace.lints] sets lints whose level the workspace lint floor cannot read; set each to one of allow, warn, deny, forbid, as `name = \"level\"` or `name = { level = \"level\", priority = N }`:",
      `[workspace.lints.rust] ${expected}`,
    ].join("\n"), line);
  }
  assert.match(readError("[workspace]\nlints = \"deny\"\n"), /\nworkspace\.lints is not a table of tools$/);
  assert.match(readError("[workspace.lints]\nrust = \"deny\"\nclippy = [\"deny\"]\n"), /\n\[workspace\.lints\.rust\] is not a table of lints\n\[workspace\.lints\.clippy\] is not a table of lints$/);
});

test("every TOML spelling of a lint is the same data", async () => {
  const spellings = [
    // Dotted keys in [workspace].
    "[workspace]\nlints.rust.unsafe_code = \"deny\"\nlints.rust.missing_docs.level = \"warn\"\nlints.clippy.cast_sign_loss = { level = \"deny\" }\n",
    // Inline tool tables.
    "[workspace.lints]\nrust = { unsafe_code = \"deny\", missing_docs = { level = \"warn\", priority = 1 } }\nclippy = { cast_sign_loss = \"forbid\" }\n",
    // A root-level dotted key, a lint table and an inline lint table.
    [
      "workspace.lints.rust.unsafe_code = \"deny\"",
      "",
      "[workspace.lints.rust.missing_docs]",
      "level = \"warn\"",
      "priority = -1",
      "",
      "[workspace.lints.clippy]",
      "cast_sign_loss = { level = \"deny\" }",
    ].join("\n"),
  ];
  for (const manifest of spellings) assert.equal((await check(manifest)).checked, 3, manifest);
});

// CodeRabbit on #23 (major): lint tables inside a multi-line string were read
// as configuration, so a manifest without lints passed.
test("lint tables inside a multi-line string do not count", async () => {
  for (const quote of ["'''", "\"\"\""]) {
    const message = await checkError(`[workspace]\nmembers = ["a"]\n\n[workspace.metadata]\nexample = ${quote}\n${AT_FLOOR}\n[example.end]\n${quote}\n`);
    assert.match(message, /unsafe_code is missing/);
    assert.match(message, /missing_docs is missing/);
    assert.match(message, /cast_sign_loss is missing/);
  }
});

// CodeRabbit on #23: sub-tables of different array elements failed the check
// as a table defined twice.
test("sub-tables of array-of-tables elements do not fail the check", async () => {
  const tools = [
    "[[workspace.metadata.tools]]",
    "name = \"a\"",
    "[workspace.metadata.tools.options]",
    "enabled = true",
    "",
    "[[workspace.metadata.tools]]",
    "name = \"b\"",
    "[workspace.metadata.tools.options]",
    "enabled = false",
  ].join("\n");
  assert.equal((await check(`${AT_FLOOR}\n${tools}\n`)).checked, 3);
});

// CodeRabbit on #23: a repeated key in an inline table was overwritten, so a
// lint set to both allow and deny passed.
test("a lint level repeated in an inline table fails", async () => {
  const repeated = AT_FLOOR.replace("unsafe_code = \"deny\"", "unsafe_code = { level = \"allow\", level = \"deny\" }");
  assert.match(await checkError(repeated), /^Cargo\.toml is not valid TOML at line 5, column \d+: /);
  const priority = AT_FLOOR.replace("unsafe_code = \"deny\"", "unsafe_code = { level = \"deny\", priority = 1, priority = 2 }");
  assert.match(await checkError(priority), /^Cargo\.toml is not valid TOML at line 5/);
});

test("a malformed manifest fails instead of passing or reporting lints as missing", async () => {
  assert.match(await checkError(`${AT_FLOOR}\n[workspace.lints.rust]\nunsafe_code = "forbid"\n`), /^Cargo\.toml is not valid TOML at line 11, column \d+: /);
  assert.match(await checkError(AT_FLOOR.replace("[workspace.lints.clippy]", "[workspace.lints.clippy]\ncast_sign_loss = 'deny'")), /^Cargo\.toml is not valid TOML at line 10/);
  assert.match(await checkError(AT_FLOOR.replace("unsafe_code = \"deny\"", "unsafe_code = \"deny")), /^Cargo\.toml is not valid TOML at line 5/);
  assert.match(await checkError(AT_FLOOR.replace("unsafe_code = \"deny\"", "unsafe_code = deny")), /^Cargo\.toml is not valid TOML at line 5/);
});

test("lints are read by tool and lint name", () => {
  const lints = workspaceLints(AT_FLOOR);
  assert.equal(defined(lints.get("rust")).get("missing_docs"), "warn");
  assert.deepEqual([...defined(lints.get("clippy")).keys()], ["cast_sign_loss"]);
  // Other tables, a package's own [lints] included, are not lint floor input.
  assert.equal(workspaceLints("[lints.rust]\nunsafe_code = \"forbid\"\n").size, 0);
});
