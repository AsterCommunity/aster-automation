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

test("the bundled floor is what every Rust repository already meets, without pedantic", async () => {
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
        assert.match(await checkError(manifest, { floor: single }), new RegExp(`unsafe_code is "${level}" \\(line 2\\); raise it to "${floor}" or stricter`), `${level} is below ${floor}`);
      }
    }
  }
});

test("a missing lint fails with the line to add, and every violation is listed", async () => {
  const message = await checkError("[workspace.lints.rust]\nmissing_docs = \"allow\"\n");
  assert.equal(message, [
    `Cargo.toml [workspace.lints] is below the AsterCommunity lint floor (${WORKSPACE_LINTS_RULE_URL}); a repository may be stricter than contracts/workspace-lints.json, never looser:`,
    "[workspace.lints.rust] unsafe_code is missing; add unsafe_code = \"deny\" or stricter",
    "[workspace.lints.rust] missing_docs is \"allow\" (line 2); raise it to \"warn\" or stricter",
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
  assert.match(await checkError(looser), /^Cargo\.toml \[workspace\.lints\] is below the AsterCommunity lint floor .*\n\[workspace\.lints\.rust\] unsafe_code is "warn" \(line 5\); raise it to "deny" or stricter$/s);
});

test("the configured manifest path is read and named in messages", async () => {
  assert.equal((await check(AT_FLOOR, { manifestPath: "rust/Cargo.toml" })).manifestPath, "rust/Cargo.toml");
  assert.match(await checkError("", { manifestPath: "rust/Cargo.toml" }), /^rust\/Cargo\.toml \[workspace\.lints\] is below/);
  assert.match(await checkError("[workspace.lints.rust]\nunsafe_code = \"deny\"\nunsafe_code = \"warn\"\n", { manifestPath: "rust/Cargo.toml" }), /^rust\/Cargo\.toml \[workspace\.lints\.rust\] defines unsafe_code twice \(lines 2 and 3\)$/);
});

test("a missing manifest fails", async () => {
  assert.equal(await checkError(undefined), "workspace lint floor: Cargo.toml does not exist");
});

test("lint values that are not a known level are rejected, not read as missing", () => {
  const cases: [string, RegExp][] = [
    ["unsafe_code = \"Deny\"", /line 2: rust lint unsafe_code: unknown level "Deny"/],
    ["unsafe_code = deny", /line 2: rust lint unsafe_code: expected a level string or an inline table on one line/],
    ["unsafe_code = { priority = 1 }", /line 2: rust lint unsafe_code: missing level/],
    ["unsafe_code = { level = \"high\" }", /line 2: rust lint unsafe_code: unknown level "high"/],
    ["unsafe_code = { level = \"deny\", priority = low }", /line 2: rust lint unsafe_code: priority low is not an integer/],
    ["unsafe_code = { level = \"deny\", reason = \"x\" }", /line 2: rust lint unsafe_code: unexpected key reason/],
    ["unsafe_code = { level = \"deny\" priority = 1 }", /line 2: rust lint unsafe_code: unknown level "deny" priority = 1/],
  ];
  for (const [line, expected] of cases) assert.match(readError(`[workspace.lints.rust]\n${line}\n`), expected, line);
});

test("lint layouts the reader cannot interpret are rejected with every line listed", () => {
  const message = readError([
    "[workspace]",
    "lints.clippy.cast_sign_loss = \"deny\"",
    "",
    "[workspace.lints]",
    "rust = { unsafe_code = \"deny\" }",
    "",
    "[workspace.lints.rust]",
    "missing_docs.level = \"warn\"",
    "unsafe_code = [",
    "  \"deny\",",
    "]",
    "",
    "[workspace.lints.clippy.cast_sign_loss]",
    "level = \"deny\"",
  ].join("\n"));
  assert.equal(message, [
    "Cargo.toml [workspace.lints] uses a layout the workspace lint floor cannot read; write each lint on one line of its [workspace.lints.<tool>] table as `name = \"level\"` or `name = { level = \"level\", priority = N }`:",
    "line 2: lints.clippy.cast_sign_loss spells workspace.lints.clippy.cast_sign_loss as a dotted key or inline table",
    "line 5: rust spells workspace.lints.rust as a dotted key or inline table",
    "line 10: cannot read this line of [workspace.lints.rust]",
    "line 11: cannot read this line of [workspace.lints.rust]",
    "line 8: missing_docs.level spells workspace.lints.rust.missing_docs.level as a dotted key or inline table",
    "line 9: rust lint unsafe_code: expected a level string or an inline table on one line",
    "line 13: [workspace.lints.clippy.cast_sign_loss] is not a [workspace.lints.<tool>] table",
  ].join("\n"));
  assert.match(readError("workspace.lints.rust.unsafe_code = \"deny\"\n"), /line 1: workspace\.lints\.rust\.unsafe_code spells workspace\.lints\.rust\.unsafe_code as a dotted key/);
});

test("a malformed manifest fails instead of passing or reporting lints as missing", async () => {
  assert.match(await checkError(`${AT_FLOOR}\n[workspace.lints.rust]\nunsafe_code = "forbid"\n`), /^Cargo\.toml defines \[workspace\.lints\.rust\] twice \(lines 4 and 11\)$/);
  assert.match(await checkError(AT_FLOOR.replace("[workspace.lints.clippy]", "[workspace.lints.clippy]\ncast_sign_loss = 'deny'")), /\[workspace\.lints\.clippy\] defines cast_sign_loss twice/);
  assert.match(await checkError(AT_FLOOR.replace("unsafe_code = \"deny\"", "unsafe_code = \"deny")), /line 5: rust lint unsafe_code: expected a level string/);
});

test("lints are read by tool and lint name with their lines", () => {
  const lints = workspaceLints(AT_FLOOR);
  assert.deepEqual(defined(lints.get("rust")).get("missing_docs"), { level: "warn", line: 6 });
  assert.deepEqual([...defined(lints.get("clippy")).keys()], ["cast_sign_loss"]);
  // Other tables, a package's own [lints] included, are not lint floor input.
  assert.equal(workspaceLints("[lints.rust]\nunsafe_code = \"forbid\"\n").size, 0);
});
