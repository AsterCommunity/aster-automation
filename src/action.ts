/**
 * Action entry point: reads the inputs and environment the runner provides,
 * loads the repository configuration and dispatches to one mode. The result
 * is printed as one JSON line and appended to the job summary.
 */

import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { runAiAttribution } from "./ai-attribution.ts";
import { runCiDiagnostics } from "./ci-diagnostics.ts";
import { syncClippyContractPull } from "./clippy-sync.ts";
import { loadConfig } from "./config.ts";
import { runContributorNotice } from "./contributor-notice.ts";
import { runForgeAdoption } from "./forge-adoption.ts";
import { GitHubClient } from "./github-client.ts";
import { decodeActionEvent } from "./github-types.ts";
import { runPrAutomation } from "./pr-automation.ts";
import { updateReadiness } from "./pr-readiness.ts";
import { validateRepositoryContract } from "./repository-contract.ts";
import { reconcileRepository, updateMilestoneDashboard } from "./repository-reconcile.ts";
import { checkTestOnlyFeatures } from "./test-only-features.ts";

/** Modes that only read the checkout and need no token or event. */
const OFFLINE_MODES = ["validate-config", "validate-repository"] as const;

/** Modes that call the GitHub API for the triggering event. */
const API_MODES = [
  "pr-automation",
  "ci-diagnostics",
  "pr-readiness",
  "ai-attribution",
  "contributor-notice",
  "reconcile-repository",
  "milestone-dashboard",
  "sync-clippy-contract",
  "forge-adoption-issues",
] as const;

type OfflineMode = typeof OFFLINE_MODES[number];
type ApiMode = typeof API_MODES[number];

function isOfflineMode(mode: string): mode is OfflineMode {
  return OFFLINE_MODES.some((candidate) => candidate === mode);
}

function isApiMode(mode: string): mode is ApiMode {
  return API_MODES.some((candidate) => candidate === mode);
}

// The runner exposes `with:` inputs as `INPUT_<NAME>` with the name upper-cased.
function input(name: string): string {
  return process.env[`INPUT_${name.toUpperCase()}`] || "";
}

// Boolean inputs follow the YAML spelling the workflow passes through.
function booleanInput(name: string): boolean {
  const value = input(name);
  if (value === "" || value === "false") return false;
  if (value === "true") return true;
  throw new Error(`input ${name.toLowerCase()} must be true or false`);
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function runOffline(mode: OfflineMode, config: Awaited<ReturnType<typeof loadConfig>>): Promise<unknown> {
  switch (mode) {
    case "validate-config":
      return { outcome: "validated_config" };
    case "validate-repository":
      return validateRepositoryContract({ workspace: requireEnv("GITHUB_WORKSPACE"), config });
  }
}

// Every mode other than the offline ones reads the event and needs a token;
// both are checked before the mode name, as the runner reports them first.
async function runWithApi(mode: string, config: Awaited<ReturnType<typeof loadConfig>>): Promise<unknown> {
  const eventSource: unknown = JSON.parse(await readFile(requireEnv("GITHUB_EVENT_PATH"), "utf8"));
  const event = decodeActionEvent(eventSource, "event");
  const client = new GitHubClient({
    token: input("TOKEN"),
    repository: process.env["GITHUB_REPOSITORY"],
    apiUrl: process.env["GITHUB_API_URL"],
  });
  if (!isApiMode(mode)) throw new Error(`unsupported automation mode: ${mode}`);
  switch (mode) {
    case "pr-automation":
      return runPrAutomation({ client, event, config });
    case "ci-diagnostics":
      return runCiDiagnostics({ client, event, config });
    case "reconcile-repository":
      return reconcileRepository({ client, config });
    case "milestone-dashboard":
      return updateMilestoneDashboard(client, config);
    case "sync-clippy-contract":
      return syncClippyContractPull({ client, workspace: requireEnv("GITHUB_WORKSPACE"), config, ref: process.env["GITHUB_REF"] });
    case "forge-adoption-issues":
      // The subscribers are other repositories, each reached with its own client.
      return runForgeAdoption({
        config,
        workspace: requireEnv("GITHUB_WORKSPACE"),
        repository: requireEnv("GITHUB_REPOSITORY"),
        serverUrl: process.env["GITHUB_SERVER_URL"],
        dryRun: booleanInput("DRY-RUN"),
        clientFor: (repository) => new GitHubClient({ token: input("TOKEN"), repository, apiUrl: process.env["GITHUB_API_URL"] }),
      });
    case "pr-readiness": {
      const number = Number(event.inputs?.pull_request_number || event.pull_request?.number);
      if (!Number.isInteger(number) || number <= 0) throw new Error("pr-readiness requires a positive pull_request_number");
      return updateReadiness(client, { number }, config);
    }
    case "ai-attribution": {
      const number = Number(event.inputs?.pull_request_number || event.pull_request?.number);
      if (!Number.isInteger(number) || number <= 0) throw new Error("ai-attribution requires a positive pull_request_number");
      return runAiAttribution({ client, number, config, workspace: requireEnv("GITHUB_WORKSPACE") });
    }
    case "contributor-notice": {
      const number = Number(event.inputs?.pull_request_number || event.pull_request?.number);
      if (!Number.isInteger(number) || number <= 0) throw new Error("contributor-notice requires a positive pull_request_number");
      return runContributorNotice({ client, number, config, workspace: requireEnv("GITHUB_WORKSPACE") });
    }
  }
}

// Checks a workspace that exists only during the job, such as a generated
// template, so the path may lie outside the checkout, and the caller needs no
// automation configuration.
function checkManifest(): ReturnType<typeof checkTestOnlyFeatures> {
  const manifestPath = input("MANIFEST-PATH");
  if (!manifestPath) throw new Error("check-test-only-features requires the manifest-path input");
  return checkTestOnlyFeatures({ manifestPath: resolve(requireEnv("GITHUB_WORKSPACE"), manifestPath) });
}

async function run(mode: string): Promise<unknown> {
  if (mode === "check-test-only-features") return checkManifest();
  const config = await loadConfig({
    workspace: process.env["GITHUB_WORKSPACE"],
    configPath: input("CONFIG-PATH") || ".github/aster-automation.json",
  });
  return isOfflineMode(mode) ? runOffline(mode, config) : runWithApi(mode, config);
}

const result = await run(input("MODE"));

process.stdout.write(`${JSON.stringify(result)}\n`);
const summary = process.env["GITHUB_STEP_SUMMARY"];
if (summary) {
  await appendFile(summary, `## AsterCommunity Automation\n\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`\n`);
}
