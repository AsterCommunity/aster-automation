/**
 * The AI-attribution pre-review gate.
 *
 * The gate inspects every commit message on a pull request for AI
 * attribution: `Co-Authored-By` trailers naming an AI tool, and attribution
 * lines such as "Generated with", "Assisted-By" or a robot-emoji marker. It
 * files one Request Changes review that lists the offending commits and
 * quotes the repository's AI-assistance policy, and dismisses its own review
 * once the current head is clean. It never approves and never merges:
 * Request Changes is the safe direction, where a false positive costs a
 * human dismissal and a missed trailer costs a policy violation in history.
 *
 * A repository opts in through the optional `aiAttribution` configuration
 * section, which names the repository-owned policy file the review quotes
 * and the label that opts a pull request out. Adding a tool to the shared
 * name list is one edit to {@link AI_TOOL_NAMES}.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { AutomationConfig } from "./config.ts";
import type { GitHubApi } from "./github-client.ts";
import type { PullCommit } from "./github-types.ts";

/**
 * AI tool names, matched as words against a `Co-Authored-By` trailer's name
 * and email. Kept conservative: a human co-author never matches, and a
 * repository can opt a pull request out with its label.
 */
const AI_TOOL_NAMES = /\b(claude|anthropic|copilot|chatgpt|openai|codex|gemini|cursor|devin|windsurf|codeium|aider|cline|roo-?code|kilo-?code|jules|qwen|deepseek|moonshot|kimi|doubao|tongyi|baichuan|trae|gpt(?:[-_]\d+)?\b)/i;

/** Attribution lines, matched against each trimmed commit-message line. */
const ATTRIBUTION_LINES = [/^generated\s+with\b/i, /^assisted[-_ ]?by\b/i, /🤖/];

/** `Co-Authored-By` trailers; capture group 1 is the name and email. */
const CO_AUTHORED_LINE = /^co-authored-by:\s*(.+)$/gim;

/** First line of the gate's review body; identifies the gate's own reviews. */
export const REVIEW_MARKER = "<!-- aster-automation: ai-attribution -->";

/** GitHub caps review bodies well below this; a runaway policy file throws. */
const MAX_POLICY_CHARS = 50_000;

const DISMISS_CLEAN_MESSAGE = "The current head no longer carries AI attribution; dismissing this review.";
const DISMISS_SUPERSEDED_MESSAGE = "Superseded by an updated review for the current head.";

/** One commit whose message carries AI attribution, with the offending lines. */
export interface AttributionFinding {
  /** Full sha of the offending commit. */
  sha: string;
  /** The offending lines, trimmed, in message order. */
  lines: string[];
}

/**
 * Finds AI attribution in a pull request's commit messages.
 *
 * @param commits - The pull request's commits, in listing order.
 * @returns One finding per offending commit, in listing order; empty when
 *   every message is clean.
 */
export function findAiAttribution(commits: readonly PullCommit[]): AttributionFinding[] {
  const findings: AttributionFinding[] = [];
  for (const { sha, commit } of commits) {
    const lines: string[] = [];
    for (const match of commit.message.matchAll(CO_AUTHORED_LINE)) {
      const trailer = match[1] ?? "";
      if (AI_TOOL_NAMES.test(trailer)) lines.push(`Co-Authored-By: ${trailer.trim()}`);
    }
    for (const line of commit.message.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (ATTRIBUTION_LINES.some((pattern) => pattern.test(trimmed))) lines.push(trimmed);
    }
    if (lines.length > 0) findings.push({ sha, lines });
  }
  return findings;
}

/**
 * Renders the review body for a set of findings: the marker line, the
 * offending commits with their attribution lines, the policy text verbatim,
 * and the concrete fix. Deterministic, so body equality decides whether the
 * current head has already been reviewed.
 *
 * @param findings - Findings from {@link findAiAttribution}; must be non-empty.
 * @param policy - The repository's policy text, quoted verbatim.
 * @returns The review body.
 */
export function renderReviewBody(findings: readonly AttributionFinding[], policy: string): string {
  const listed = findings
    .map(({ sha, lines }) => [`- \`${sha.slice(0, 12)}\``, ...lines.map((line) => `  - \`${line}\``)].join("\n"))
    .join("\n");
  return [
    REVIEW_MARKER,
    "This pull request carries AI attribution in its commit messages, which this repository does not accept.",
    "",
    listed,
    "",
    "## AI-assistance policy",
    "",
    policy.trimEnd(),
    "",
    "Rewrite the commits without the attribution and force-push; this review dismisses itself once the current head is clean.",
  ].join("\n");
}

/** The facts of one gate run over one pull request head. */
export type AiAttributionOutcome = {
  outcome: "ai_attribution_review";
  /** The pull request number. */
  pull: number;
  /** The head sha the gate ran against. */
  sha: string;
  /**
   * `requested_changes`: a review was filed. `dismissed`: the head is clean or
   * opted out and an earlier review was dismissed. `current`: a review with
   * the same body already covers this head. `clean`: nothing to do.
   */
  action: "requested_changes" | "dismissed" | "current" | "clean";
  /** Number of offending commits the gate found. */
  findings: number;
  /** Whether the pull request carries the opt-out label. */
  optedOut: boolean;
};

/**
 * Reads the policy file the review quotes.
 *
 * @param workspace - Repository checkout, normally `GITHUB_WORKSPACE`.
 * @param policyPath - Repository-relative policy path from the configuration.
 * @returns The policy text.
 * @throws Error when the file cannot be read or exceeds the review budget.
 */
async function readPolicy(workspace: string, policyPath: string): Promise<string> {
  const policy = await readFile(join(workspace, policyPath), "utf8");
  if (policy.length > MAX_POLICY_CHARS) {
    throw new Error(`${policyPath} is too large to quote in a review (${policy.length} characters)`);
  }
  return policy;
}

/**
 * Runs the gate for one pull request.
 *
 * Idempotent per head: the review is filed once and refiled only when the
 * offending commits change; a clean or opted-out head dismisses an earlier
 * review.
 *
 * @param input.client - API client.
 * @param input.number - The pull request number.
 * @param input.config - Automation configuration; requires `aiAttribution`.
 * @param input.workspace - Repository checkout holding the policy file.
 * @throws Error when the configuration section is missing, the policy file
 *   cannot be read, or an API call fails.
 */
export async function runAiAttribution({ client, number, config, workspace }: {
  client: GitHubApi;
  number: number;
  config: AutomationConfig;
  workspace: string;
}): Promise<AiAttributionOutcome> {
  const gate = config.aiAttribution;
  if (!gate) throw new Error("mode ai-attribution requires the aiAttribution configuration section");
  const [pull, commits, reviews, policy] = await Promise.all([
    client.getPull(number),
    client.listPullCommits(number),
    client.listPullReviews(number),
    readPolicy(workspace, gate.policyPath),
  ]);
  const optedOut = pull.labels.some((label) => label.name === gate.optOutLabel);
  const findings = optedOut ? [] : findAiAttribution(commits);
  const body = findings.length > 0 ? renderReviewBody(findings, policy) : null;
  // The gate's own reviews carry its marker and are authored by a bot
  // account (GitHub reserves the `[bot]` suffix for apps and actions, the
  // same trust boundary the incident records use), so an installation
  // token — which cannot read `GET /user` — never needs its own identity.
  // A pending review by the gate is invisible to this listing, and a
  // review that lacks the marker or the bot author is never dismissed.
  const ours = reviews
    .filter((review) => review.state === "CHANGES_REQUESTED"
      && typeof review.body === "string"
      && review.body.startsWith(REVIEW_MARKER)
      && review.user?.login?.endsWith("[bot]") === true)
    .sort((left, right) => right.id - left.id)[0];
  const base = { outcome: "ai_attribution_review", pull: number, sha: pull.head.sha, findings: findings.length, optedOut } as const;
  if (!body) {
    if (!ours) return { ...base, action: "clean" };
    await client.dismissPullReview(number, ours.id, DISMISS_CLEAN_MESSAGE);
    return { ...base, action: "dismissed" };
  }
  if (ours?.body === body) return { ...base, action: "current" };
  if (ours) await client.dismissPullReview(number, ours.id, DISMISS_SUPERSEDED_MESSAGE);
  await client.createPullReview(number, { event: "REQUEST_CHANGES", body });
  return { ...base, action: "requested_changes" };
}
