/**
 * The `forge-adoption-issues` mode: after an AsterForge release batch is
 * published, opens or updates one adoption issue in every subscribed
 * downstream repository whose default-branch Cargo.lock locks an older
 * version of a published crate.
 *
 * The release is read from the AsterForge checkout of the published commit:
 * the release plan names the batch, and the CHANGELOG entries added since the
 * previous release commit describe it. Each subscriber is read and written
 * through its own client, so the token only needs access to the subscribers.
 *
 * Every issue carries a hidden marker naming its repository and the release
 * commit. A rerun for the same release updates the marked issue instead of
 * opening another, and a newer release comments on the older adoption issues
 * that are still open instead of closing them, because each one tracks
 * adoption work that may still be in progress.
 */

import { spawnSync } from "node:child_process";

import { compareVersions, loadClippyContract, lockedPackages, parseVersion } from "./clippy-contract.ts";
import type { ClippyContract, ClippyContractEntry, LockedPackage } from "./clippy-contract.ts";
import type { AutomationConfig } from "./config.ts";
import { arrayOf, field } from "./decode.ts";
import { errorMessage } from "./github-client.ts";
import type { GitHubApi } from "./github-client.ts";
import type { Issue } from "./github-types.ts";

/** GitHub rejects issue bodies longer than this many characters. */
export const MAX_ISSUE_BODY = 65536;

/** The `forgeAdoption` configuration section. */
export type ForgeAdoptionSettings = NonNullable<AutomationConfig["forgeAdoption"]>;

function crateName(value: unknown, path: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error(`${path} must be a crate name`);
  return value;
}

function crateVersion(value: unknown, path: string): string {
  if (typeof value !== "string") throw new Error(`${path} must be a version`);
  parseVersion(value);
  return value;
}

function plannedCrate(value: unknown, path: string) {
  field(value, "name", `${path}.name`, crateName);
  field(value, "version", `${path}.version`, crateVersion);
  return value;
}

function plan(value: unknown, path: string) {
  // The batch is exactly what the publisher uploads; `changed` is a subset.
  field(value, "publish_order", `${path}.publish_order`, arrayOf(plannedCrate));
  return value;
}

/**
 * Validates AsterForge's `release-plan.json`.
 *
 * @returns The same object, typed; only the fields this mode reads are checked.
 * @throws Error naming the first invalid field, or when the plan publishes nothing.
 */
export function decodeReleasePlan(value: unknown) {
  field(value, "format_version", "format_version", (version: unknown): 1 => {
    if (version !== 1) throw new Error("release plan format_version must be 1");
    return version;
  });
  field(value, "plan", "plan", plan);
  if (value.plan.publish_order.length === 0) throw new Error("release plan publishes no crate");
  return value;
}

/** One crate of the published batch. */
export type PlannedCrate = ReturnType<typeof plannedCrate>;

/** One top-level bullet of a Keep a Changelog file. */
export interface ChangelogEntry {
  /** Text of the `## ` heading the entry is under, such as `[Unreleased]`. */
  release: string;
  /** Text of the `### ` heading (`Added`, `Changed`, ...); empty when none. */
  category: string;
  /** The bullet as written, continuation lines included. */
  markdown: string;
  /**
   * `breaking` or `behavior` when the entry title or its category says so;
   * these are the entries a downstream repository must act on.
   */
  impact: "breaking" | "behavior" | null;
}

function changelogEntry(release: string, category: string, lines: readonly string[]): ChangelogEntry {
  const markdown = lines.join("\n");
  // AsterForge titles each entry in bold and marks the ones downstream must act
  // on in the title, for example `- **Configuration validation (breaking)**`
  // or `- **Commit outcome classification (behavior)**`.
  const title = /^[-*]\s+\*\*(.+?)\*\*/.exec(markdown)?.[1] ?? "";
  const marked = (pattern: RegExp): boolean => pattern.test(title) || pattern.test(category);
  const impact = marked(/\bbreaking\b/i) ? "breaking" : marked(/\bbehaviou?r\b/i) ? "behavior" : null;
  return { release, category, markdown, impact };
}

/**
 * The top-level bullets of a changelog, in file order. A bullet continues
 * over indented lines, including indented lines after a blank line; any
 * unindented line ends it.
 */
export function parseChangelog(source: string): ChangelogEntry[] {
  const entries: ChangelogEntry[] = [];
  let release = "";
  let category = "";
  let current: string[] | undefined;
  let blanks = 0;
  const flush = (): void => {
    if (current) entries.push(changelogEntry(release, category, current));
    current = undefined;
    blanks = 0;
  };
  for (const line of source.split(/\r?\n/)) {
    if (line.trim() === "") {
      if (current) blanks += 1;
    } else if (current && /^\s/.test(line)) {
      current.push(...Array.from({ length: blanks }, () => ""), line);
      blanks = 0;
    } else {
      flush();
      if (line.startsWith("## ")) {
        release = line.slice(3).trim();
        category = "";
      } else if (line.startsWith("### ")) {
        category = line.slice(4).trim();
      } else if (/^[-*]\s/.test(line)) {
        current = [line];
      }
    }
  }
  flush();
  return entries;
}

// Entries are compared by content, ignoring reflowed whitespace.
function entryKey(entry: ChangelogEntry): string {
  return entry.markdown.replace(/\s+/g, " ").trim();
}

function isUnreleased(release: string): boolean {
  return /^\[unreleased\]/i.test(release);
}

/**
 * The entries a release added to the changelog.
 *
 * AsterForge keeps one workspace changelog whose `[Unreleased]` section is
 * only cut into a dated section some time after a release, so it can hold
 * entries of several published batches. The batch's entries are therefore the
 * ones in `[Unreleased]`, or in a section the previous release did not have,
 * that the previous release's changelog does not contain anywhere.
 *
 * @param current - Changelog at the release commit.
 * @param previous - Changelog at the previous release commit; undefined when
 *   there is none, in which case the whole `[Unreleased]` section is used.
 */
export function batchEntries(current: string, previous: string | undefined): ChangelogEntry[] {
  const entries = parseChangelog(current);
  if (previous === undefined) return entries.filter((entry) => isUnreleased(entry.release));
  const headings = new Set([...previous.matchAll(/^## (.+)$/gm)].map((match) => (match[1] ?? "").trim()));
  const known = new Set(parseChangelog(previous).map(entryKey));
  return entries.filter((entry) => (isUnreleased(entry.release) || !headings.has(entry.release)) && !known.has(entryKey(entry)));
}

/** A published AsterForge release batch. */
export interface ForgeRelease {
  /** `owner/repo` of AsterForge. */
  repository: string;
  /** The release commit; it identifies the batch. */
  revision: string;
  /** The previous commit that changed the release plan, if any. */
  previousRevision: string | undefined;
  /**
   * Whether another release commit precedes this one in history. Adoption
   * issues are ordered by their releases, not by issue number, because a
   * rerun of an older release can open its issue after a newer one's.
   */
  precedes: (revision: string) => boolean;
  crates: PlannedCrate[];
  /** Changelog entries added since the previous release. */
  entries: ChangelogEntry[];
  /** Repository-relative changelog path, for links. */
  changelog: string;
}

function git(workspace: string, args: readonly string[]): string {
  const result = spawnSync("git", args, { cwd: workspace, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`unable to run git: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
}

// A committed file, or undefined when `path` does not exist at `revision`.
// `ls-tree` prints nothing for a missing path, so absence is told apart from
// a failing git command by output rather than by an error.
function committedFile(workspace: string, revision: string, path: string): string | undefined {
  if (git(workspace, ["ls-tree", "--name-only", revision, "--", path]).trim() === "") return undefined;
  return git(workspace, ["show", `${revision}:${path}`]);
}

// Whether `ancestor` is a strict ancestor of `revision`. A revision the
// checkout does not know (a marker from a rewritten history) precedes
// nothing. `merge-base --is-ancestor` answers with its exit status: 0 yes,
// 1 no, anything else is a failure.
function isAncestor(workspace: string, ancestor: string, revision: string): boolean {
  if (ancestor === revision) return false;
  if (spawnSync("git", ["cat-file", "-e", `${ancestor}^{commit}`], { cwd: workspace }).status !== 0) return false;
  const result = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, revision], { cwd: workspace });
  if (result.error) throw new Error(`unable to run git: ${result.error.message}`);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git merge-base --is-ancestor ${ancestor} ${revision} failed: ${result.stderr.toString().trim()}`);
}

/**
 * Reads the published release from the AsterForge checkout.
 *
 * The checkout must be the release commit (the commit that last changed the
 * release plan) with full history, so the previous release commit and its
 * changelog can be found.
 *
 * @param options.workspace - AsterForge checkout of the published commit.
 * @param options.repository - `owner/repo` of AsterForge.
 * @param options.settings - The `forgeAdoption` configuration.
 * @throws Error for a shallow checkout, a checkout that is not a release
 *   commit, a missing or invalid plan, or a missing changelog.
 */
export function readForgeRelease({ workspace, repository, settings }: { workspace: string; repository: string; settings: ForgeAdoptionSettings }): ForgeRelease {
  if (git(workspace, ["rev-parse", "--is-shallow-repository"]).trim() === "true") {
    throw new Error("forge-adoption-issues needs the full history to find the previous release; check out with fetch-depth: 0");
  }
  const revision = git(workspace, ["rev-parse", "HEAD"]).trim();
  // First-parent history attributes a merged release PR to its merge commit.
  const [latest, previousRevision] = git(workspace, ["log", "--first-parent", "-n", "2", "--format=%H", "HEAD", "--", settings.releasePlan])
    .split("\n")
    .filter(Boolean);
  if (latest !== revision) throw new Error(`HEAD ${revision} does not change ${settings.releasePlan}; run on the published release commit`);
  const planSource = committedFile(workspace, revision, settings.releasePlan);
  if (planSource === undefined) throw new Error(`${settings.releasePlan} does not exist at ${revision}`);
  const changelog = committedFile(workspace, revision, settings.changelog);
  if (changelog === undefined) throw new Error(`${settings.changelog} does not exist at ${revision}`);
  const previous = previousRevision === undefined ? undefined : committedFile(workspace, previousRevision, settings.changelog);
  const parsed: unknown = JSON.parse(planSource);
  return {
    repository,
    revision,
    previousRevision,
    precedes: (other) => isAncestor(workspace, other, revision),
    crates: decodeReleasePlan(parsed).plan.publish_order,
    entries: batchEntries(changelog, previous),
    changelog: settings.changelog,
  };
}

/** A batch crate as locked by a downstream repository. */
export interface LockedCrate {
  name: string;
  /** Registry versions in the Cargo.lock, ascending. */
  locked: string[];
  /** The published version. */
  version: string;
  /** `cargo update -p` specs of the registry copies older than `version`. */
  specs: string[];
}

// The shortest package ID spec Cargo resolves to exactly this copy. Every
// copy of the name counts, git and path ones included: a bare name is only
// unambiguous for a single copy, `name@version` only when no other copy has
// that version, and otherwise the source must be named as well.
function packageSpec(name: string, copy: LockedPackage, all: readonly LockedPackage[]): string {
  if (all.length === 1) return name;
  if (all.filter((entry) => entry.version === copy.version).length === 1) return `${name}@${copy.version}`;
  return `${copy.source}#${name}@${copy.version}`;
}

/**
 * The batch crates a Cargo.lock resolves from a registry, and those of them
 * locked at a version older than the published one. A crate locked at a
 * newer version (another release line) is not outdated, and git or path
 * copies are not registry releases.
 */
export function crateUpdates(lock: string, crates: readonly PlannedCrate[]): { locked: LockedCrate[]; outdated: LockedCrate[] } {
  const locked = crates.flatMap(({ name, version }) => {
    const all = lockedPackages(lock, name);
    const registry = all.filter((entry) => entry.registry).sort((left, right) => compareVersions(left.version, right.version));
    const specs = registry.filter((entry) => compareVersions(entry.version, version) < 0).map((entry) => packageSpec(name, entry, all));
    return registry.length > 0 ? [{ name, locked: registry.map((entry) => entry.version), version, specs }] : [];
  });
  const outdated = locked.filter((crate) => crate.specs.length > 0);
  return { locked, outdated };
}

/** Clippy contract entries an update starts to require. */
export interface ClippyDelta {
  crate: string;
  /** The oldest locked version, which the contract currently follows. */
  from: string;
  to: string;
  entries: ClippyContractEntry[];
}

/**
 * The contract entries whose `since` the update reaches: required at the
 * published version of the contract's crate and not at the oldest locked one.
 *
 * @returns Undefined when the update does not touch the contract's crate or
 *   adds no entry.
 */
export function clippyDelta(contract: ClippyContract, outdated: readonly LockedCrate[]): ClippyDelta | undefined {
  const update = outdated.find((crate) => crate.name === contract.crate);
  const from = update?.locked[0];
  if (!update || from === undefined) return undefined;
  const entries = contract.entries.filter((entry) => compareVersions(entry.since, update.version) <= 0 && compareVersions(entry.since, from) > 0);
  return entries.length > 0 ? { crate: contract.crate, from, to: update.version, entries } : undefined;
}

/**
 * The hidden marker of the adoption issue for one repository and release.
 * It is the issue's identity: reruns find the issue by it.
 */
export function adoptionMarker(repository: string, revision: string): string {
  return `<!-- forge-adoption: ${repository} ${revision} -->`;
}

/** The hidden marker of the comment linking an older adoption issue to a newer release. */
export function supersededMarker(repository: string, revision: string): string {
  return `<!-- forge-adoption-superseded-by: ${repository} ${revision} -->`;
}

function readAdoptionMarker(body: string | null | undefined): { repository: string; revision: string } | undefined {
  const match = /^<!-- forge-adoption: (\S+) ([0-9a-f]{40}) -->$/m.exec(body ?? "");
  return match ? { repository: match[1] ?? "", revision: match[2] ?? "" } : undefined;
}

function sameRepository(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function short(revision: string): string {
  return revision.slice(0, 7);
}

// Bare `#123` references in AsterForge's changelog point at AsterForge; in a
// downstream issue they would link that repository's own issues.
function qualifyReferences(markdown: string, repository: string): string {
  return markdown.replace(/(^|[\s(])#(\d+)\b/g, `$1${repository}#$2`);
}

/** What {@link renderAdoptionIssue} renders for one repository. */
export interface AdoptionContent {
  release: ForgeRelease;
  /** `owner/repo` of the downstream repository. */
  repository: string;
  /** Its default branch, whose Cargo.lock was read. */
  branch: string;
  outdated: LockedCrate[];
  clippy: ClippyDelta | undefined;
  /** Older adoption issues of this repository that are still open. */
  earlier: number[];
  /** Server URL for links, normally `GITHUB_SERVER_URL`. */
  serverUrl: string;
}

/** Title and body of an adoption issue. */
export interface AdoptionIssue {
  title: string;
  body: string;
}

// How much changelog text the body carries; reduced when the body would be
// longer than GitHub accepts.
type ChangelogDetail = "all" | "impact" | "none";

function entryList(entries: readonly ChangelogEntry[], repository: string): string[] {
  return entries.map((entry) => qualifyReferences(entry.markdown, repository));
}

function changelogSection(entries: readonly ChangelogEntry[], repository: string): string[] {
  const categories = [...new Set(entries.map((entry) => entry.category))];
  return categories.flatMap((category) => [
    ...(category ? [`### ${category}`, ""] : []),
    ...entryList(entries.filter((entry) => entry.category === category), repository),
    "",
  ]);
}

function renderBody(content: AdoptionContent, detail: ChangelogDetail): string {
  const { release, repository, branch, outdated, clippy, earlier, serverUrl } = content;
  const changelogUrl = `${serverUrl}/${release.repository}/blob/${release.revision}/${release.changelog}`;
  // Breaking entries first, then behavior changes, each in changelog order.
  const impact = [
    ...release.entries.filter((entry) => entry.impact === "breaking"),
    ...release.entries.filter((entry) => entry.impact === "behavior"),
  ];
  const other = release.entries.filter((entry) => entry.impact === null);
  const omitted = `Omitted here to stay within GitHub's issue size limit; see [${release.changelog}](${changelogUrl}).`;
  const command = `CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE=allow cargo update ${outdated.flatMap((crate) => crate.specs.map((spec) => `-p ${spec}`)).join(" ")}`;
  const source = release.previousRevision === undefined
    ? `Other entries of the \`[Unreleased]\` section of [${release.changelog}](${changelogUrl}).`
    : `Other entries added to [${release.changelog}](${changelogUrl}) since the previous release ${release.repository}@${release.previousRevision}.`;
  const lines = [
    adoptionMarker(repository, release.revision),
    `AsterForge release ${release.repository}@${release.revision} is published. \`${branch}\` of this repository locks ${outdated.length === 1 ? "one of its crates at an older version" : `${outdated.length} of its crates at older versions`}.`,
    "",
    ...(earlier.length > 0 ? [`Earlier adoption issues that are still open: ${earlier.map((number) => `#${number}`).join(", ")}. Each links here.`, ""] : []),
    "## Crates",
    "",
    "| Crate | Locked | Published |",
    "| --- | --- | --- |",
    ...outdated.map((crate) => `| \`${crate.name}\` | ${crate.locked.map((version) => `\`${version}\``).join(", ")} | \`${crate.version}\` |`),
    "",
    "## Upgrade",
    "",
    "The override lets Cargo select a release younger than `global-min-publish-age`.",
    "",
    "```sh",
    command,
    "```",
    "",
    "## Breaking and behavior changes",
    "",
    ...(impact.length === 0
      ? ["No changelog entry of this release is marked breaking or behavior-changing."]
      : detail === "none" ? [omitted] : entryList(impact, release.repository)),
    "",
    ...(clippy
      ? [
        "## Clippy contract",
        "",
        `\`${clippy.crate}\` ${clippy.to} reaches these \`disallowed-methods\` entries (not required at ${clippy.from}). The clippy contract sync pull request requires them once \`Cargo.lock\` is updated; move the calls to the named replacement or keep them with \`#[expect(clippy::disallowed_methods, reason = "...")]\`.`,
        "",
        ...clippy.entries.map((entry) => `- \`${entry.path}\` — ${entry.reason}`),
        "",
      ]
      : []),
    "## Changelog",
    "",
    `${source} AsterForge keeps one workspace changelog, so an entry can concern a crate this repository does not lock.`,
    "",
    ...(other.length === 0 ? ["None.", ""] : detail === "all" ? changelogSection(other, release.repository) : [omitted, ""]),
    "---",
    "",
    "<sub>Maintained by aster-automation `forge-adoption-issues`. Reruns for this release update this issue; it is never closed automatically.</sub>",
    "",
  ];
  return lines.join("\n");
}

/**
 * Renders the adoption issue of one repository. When the changelog makes the
 * body too long for GitHub, the other entries and then the breaking and behavior
 * ones are replaced by a link to the changelog.
 */
export function renderAdoptionIssue(content: AdoptionContent): AdoptionIssue {
  const names = content.outdated.map((crate) => `${crate.name} ${crate.version}`);
  const summary = names.length <= 3 ? names.join(", ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more crates`;
  const title = `chore(deps): adopt AsterForge release ${short(content.release.revision)} (${summary})`;
  const details: readonly ChangelogDetail[] = ["all", "impact", "none"];
  let body = "";
  for (const detail of details) {
    body = renderBody(content, detail);
    if (body.length <= MAX_ISSUE_BODY) break;
  }
  return { title, body };
}

/** The API operations the mode uses in one downstream repository. */
export type AdoptionClient = Pick<
  GitHubApi,
  | "getRepository"
  | "getFileText"
  | "listIssues"
  | "listIssueComments"
  | "createIssue"
  | "updateIssue"
  | "createIssueComment"
>;

/** Result for one subscriber, discriminated by `outcome`. */
export type SubscriberResult =
  | {
    repository: string;
    /**
     * `no_lockfile`: the default branch has no root Cargo.lock;
     * `no_locked_crate`: it locks none of the batch's crates;
     * `up_to_date`: it already locks every published version.
     */
    outcome: "no_lockfile" | "no_locked_crate" | "up_to_date";
  }
  | {
    repository: string;
    /**
     * `adoption_issue_closed`: the release's issue was closed, so it is left
     * alone; `adoption_issue_current`: it is already up to date. The
     * `would_` outcomes are the dry-run counterparts of the writes.
     */
    outcome:
      | "opened_adoption_issue"
      | "updated_adoption_issue"
      | "adoption_issue_current"
      | "adoption_issue_closed"
      | "would_open_adoption_issue"
      | "would_update_adoption_issue";
    /** Undefined only when a dry run would open a new issue. */
    issue: number | undefined;
    /** The published crates the repository must update. */
    crates: string[];
    /** Older open adoption issues that were (or in a dry run would be) linked to this one. */
    linked: number[];
    /** The rendered issue; only in a dry run. */
    preview?: AdoptionIssue;
  };

/** Result of the mode, discriminated by `outcome`. */
export type ForgeAdoptionResult =
  | { outcome: "forge_adoption_not_configured" }
  | {
    outcome: "forge_adoption_processed";
    dryRun: boolean;
    revision: string;
    previousRevision: string | null;
    crates: number;
    subscribers: SubscriberResult[];
  };

/** Options for {@link publishAdoptionIssues}. */
export interface PublishAdoptionOptions {
  release: ForgeRelease;
  settings: ForgeAdoptionSettings;
  /** A client for one subscriber; only called for configured subscribers. */
  clientFor: (repository: string) => AdoptionClient;
  contract: ClippyContract;
  /** Reads and renders everything but writes nothing. */
  dryRun: boolean;
  serverUrl: string;
}

interface MarkedIssue {
  issue: Issue;
  revision: string;
}

// Adoption issues of `repository`, open or closed. The configured label
// narrows the listing to a few issues (an issue whose label was removed is
// not found again); the marker is what identifies an adoption issue, and its
// repository must match so a transferred issue is not taken for this
// repository's. Only bot-authored issues count, so a person's issue that
// quotes a marker is never rewritten.
async function adoptionIssues(client: AdoptionClient, repository: string, label: string): Promise<MarkedIssue[]> {
  const issues = await client.listIssues("all", [label]);
  return issues.flatMap((issue) => {
    const trusted = issue.pull_request === undefined && issue.user?.type === "Bot";
    const marker = trusted ? readAdoptionMarker(issue.body) : undefined;
    return marker && sameRepository(marker.repository, repository) ? [{ issue, revision: marker.revision }] : [];
  });
}

// Comments once on each older open adoption issue. Only bot comments count
// as the link, so a person quoting the marker cannot suppress it.
async function linkEarlier(
  client: AdoptionClient,
  { repository, release, earlier, issue, dryRun }: { repository: string; release: ForgeRelease; earlier: readonly number[]; issue: number | undefined; dryRun: boolean },
): Promise<number[]> {
  const marker = supersededMarker(repository, release.revision);
  const target = issue === undefined ? "a new adoption issue" : `#${issue}`;
  const linked: number[] = [];
  for (const number of earlier) {
    const comments = await client.listIssueComments(number);
    if (comments.some((comment) => comment.user?.type === "Bot" && comment.body?.includes(marker))) continue;
    if (!dryRun) {
      await client.createIssueComment(
        number,
        `${marker}\nAsterForge release ${release.repository}@${release.revision} is tracked in ${target}. This issue stays open until its own adoption is done.`,
      );
    }
    linked.push(number);
  }
  return linked;
}

async function adoptInRepository(repository: string, client: AdoptionClient, options: PublishAdoptionOptions): Promise<SubscriberResult> {
  const { release, settings, contract, dryRun, serverUrl } = options;
  const branch = (await client.getRepository()).default_branch;
  const lock = await client.getFileText("Cargo.lock", branch);
  if (lock === null) return { repository, outcome: "no_lockfile" };
  const { locked, outdated } = crateUpdates(lock, release.crates);
  if (locked.length === 0) return { repository, outcome: "no_locked_crate" };
  if (outdated.length === 0) return { repository, outcome: "up_to_date" };

  const marked = await adoptionIssues(client, repository, settings.label);
  const existing = marked.find((entry) => entry.revision === release.revision)?.issue;
  const crates = outdated.map((crate) => crate.name);
  if (existing?.state === "closed") return { repository, outcome: "adoption_issue_closed", issue: existing.number, crates, linked: [] };
  // Open issues of releases that precede this one, so a rerun of an older
  // release never comments on a newer release's issue.
  const earlier = marked
    .filter((entry) => entry.issue.state === "open" && release.precedes(entry.revision))
    .map((entry) => entry.issue.number)
    .sort((left, right) => left - right);
  const rendered = renderAdoptionIssue({ release, repository, branch, outdated, clippy: clippyDelta(contract, outdated), earlier, serverUrl });
  const preview = dryRun ? { preview: rendered } : {};

  let issue: number | undefined;
  let outcome: Extract<SubscriberResult, { issue: number | undefined }>["outcome"];
  if (existing) {
    issue = existing.number;
    const changed = existing.title !== rendered.title || existing.body !== rendered.body;
    // Only title and body are written: labels, assignees and milestones
    // belong to the maintainers once the issue exists.
    if (!changed) outcome = "adoption_issue_current";
    else if (dryRun) outcome = "would_update_adoption_issue";
    else {
      await client.updateIssue(existing.number, { title: rendered.title, body: rendered.body });
      outcome = "updated_adoption_issue";
    }
  } else if (dryRun) {
    outcome = "would_open_adoption_issue";
  } else {
    issue = (await client.createIssue({ title: rendered.title, body: rendered.body, labels: [settings.label] })).number;
    outcome = "opened_adoption_issue";
  }
  const linked = await linkEarlier(client, { repository, release, earlier, issue, dryRun });
  return { repository, outcome, issue, crates, linked, ...preview };
}

/**
 * Opens or updates the adoption issue of every subscriber.
 *
 * Subscribers are processed independently and in configuration order: a
 * failure in one does not stop the others, and every write is idempotent, so
 * rerunning the job retries only what is missing.
 *
 * @returns One result per subscriber.
 * @throws AggregateError with one error per failed subscriber, after every
 *   subscriber was processed; its message also lists the completed ones.
 */
export async function publishAdoptionIssues(options: PublishAdoptionOptions): Promise<SubscriberResult[]> {
  const results: SubscriberResult[] = [];
  const failures: Error[] = [];
  for (const repository of options.settings.subscribers) {
    try {
      results.push(await adoptInRepository(repository, options.clientFor(repository), options));
    } catch (error) {
      failures.push(new Error(`${repository}: ${errorMessage(error)}`, { cause: error }));
    }
  }
  if (failures.length > 0) {
    const completed = results.map((result) => `${result.repository} ${result.outcome}`).join(", ") || "none";
    throw new AggregateError(failures, `forge-adoption-issues failed for ${failures.map((failure) => failure.message).join("; ")} (completed: ${completed})`);
  }
  return results;
}

/** Options for {@link runForgeAdoption}. */
export interface ForgeAdoptionOptions {
  config: AutomationConfig;
  /** AsterForge checkout of the published release commit. */
  workspace: string;
  /** `owner/repo` of AsterForge, normally `GITHUB_REPOSITORY`. */
  repository: string;
  clientFor: (repository: string) => AdoptionClient;
  dryRun: boolean;
  /** Normally `GITHUB_SERVER_URL`; defaults to github.com. */
  serverUrl?: string | undefined;
  /** Contract for the clippy delta; defaults to the bundled one. */
  contract?: ClippyContract | undefined;
}

/**
 * Runs the `forge-adoption-issues` mode.
 *
 * @throws Error from {@link readForgeRelease}, or the AggregateError of
 *   {@link publishAdoptionIssues}.
 */
export async function runForgeAdoption({ config, workspace, repository, clientFor, dryRun, serverUrl, contract }: ForgeAdoptionOptions): Promise<ForgeAdoptionResult> {
  const settings = config.forgeAdoption;
  if (!settings) return { outcome: "forge_adoption_not_configured" };
  const release = readForgeRelease({ workspace, repository, settings });
  const subscribers = await publishAdoptionIssues({
    release,
    settings,
    clientFor,
    contract: contract ?? await loadClippyContract(),
    dryRun,
    serverUrl: (serverUrl || "https://github.com").replace(/\/$/, ""),
  });
  return {
    outcome: "forge_adoption_processed",
    dryRun,
    revision: release.revision,
    previousRevision: release.previousRevision ?? null,
    crates: release.crates.length,
    subscribers,
  };
}
