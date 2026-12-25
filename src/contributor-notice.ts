/**
 * The contributor notice: one comment on a newly opened pull request that
 * tells its author the repository's own contribution requirements, project
 * status or maintenance state.
 *
 * The repository owns the text in a tracked markdown file; the mode reads it
 * from the trusted default-branch checkout and posts it verbatim. The comment
 * is deterministic and idempotent per pull request: a rerun over an unchanged
 * notice writes nothing, and a changed notice updates the automation's own
 * comment in place instead of posting another. Only a bot-authored comment
 * that starts with the marker counts as the automation's own.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { AutomationConfig } from "./config.ts";
import type { GitHubApi } from "./github-client.ts";

/** First line of the notice comment; identifies the automation's own comment. */
export const NOTICE_MARKER = "<!-- aster-automation: contributor-notice -->";

/** GitHub caps pull request comments well below this; a runaway notice throws. */
const MAX_NOTICE_CHARS = 50_000;

/** The facts of one notice run over one pull request. */
export type ContributorNoticeOutcome = {
  outcome: "contributor_notice";
  /** The pull request number. */
  pull: number;
  /** The head sha when the notice was evaluated. */
  sha: string;
  /**
   * `posted`: a new comment was created. `updated`: the automation's earlier
   * comment had outdated text and was rewritten in place. `current`: the
   * automation's comment already carries the current notice text.
   */
  action: "posted" | "updated" | "current";
};

/**
 * Renders the notice comment body: the marker line, a blank line, then the
 * repository's notice verbatim. Deterministic, so body equality decides
 * whether the automation's comment is already current.
 *
 * @param notice - The repository's notice text; must be non-empty.
 * @returns The comment body.
 */
export function renderNoticeBody(notice: string): string {
  return `${NOTICE_MARKER}\n\n${notice.trimEnd()}`;
}

/**
 * Reads the repository-owned notice file.
 *
 * @param workspace - Repository checkout, normally `GITHUB_WORKSPACE`.
 * @param noticePath - Repository-relative notice path from the configuration.
 * @returns The notice text.
 * @throws Error when the file cannot be read, is empty, or exceeds the
 *   comment budget.
 */
async function readNotice(workspace: string, noticePath: string): Promise<string> {
  const notice = await readFile(join(workspace, noticePath), "utf8");
  if (notice.length > MAX_NOTICE_CHARS) {
    throw new Error(`${noticePath} is too large to post as a comment (${notice.length} characters)`);
  }
  if (notice.trim() === "") throw new Error(`${noticePath} is empty; a contributor notice needs text`);
  return notice;
}

/**
 * Runs the contributor notice for one pull request.
 *
 * Idempotent per pull request: one bot-authored comment starting with the
 * marker is created, kept unchanged while the notice text matches, or
 * updated in place when the repository's notice changed.
 *
 * @param input.client - API client.
 * @param input.number - The pull request number.
 * @param input.config - Automation configuration; requires `contributorNotice`.
 * @param input.workspace - Repository checkout holding the notice file.
 * @returns What the run did.
 * @throws Error when the configuration section is missing, the notice file
 *   cannot be read or is unusable, or an API call fails.
 */
export async function runContributorNotice({ client, number, config, workspace }: {
  client: GitHubApi;
  number: number;
  config: AutomationConfig;
  workspace: string;
}): Promise<ContributorNoticeOutcome> {
  const noticeConfig = config.contributorNotice;
  if (!noticeConfig) throw new Error("mode contributor-notice requires the contributorNotice configuration section");
  const [pull, comments, notice] = await Promise.all([
    client.getPull(number),
    client.listIssueComments(number),
    readNotice(workspace, noticeConfig.noticePath),
  ]);
  const body = renderNoticeBody(notice);
  // A person who copies the marker into a comment does not own the notice;
  // the bot-author suffix is the same trust boundary the AI attribution gate
  // and incident records use.
  const ours = comments
    .filter((comment) => typeof comment.body === "string"
      && comment.body.startsWith(NOTICE_MARKER)
      && comment.user?.login?.endsWith("[bot]") === true)
    .sort((left, right) => left.id - right.id)[0];
  const base = { outcome: "contributor_notice", pull: number, sha: pull.head.sha } as const;
  if (!ours) {
    await client.createIssueComment(number, body);
    return { ...base, action: "posted" };
  }
  if (ours.body === body) return { ...base, action: "current" };
  await client.updateIssueComment(ours.id, body);
  return { ...base, action: "updated" };
}
