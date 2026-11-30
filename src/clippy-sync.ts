/**
 * The `sync-clippy-contract` mode: opens or refreshes the pull request that
 * brings a repository's managed clippy block in line with the shared contract.
 *
 * The pull request branch is owned by the automation, but maintainers may push
 * violation fixes onto it. An open pull request is therefore only ever moved
 * forward with a new commit computed from the branch's own clippy.toml; the
 * branch is reset to the default branch only when no pull request is open.
 */

import { spawnSync } from "node:child_process";

import { planClippyContract, renderClippyContent } from "./clippy-contract.ts";
import type { ClippyContract, ClippyPlan } from "./clippy-contract.ts";
import type { AutomationConfig } from "./config.ts";
import type { GitHubApi } from "./github-client.ts";
import type { ContentFile } from "./github-types.ts";

/** The branch the synchronization pull request is opened from. */
export const CLIPPY_SYNC_BRANCH = "aster-automation/clippy-contract";

/** The API operations the synchronization uses. */
export type ClippySyncClient = Pick<
  GitHubApi,
  | "owner"
  | "getRepository"
  | "listOpenPullsByHead"
  | "createIssueComment"
  | "updatePull"
  | "getFile"
  | "putFile"
  | "getBranchRef"
  | "resetBranchRef"
  | "createBranchRef"
  | "createPull"
>;

/** Result of one synchronization, discriminated by `outcome`. */
export type ClippySyncResult =
  | { outcome: "clippy_contract_not_configured" | "clippy_contract_in_sync" }
  | {
    /**
     * `closed_stale_clippy_sync_pull`: the default branch is in sync and the
     * open pull request was closed; `updated_clippy_sync_pull`: a commit was
     * added; `clippy_sync_pull_current`: only the description was refreshed;
     * `opened_clippy_sync_pull`: a new pull request was opened.
     */
    outcome: "closed_stale_clippy_sync_pull" | "updated_clippy_sync_pull" | "clippy_sync_pull_current" | "opened_clippy_sync_pull";
    pull: number;
  };

/** Options for {@link syncClippyContractPull}. */
export interface ClippySyncOptions {
  client: ClippySyncClient;
  /** Checkout of the default branch. */
  workspace: string;
  config: AutomationConfig;
  /** The workflow ref, normally `GITHUB_REF`. */
  ref: string | undefined;
  /** Contract to apply; defaults to the bundled one. */
  contract?: ClippyContract | undefined;
  /** Resolves the checked-out commit; replaceable in tests. */
  head?: (workspace: string) => string;
}

// The text of a contents response, or undefined when the file does not exist.
function decodeFile(file: ContentFile | null): string | undefined {
  if (!file) return undefined;
  if (file.type !== "file" || file.encoding !== "base64" || file.content === undefined) throw new Error(`unexpected contents response for ${file.path}`);
  return Buffer.from(file.content, "base64").toString("utf8");
}

function pullBody(plan: ClippyPlan): string {
  const scope = plan.contractVersion === undefined
    ? `no \`${plan.crate}\` in \`Cargo.lock\``
    : plan.contractVersion === "local" ? `the \`${plan.crate}\` workspace member` : `\`${plan.crate}\` ${plan.contractVersion}`;
  return [
    `Synchronizes the managed \`disallowed-methods\` block in \`${plan.path}\` with the shared aster-automation clippy contract for ${scope}.`,
    "",
    "Disallowed entry points:",
    "",
    ...(plan.entries.length > 0 ? plan.entries.map((entry) => `- \`${entry.path}\` — ${entry.reason}`) : ["- none for this version"]),
    "",
    "If `cargo clippy` fails on this pull request, move the reported calls to the named AsterForge primitive, or keep a raw call with `#[expect(clippy::disallowed_methods, reason = \"...\")]`. Fixes can be pushed to this branch; later contract updates are added as new commits and never reset it while the pull request is open.",
    "",
    "Entries outside the managed block are repository-owned and left unchanged.",
  ].join("\n");
}

function workspaceHead(workspace: string): string {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: workspace });
  if (result.status !== 0) throw new Error(`unable to resolve the checked-out commit: ${result.stderr?.toString().trim()}`);
  return result.stdout.toString().trim();
}

/**
 * Runs the `sync-clippy-contract` mode.
 *
 * @returns What changed.
 * @throws Error when not run on the default branch, the checkout cannot be
 *   planned, or the API fails.
 */
export async function syncClippyContractPull({ client, workspace, config, ref, contract, head = workspaceHead }: ClippySyncOptions): Promise<ClippySyncResult> {
  if (!config.clippyContract) return { outcome: "clippy_contract_not_configured" };
  const repository = await client.getRepository();
  const base = repository.default_branch;
  // The plan is computed from the checkout, so it must be the default branch.
  if (ref !== `refs/heads/${base}`) throw new Error(`sync-clippy-contract must run on the default branch ${base}, not ${ref}`);
  const path = config.clippyContract.path;
  const plan = await planClippyContract({ workspace, path, contract });
  const [pull] = await client.listOpenPullsByHead(client.owner, CLIPPY_SYNC_BRANCH);

  if (plan.inSync) {
    if (!pull) return { outcome: "clippy_contract_in_sync" };
    await client.createIssueComment(pull.number, `\`${base}\` already carries the current clippy contract block; closing this synchronization pull request.`);
    await client.updatePull(pull.number, { state: "closed" });
    return { outcome: "closed_stale_clippy_sync_pull", pull: pull.number };
  }

  const title = `chore(lints): sync AsterForge clippy contract${plan.contractVersion && plan.contractVersion !== "local" ? ` (${plan.crate} ${plan.contractVersion})` : ""}`;
  const message = `${title}\n\nGenerated by aster-automation sync-clippy-contract.`;
  if (pull) {
    const file = await client.getFile(path, CLIPPY_SYNC_BRANCH);
    const current = decodeFile(file);
    const next = renderClippyContent(current, plan.entries) ?? "";
    const changed = next !== (current ?? "");
    if (changed) {
      await client.putFile(path, {
        message,
        content: Buffer.from(next).toString("base64"),
        branch: CLIPPY_SYNC_BRANCH,
        ...(file?.sha === undefined ? {} : { sha: file.sha }),
      });
    }
    await client.updatePull(pull.number, { title, body: pullBody(plan) });
    return { outcome: changed ? "updated_clippy_sync_pull" : "clippy_sync_pull_current", pull: pull.number };
  }

  const sha = head(workspace);
  if (await client.getBranchRef(CLIPPY_SYNC_BRANCH)) await client.resetBranchRef(CLIPPY_SYNC_BRANCH, sha);
  else await client.createBranchRef(CLIPPY_SYNC_BRANCH, sha);
  // The branch may already carry the file; replacing it needs its blob sha.
  const file = await client.getFile(path, CLIPPY_SYNC_BRANCH);
  await client.putFile(path, {
    message,
    content: Buffer.from(plan.content ?? "").toString("base64"),
    branch: CLIPPY_SYNC_BRANCH,
    ...(file?.sha === undefined ? {} : { sha: file.sha }),
  });
  const created = await client.createPull({ title, head: CLIPPY_SYNC_BRANCH, base, body: pullBody(plan) });
  return { outcome: "opened_clippy_sync_pull", pull: created.number };
}
