import assert from "node:assert/strict";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { loadConfig } from "../src/config.ts";
import { automationPinIssue, validateRepositoryContract } from "../src/repository-contract.ts";
import type { AutomationConfig } from "../src/config.ts";
import { errorMessage } from "../src/github-client.ts";
import { config } from "./fixture-config.ts";
import { defined } from "./support.ts";

// A workflow that runs for pull requests on exactly `paths`; `["**"]` is
// written as a trigger without a paths filter.
function workflowSource(name: string, pin: string, paths: readonly string[]): string {
  const trigger = paths.length === 1 && paths[0] === "**"
    ? "  pull_request:\n"
    : `  pull_request:\n    paths:\n${paths.map((path) => `      - '${path}'`).join("\n")}\n`;
  return `name: ${name}\non:\n  push:\n    branches: [main]\n${trigger}uses: AsterCommunity/aster-automation@${pin}\n`;
}

function diagnosticsSource(names: readonly string[], pin: string): string {
  return `name: CI Diagnostics\non:\n  workflow_run:\n    workflows:\n${names.map((name) => `      - ${name}`).join("\n")}\n      types: [completed]\nuses: AsterCommunity/aster-automation@${pin}\n`;
}

// Builds a minimal tracked git workspace whose workflow files satisfy the
// contract checks, plus the given repository files for the path audit.
// `sources` overrides the generated file of a workflow, keyed by its name;
// `pin` is the automation pin of the generated files.
async function contractWorkspace({ rules, workflows, files, sources = {}, pin = "c".repeat(40) }: {
  rules: AutomationConfig["labels"]["rules"];
  workflows: AutomationConfig["workflows"];
  files: readonly string[];
  sources?: Readonly<Record<string, string>>;
  pin?: string;
}): Promise<{ workspace: string; config: AutomationConfig }> {
  const workspace = await mkdtemp(join(tmpdir(), "aster-automation-contract-"));
  const root = join(workspace, ".github", "workflows");
  mkdirSync(root, { recursive: true });
  for (const workflow of workflows) {
    const source = sources[workflow.name] ?? workflowSource(workflow.name, pin, workflow.paths);
    writeFileSync(join(root, `${workflow.name.replaceAll(" ", "-")}.yml`), source);
  }
  writeFileSync(join(root, "ci-diagnostics.yml"), diagnosticsSource(workflows.map((workflow) => workflow.name), pin));
  for (const file of files) {
    mkdirSync(dirname(join(workspace, file)), { recursive: true });
    writeFileSync(join(workspace, file), "x\n");
  }
  if (config.aiAttribution) writeFileSync(join(workspace, config.aiAttribution.policyPath), "Contributors remain responsible.\n");
  if (config.contributorNotice) writeFileSync(join(workspace, config.contributorNotice.noticePath), "Before you continue.\n");
  execFileSync("git", ["init", "-q"], { cwd: workspace });
  execFileSync("git", ["add", "-A"], { cwd: workspace });
  const minimal = { ...config, labels: { ...config.labels, rules }, workflows };
  return { workspace, config: minimal };
}

test("repository contract validates workflow names, diagnostics subscriptions, and shared pin", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**", "README.md"] }],
    workflows: [
      { name: "W", paths: ["src/live.rs"] },
      { name: "V", paths: ["README.md"] },
    ],
    files: ["README.md", "src/live.rs"],
  });
  try {
    const result = await validateRepositoryContract({ workspace, config: minimal });
    assert.equal(result.outcome, "validated_repository_contract");
    assert.equal(result.mutableActionPins.length, 0);
    assert.equal(result.deadPathPatterns, 0);
    assert.match(defined(result.automationPin), /^[0-9a-f]{40}$/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract reports path patterns that match no tracked file", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**", "gone/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs", "phantom.rs"] }],
    files: ["src/live.rs"],
  });
  try {
    await assert.rejects(
      validateRepositoryContract({ workspace, config: minimal }),
      (error: unknown) => {
        const message = errorMessage(error);
        assert.match(message, /automation paths match no tracked files/);
        assert.match(message, /gone\/\*\* \(label: Live\)/);
        assert.match(message, /phantom\.rs \(workflow: W\)/);
        assert.doesNotMatch(message, /src\/\*\*/);
        return true;
      },
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract enforces the opt-in clippy contract", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
  });
  try {
    writeFileSync(join(workspace, "Cargo.lock"), "version = 4\n\n[[package]]\nname = \"aster_forge_db\"\nversion = \"99.0.0\"\n\n[[package]]\nname = \"sea-orm\"\nversion = \"9.9.9\"\n\n[[package]]\nname = \"sea-orm-migration\"\nversion = \"9.9.9\"\n");
    const enforced = { ...minimal, clippyContract: { path: "clippy.toml" } };
    await assert.rejects(validateRepositoryContract({ workspace, config: enforced }), /clippy\.toml managed disallowed-methods block is out of sync/);
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).clippyContract, null);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract runs the opt-in cargo-deny bans check", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
  });
  try {
    writeFileSync(join(workspace, "deny.toml"), "[bans]\nmultiple-versions = \"warn\"\n");
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).cargoDenyBans, null);
    await assert.rejects(
      validateRepositoryContract({ workspace, config: { ...minimal, cargoDenyBans: {} } }),
      /deny\.toml is below the AsterCommunity cargo-deny bans contract .*\ndeny\.toml \[bans\] does not deny dotenvy; add:\n\[\[bans\.deny\]\]\nname = "dotenvy"\nwrappers = \["sea-orm-cli", "sea-orm-migration", "sqlx-macros-core", "sqlx-mysql", "sqlx-postgres"\]/,
    );
    writeFileSync(join(workspace, "deny.toml"), [
      "[bans]",
      "multiple-versions = \"warn\"",
      "",
      "[[bans.deny]]",
      "name = \"dotenvy\"",
      "wrappers = [\"sea-orm-cli\", \"sea-orm-migration\", \"sqlx-macros-core\", \"sqlx-mysql\", \"sqlx-postgres\"]",
      "",
    ].join("\n"));
    assert.deepEqual((await validateRepositoryContract({ workspace, config: { ...minimal, cargoDenyBans: {} } })).cargoDenyBans, {
      outcome: "validated_cargo_deny_bans",
      path: "deny.toml",
      checked: 1,
    });
    // A configured path is read instead of the root deny.toml.
    await assert.rejects(
      validateRepositoryContract({ workspace, config: { ...minimal, cargoDenyBans: { path: "config/deny.toml" } } }),
      /^Error: cargo-deny bans: config\/deny\.toml does not exist$/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract runs the opt-in codecov contract check", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
  });
  try {
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).codecovContract, null);
    await assert.rejects(
      validateRepositoryContract({ workspace, config: { ...minimal, codecovContract: {} } }),
      /^Error: codecov contract: codecov\.yml does not exist$/,
    );
    writeFileSync(join(workspace, "codecov.yml"), "codecov:\n  require_ci_to_pass: false\n");
    await assert.rejects(
      validateRepositoryContract({ workspace, config: { ...minimal, codecovContract: {} } }),
      /codecov\.yml differs from the shared AsterCommunity codecov contract \(.*\); run `node scripts\/codecov-contract\.ts sync <repository>`/,
    );
    writeFileSync(join(workspace, "codecov.yml"), await readFile(fileURLToPath(new URL("../contracts/codecov.yml", import.meta.url)), "utf8"));
    assert.deepEqual((await validateRepositoryContract({ workspace, config: { ...minimal, codecovContract: {} } })).codecovContract, {
      outcome: "validated_codecov_contract",
      path: "codecov.yml",
    });
    // A configured path is read instead of the root codecov.yml.
    await assert.rejects(
      validateRepositoryContract({ workspace, config: { ...minimal, codecovContract: { path: ".github/codecov.yml" } } }),
      /^Error: codecov contract: \.github\/codecov\.yml does not exist$/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract runs the opt-in message classification guard", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
  });
  try {
    const source = "fn kind(error: &Error) -> bool {\n    error.to_string().contains(\"429\")\n}\n";
    writeFileSync(join(workspace, "src", "live.rs"), source);
    execFileSync("git", ["add", "-A"], { cwd: workspace });
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).messageClassification, null);
    const guarded = { ...minimal, messageClassificationGuard: { paths: ["src/**/*.rs"] } };
    await assert.rejects(validateRepositoryContract({ workspace, config: guarded }), (error: unknown) => {
      const message = errorMessage(error);
      assert.match(message, /message classification guard failed \(https:\/\/github\.com\/AsterCommunity\/aster-automation\/blob\/main\/README\.md#message-classification-guard\)/);
      assert.match(message, /src\/live\.rs:2: classifies an error by its message text: error\.to_string\(\)\.contains\("429"\) \[\.to_string\(\) \.contains\(\]/);
      return true;
    });
    writeFileSync(join(workspace, "src", "live.rs"), `// aster-allow(message-classification): provider reports no status code (#1)\n${source}`);
    const result = await validateRepositoryContract({ workspace, config: guarded });
    assert.deepEqual(result.messageClassification, { outcome: "validated_message_classification", files: 1, allowed: 1 });
    const dead = { ...minimal, messageClassificationGuard: { paths: ["src/**/*.rs", "crates/*/src/**/*.rs"] } };
    await assert.rejects(validateRepositoryContract({ workspace, config: dead }), /messageClassificationGuard paths match no tracked Rust files: crates\/\*\/src\/\*\*\/\*\.rs/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract runs the opt-in test-only feature guard on the configured manifest", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
  });
  const fixtures = fileURLToPath(new URL("fixtures", import.meta.url));
  try {
    cpSync(join(fixtures, "repository", "vendor"), join(workspace, "vendor"), { recursive: true });
    cpSync(join(fixtures, "test-only-features-violation"), join(workspace, "rust"), { recursive: true });
    writeFileSync(join(workspace, "rust", ".cargo", "config.toml"), "[source.crates-io]\nreplace-with = \"vendored\"\n\n[source.vendored]\ndirectory = \"../vendor\"\n");
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).testOnlyFeatures, null);
    const guarded = { ...minimal, testOnlyFeatureGuard: { manifestPath: "rust/Cargo.toml" } };
    await assert.rejects(
      validateRepositoryContract({ workspace, config: guarded }),
      /test-only features reach a shipping build .*\nviolation: aster_forge_db 0\.1\.0-alpha\.6 feature "test-support" via violation\/default -> violation v0\.1\.0 -> aster_forge_db\/test-support$/s,
    );
    // The root has no Cargo.toml.
    await assert.rejects(validateRepositoryContract({ workspace, config: { ...minimal, testOnlyFeatureGuard: {} } }), /cargo metadata failed/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract enforces the opt-in workspace lint floor on the configured manifest", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
  });
  try {
    mkdirSync(join(workspace, "rust"));
    writeFileSync(join(workspace, "rust", "Cargo.toml"), "[workspace.lints.rust]\nunsafe_code = \"warn\"\n");
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).workspaceLintFloor, null);
    const floored = { ...minimal, workspaceLintFloor: { manifestPath: "rust/Cargo.toml" } };
    await assert.rejects(validateRepositoryContract({ workspace, config: floored }), (error: unknown) => {
      const message = errorMessage(error);
      assert.match(message, /^rust\/Cargo\.toml \[workspace\.lints\] is below the AsterCommunity lint floor \(https:\/\/github\.com\/AsterCommunity\/aster-automation\/blob\/main\/README\.md#workspace-lint-floor\)/);
      assert.match(message, /\n\[workspace\.lints\.rust\] unsafe_code is "warn"; raise it to "deny" or stricter\n/);
      assert.match(message, /\n\[workspace\.lints\.clippy\] cast_sign_loss is missing; add cast_sign_loss = "deny" or stricter/);
      return true;
    });
    // The root has no Cargo.toml.
    await assert.rejects(validateRepositoryContract({ workspace, config: { ...minimal, workspaceLintFloor: {} } }), /^Error: workspace lint floor: Cargo\.toml does not exist$/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract runs the opt-in clock reading guard once aster_forge_db 0.1.0-beta.1 is locked", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
  });
  const lockfile = (version: string) => `version = 4\n\n[[package]]\nname = "aster_forge_db"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
  try {
    const source = "async fn claim(txn: &impl InTransaction, clock: &Clock) -> Result<()> {\n    let now = clock.now_unlocked(WaitBound::NoLock)?;\n    write(txn, now).await\n}\n";
    writeFileSync(join(workspace, "src", "live.rs"), source);
    execFileSync("git", ["add", "-A"], { cwd: workspace });
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).clockReadings, null);
    const guarded = { ...minimal, clockReadingGuard: { paths: ["src/**/*.rs"] } };
    // No Cargo.lock, then an older aster_forge_db: the guard is off.
    assert.deepEqual((await validateRepositoryContract({ workspace, config: guarded })).clockReadings, {
      outcome: "validated_clock_readings",
      gate: { crate: "aster_forge_db", since: "0.1.0-beta.1", version: null, applies: false },
      files: 0,
      allowed: 0,
    });
    writeFileSync(join(workspace, "Cargo.lock"), lockfile("0.1.0-alpha.6"));
    assert.equal((await validateRepositoryContract({ workspace, config: guarded })).clockReadings?.gate.applies, false);
    writeFileSync(join(workspace, "Cargo.lock"), lockfile("0.1.0-beta.1"));
    await assert.rejects(validateRepositoryContract({ workspace, config: guarded }), (error: unknown) => {
      const message = errorMessage(error);
      assert.match(message, /clock reading guard failed \(https:\/\/github\.com\/AsterCommunity\/aster-automation\/blob\/main\/README\.md#clock-reading-guard\)/);
      assert.match(message, /src\/live\.rs:2: G1 unlocked clock reading in transaction code: in a function that takes a transaction \(`txn: &impl InTransaction`\), in fn claim: let now = clock\.now_unlocked\(WaitBound::NoLock\)\?;/);
      return true;
    });
    const allow = [{ path: "src/live.rs", function: "claim", rule: "G1" as const, reason: "the only write is a new row nobody else holds" }];
    const allowed = { ...minimal, clockReadingGuard: { paths: ["src/**/*.rs"], allow } };
    assert.deepEqual((await validateRepositoryContract({ workspace, config: allowed })).clockReadings, {
      outcome: "validated_clock_readings",
      gate: { crate: "aster_forge_db", since: "0.1.0-beta.1", version: "0.1.0-beta.1", applies: true },
      files: 1,
      allowed: 1,
    });
    writeFileSync(join(workspace, "src", "live.rs"), "async fn claim(txn: &impl InTransaction, clock: &Clock, held: &Locked<Model>) -> Result<()> {\n    write(txn, clock.now(held)?).await\n}\n");
    await assert.rejects(validateRepositoryContract({ workspace, config: allowed }), /clockReadingGuard\.allow entry src\/live\.rs fn claim G1 matches no finding; remove it/);
    const dead = { ...minimal, clockReadingGuard: { paths: ["crates/*/src/**/*.rs"] } };
    await assert.rejects(validateRepositoryContract({ workspace, config: dead }), /clockReadingGuard paths match no tracked Rust files: crates\/\*\/src\/\*\*\/\*\.rs/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

// The same layout the Self-test workflow gives the action on a real runner.
test("the committed fixture repository satisfies the contract", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "aster-automation-fixture-"));
  try {
    cpSync(fileURLToPath(new URL("fixtures/repository", import.meta.url)), workspace, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    execFileSync("git", ["add", ".github", "src"], { cwd: workspace });
    const fixture = await loadConfig({ workspace, configPath: ".github/aster-automation.json" });
    const result = await validateRepositoryContract({ workspace, config: fixture });
    assert.equal(result.outcome, "validated_repository_contract");
    assert.equal(result.deadPathPatterns, 0);
    assert.deepEqual(result.mutableActionPins, []);
    assert.deepEqual(result.messageClassification, { outcome: "validated_message_classification", files: 1, allowed: 1 });
    // The fixture locks aster_forge_db 0.1.0-alpha.6, before the release the guard applies to.
    assert.deepEqual(result.clockReadings, {
      outcome: "validated_clock_readings",
      gate: { crate: "aster_forge_db", since: "0.1.0-beta.1", version: "0.1.0-alpha.6", applies: false },
      files: 0,
      allowed: 0,
    });
    assert.deepEqual(result.testOnlyFeatures, {
      outcome: "validated_test_only_features",
      members: 1,
      excluded: [],
      checked: [{ crate: "aster_forge_db", version: "0.1.0-alpha.6", local: false, spec: "aster_forge_db", features: ["test-support", "database-container-tests"] }],
      // The fixture depends on aster_forge_db only; the other contract crates are not locked.
      skipped: [
        { crate: "aster_forge_db_migration", features: ["test-support", "database-container-tests"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_audit", features: ["database-container-tests"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_mail", features: ["database-container-tests"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_tasks", features: ["database-container-tests"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_config", features: ["database-container-tests"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_runtime", features: ["database-container-tests"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_auth", features: ["test-support", "database-container-tests", "login-backoff-redis-tests"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_middleware", features: ["shared-rate-limit-redis-tests"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_logging", features: ["test-support"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_mail", features: ["test-support"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_config", features: ["test-support", "test-support-notification"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_tasks", features: ["test-support"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_runtime", features: ["test-support"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_audit", features: ["test-support"], reason: "not in Cargo.lock" },
        { crate: "aster_forge_cache", features: ["test-support"], reason: "not in Cargo.lock" },
        { crate: "tokio", features: ["test-util"], reason: "not in Cargo.lock" },
      ],
    });
    assert.deepEqual(result.workspaceLintFloor, { outcome: "validated_workspace_lints", manifestPath: "Cargo.toml", checked: 18 });
    assert.deepEqual(result.cargoDenyBans, { outcome: "validated_cargo_deny_bans", path: "deny.toml", checked: 1 });
    assert.deepEqual(result.codecovContract, { outcome: "validated_codecov_contract", path: "codecov.yml" });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

const PIN = "c".repeat(40);

// Runs the contract on a workspace and returns the rejection message.
async function contractError(input: Parameters<typeof contractWorkspace>[0]): Promise<string> {
  const { workspace, config: minimal } = await contractWorkspace(input);
  try {
    let message = "";
    await assert.rejects(validateRepositoryContract({ workspace, config: minimal }), (error: unknown) => {
      message = errorMessage(error);
      return true;
    });
    return message;
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

test("repository contract rejects a configured workflow without a workflow file", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
  });
  try {
    const missing = { ...minimal, workflows: [...minimal.workflows, { name: "Ghost", paths: ["src/live.rs"] }] };
    await assert.rejects(validateRepositoryContract({ workspace, config: missing }), /configured workflows do not exist: Ghost/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract rejects a configured workflow that never runs for pull requests", async () => {
  const message = await contractError({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "Release", paths: ["src/live.rs"] }, { name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
    sources: { Release: `name: Release\non:\n  push:\n    tags: ['v*']\n  workflow_dispatch:\nuses: AsterCommunity/aster-automation@${PIN}\n` },
  });
  assert.match(message, /^configured workflows disagree with their pull-request triggers: /);
  assert.match(message, /Release \(Release\.yml\): has no pull_request or pull_request_target trigger, so PR Gate would wait for it forever/);
  assert.doesNotMatch(message, /W \(/);
});

test("repository contract lists every path that only the config or only the workflow has", async () => {
  const message = await contractError({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [
      { name: "W", paths: ["src/live.rs", "src/config-only.rs"] },
      { name: "V", paths: ["src/live.rs"] },
    ],
    files: ["src/live.rs", "src/config-only.rs", "build.rs", "deny.toml"],
    sources: {
      W: `name: W\non:\n  pull_request:\n    paths:\n      - 'src/live.rs'\n      - 'build.rs'\nuses: AsterCommunity/aster-automation@${PIN}\n`,
      V: `name: V\non:\n  pull_request:\n    paths: [src/live.rs, "deny.toml"]\nuses: AsterCommunity/aster-automation@${PIN}\n`,
    },
  });
  assert.match(message, /W \(W\.yml\): paths only in the workflow: build\.rs/);
  assert.match(message, /W \(W\.yml\): paths only in the config: src\/config-only\.rs/);
  assert.match(message, /V \(V\.yml\): paths only in the workflow: deny\.toml/);
  assert.doesNotMatch(message, /V \(V\.yml\): paths only in the config/);
});

test("repository contract compares paths as a set and reads aliased pull_request paths", async () => {
  const source = [
    "name: W",
    "on:",
    "  push:",
    "    paths: &paths",
    "      - 'b/**'",
    "      - 'a/**'",
    "  pull_request:",
    "    paths: *paths",
    `uses: AsterCommunity/aster-automation@${PIN}`,
    "",
  ].join("\n");
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["a/**"] }],
    workflows: [{ name: "W", paths: ["a/**", "b/**"] }],
    files: ["a/x", "b/x"],
    sources: { W: source },
  });
  try {
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).outcome, "validated_repository_contract");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract writes a workflow without a paths filter as **", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["**"] }],
    files: ["src/live.rs"],
  });
  try {
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).outcome, "validated_repository_contract");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
  const message = await contractError({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
    sources: { W: `name: W\non: [push, pull_request]\nuses: AsterCommunity/aster-automation@${PIN}\n` },
  });
  assert.match(message, /W \(W\.yml\): runs for every pull request \(no paths filter\), so its rule paths must be exactly \["\*\*"\]/);
});

test("repository contract accepts pull_request_target as a pull-request trigger", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
    sources: { W: `name: W\non:\n  pull_request_target:\n    paths: ['src/live.rs']\nuses: AsterCommunity/aster-automation@${PIN}\n` },
  });
  try {
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).outcome, "validated_repository_contract");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract ignores push-only workflows that have no rule", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
  });
  try {
    const root = join(workspace, ".github", "workflows");
    writeFileSync(join(root, "release.yml"), `name: Release\non:\n  push:\n    tags: ['v*']\nuses: AsterCommunity/aster-automation@${PIN}\n`);
    writeFileSync(join(root, "docs.yml"), `name: Deploy Documentation\non:\n  release:\n  workflow_dispatch:\n`);
    const result = await validateRepositoryContract({ workspace, config: minimal });
    assert.equal(result.outcome, "validated_repository_contract");
    assert.equal(result.workflowCount, 4);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract rejects an unreadable trigger and duplicate workflow names", async () => {
  const ignored = await contractError({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
    sources: { W: `name: W\non:\n  pull_request:\n    paths-ignore: ['docs/**']\nuses: AsterCommunity/aster-automation@${PIN}\n` },
  });
  assert.match(ignored, /W \(W\.yml\): cannot read its pull-request trigger: on\.pull_request uses paths-ignore/);
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
  });
  try {
    writeFileSync(join(workspace, ".github", "workflows", "copy.yml"), workflowSource("W", PIN, ["src/live.rs"]));
    await assert.rejects(validateRepositoryContract({ workspace, config: minimal }), /W: several workflow files have this name \(W\.yml, copy\.yml\)/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

const PIN_FORMS = /use a full 40-character commit SHA, a release tag vMAJOR\.MINOR \(such as v0\.1\) or vMAJOR\.MINOR\.PATCH \(such as v0\.1\.0\)$/;

test("repository contract accepts a full SHA, a minor release tag or an exact release tag as the shared pin", async () => {
  for (const pin of [PIN, "v0.1", "v0.1.0", "v12.34", "v1.20.300"]) {
    const { workspace, config: minimal } = await contractWorkspace({
      rules: [{ label: "Live", paths: ["src/**"] }],
      workflows: [{ name: "W", paths: ["src/live.rs"] }],
      files: ["src/live.rs"],
      pin,
    });
    try {
      const result = await validateRepositoryContract({ workspace, config: minimal });
      assert.equal(result.automationPin, pin);
      // The automation's own pin is never reported as a mutable action pin.
      assert.deepEqual(result.mutableActionPins, []);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }
});

test("repository contract still reports other actions pinned by tag", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
    sources: { W: `${workflowSource("W", "v0.1", ["src/live.rs"])}uses: actions/checkout@v6\n` },
    pin: "v0.1",
  });
  try {
    const result = await validateRepositoryContract({ workspace, config: minimal });
    assert.equal(result.automationPin, "v0.1");
    assert.deepEqual(result.mutableActionPins, [{ file: "W.yml", pin: "v6" }]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract rejects branches, short SHAs and other pin shapes with the accepted forms", async () => {
  for (const pin of ["main", "v0", "v0.1-rc", "v0.1.0-rc.1", "v0.1.0.1", "0.1", "V0.1", "c".repeat(7), "c".repeat(39), "C".repeat(40)]) {
    const message = await contractError({
      rules: [{ label: "Live", paths: ["src/**"] }],
      workflows: [{ name: "W", paths: ["src/live.rs"] }],
      files: ["src/live.rs"],
      pin,
    });
    assert.ok(message.startsWith(`automation pin "${pin}" is not an accepted pin; `), message);
    assert.match(message, PIN_FORMS);
  }
});

test("repository contract rejects callers that do not share one pin", async () => {
  for (const other of [PIN, "v0.1.0", "main"]) {
    const message = await contractError({
      rules: [{ label: "Live", paths: ["src/**"] }],
      workflows: [{ name: "W", paths: ["src/live.rs"] }],
      files: ["src/live.rs"],
      sources: { W: workflowSource("W", other, ["src/live.rs"]) },
      pin: "v0.1",
    });
    assert.ok(message.startsWith(`automation callers must share one pin, found ${[other, "v0.1"].sort().join(", ")}; use the same pin in every caller: `), message);
  }
});

test("repository contract reads quoted automation callers", async () => {
  const quoted = (pin: string, quote: string): string =>
    workflowSource("W", "x", ["src/live.rs"]).replace("AsterCommunity/aster-automation@x", `${quote}AsterCommunity/aster-automation@${pin}${quote}`);
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
    sources: { W: quoted("v0.1", "'") },
    pin: "v0.1",
  });
  try {
    const result = await validateRepositoryContract({ workspace, config: minimal });
    assert.equal(result.automationPin, "v0.1");
    assert.deepEqual(result.mutableActionPins, []);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
  for (const quote of ["'", '"']) {
    const branch = await contractError({
      rules: [{ label: "Live", paths: ["src/**"] }],
      workflows: [{ name: "W", paths: ["src/live.rs"] }],
      files: ["src/live.rs"],
      sources: { W: quoted("main", quote) },
      pin: "v0.1",
    });
    assert.ok(branch.startsWith("automation callers must share one pin, found main, v0.1; "), branch);
  }
});

test("repository contract reads a plain automation pin whole and ignores commented callers", async () => {
  const caller = (uses: string): string =>
    workflowSource("W", "x", ["src/live.rs"]).replace("uses: AsterCommunity/aster-automation@x", uses);
  const suffixed = await contractError({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
    sources: { W: caller("uses: AsterCommunity/aster-automation@v0.1'backup") },
    pin: "v0.1",
  });
  assert.ok(suffixed.startsWith("automation callers must share one pin, found v0.1, v0.1'backup; "), suffixed);
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
    sources: { W: caller("# uses: 'AsterCommunity/aster-automation@main'\nuses: AsterCommunity/aster-automation@v0.1 # uses: 'AsterCommunity/aster-automation@main'") },
    pin: "v0.1",
  });
  try {
    const result = await validateRepositoryContract({ workspace, config: minimal });
    assert.equal(result.automationPin, "v0.1");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract names the workflow whose uses value it cannot read", async () => {
  const message = await contractError({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
    sources: { W: workflowSource("W", "x", ["src/live.rs"]).replace("uses: AsterCommunity/aster-automation@x", "uses: 'AsterCommunity/aster-automation@v0.1' junk") },
    pin: "v0.1",
  });
  assert.match(message, /^W\.yml: cannot read its uses: references: uses has an unterminated quoted scalar/);
});

test("a repository without an automation caller has no pin", () => {
  assert.match(defined(automationPinIssue(new Set())), /^no workflow calls AsterCommunity\/aster-automation; pin it to a full 40-character commit SHA/);
  assert.equal(automationPinIssue(new Set(["v0.1"])), undefined);
});

test("repository contract requires the aiAttribution policy file to be tracked", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
  });
  try {
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).automationPin, "c".repeat(40));
    execFileSync("git", ["rm", "--cached", "-q", config.aiAttribution?.policyPath ?? ".github/ai-policy.md"], { cwd: workspace });
    await assert.rejects(
      validateRepositoryContract({ workspace, config: minimal }),
      /aiAttribution\.policyPath matches no tracked file/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repository contract requires the contributorNotice file to be tracked", async () => {
  const { workspace, config: minimal } = await contractWorkspace({
    rules: [{ label: "Live", paths: ["src/**"] }],
    workflows: [{ name: "W", paths: ["src/live.rs"] }],
    files: ["src/live.rs"],
  });
  try {
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).automationPin, "c".repeat(40));
    execFileSync("git", ["rm", "--cached", "-q", config.contributorNotice?.noticePath ?? ".github/contributor-notice.md"], { cwd: workspace });
    await assert.rejects(
      validateRepositoryContract({ workspace, config: minimal }),
      /contributorNotice\.noticePath matches no tracked file/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
