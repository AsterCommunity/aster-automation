import assert from "node:assert/strict";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { loadConfig } from "../src/config.ts";
import { validateRepositoryContract } from "../src/repository-contract.ts";
import type { AutomationConfig } from "../src/config.ts";
import { errorMessage } from "../src/github-client.ts";
import { config } from "./fixture-config.ts";
import { defined } from "./support.ts";

function workflowSource(name: string, pin: string): string {
  return `name: ${name}\nuses: AsterCommunity/aster-automation@${pin}\n`;
}

function diagnosticsSource(names: readonly string[], pin: string): string {
  return `name: CI Diagnostics\non:\n  workflow_run:\n    workflows:\n${names.map((name) => `      - ${name}`).join("\n")}\n      types: [completed]\nuses: AsterCommunity/aster-automation@${pin}\n`;
}

// Builds a minimal tracked git workspace whose workflow files satisfy the
// contract checks, plus the given repository files for the path audit.
async function contractWorkspace({ rules, workflows, files }: {
  rules: AutomationConfig["labels"]["rules"];
  workflows: AutomationConfig["workflows"];
  files: readonly string[];
}): Promise<{ workspace: string; config: AutomationConfig }> {
  const workspace = await mkdtemp(join(tmpdir(), "aster-automation-contract-"));
  const pin = "c".repeat(40);
  const root = join(workspace, ".github", "workflows");
  mkdirSync(root, { recursive: true });
  for (const workflow of workflows) {
    writeFileSync(join(root, `${workflow.name.replaceAll(" ", "-")}.yml`), workflowSource(workflow.name, pin));
  }
  writeFileSync(join(root, "ci-diagnostics.yml"), diagnosticsSource(workflows.map((workflow) => workflow.name), pin));
  for (const file of files) {
    mkdirSync(dirname(join(workspace, file)), { recursive: true });
    writeFileSync(join(workspace, file), "x\n");
  }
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
    writeFileSync(join(workspace, "Cargo.lock"), "version = 4\n\n[[package]]\nname = \"aster_forge_db\"\nversion = \"99.0.0\"\n");
    const enforced = { ...minimal, clippyContract: { path: "clippy.toml" } };
    await assert.rejects(validateRepositoryContract({ workspace, config: enforced }), /clippy\.toml managed disallowed-methods block is out of sync/);
    assert.equal((await validateRepositoryContract({ workspace, config: minimal })).clippyContract, null);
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
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
