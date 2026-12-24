import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { validateClippyContract } from "../src/clippy-contract.ts";
import { validateConfig } from "../src/config.ts";
import {
  MAX_ISSUE_BODY,
  adoptionMarker,
  batchEntries,
  clippyDeltas,
  crateUpdates,
  decodeReleasePlan,
  parseChangelog,
  publishAdoptionIssues,
  readForgeRelease,
  renderAdoptionIssue,
  runForgeAdoption,
  supersededMarker,
} from "../src/forge-adoption.ts";
import type { AdoptionClient, ForgeRelease, PublishAdoptionOptions, SubscriberResult } from "../src/forge-adoption.ts";
import type { Issue, IssueComment, IssueRequest } from "../src/github-types.ts";
import { config as fixture } from "./fixture-config.ts";
import { labelState } from "./label-state.ts";
import { defined, item } from "./support.ts";

const FORGE = "AsterCommunity/AsterForge";
const DRIVE = "AsterCommunity/AsterDrive";
const YGG = "AsterCommunity/AsterYggdrasil";
const ACME = "AsterCommunity/AsterACME";
const REVISION = "b".repeat(40);
const PREVIOUS = "a".repeat(40);

const settings = {
  releasePlan: "release-plan.json",
  changelog: "CHANGELOG.md",
  label: "Dependencies",
  subscribers: [DRIVE, YGG, ACME],
};
const config = validateConfig({ ...fixture, forgeAdoption: settings });

const contract = validateClippyContract({
  version: 1,
  crate: "aster_forge_db",
  entries: [
    { path: "sea_orm::TransactionTrait::begin", reason: "use with_transaction", since: "0.1.0-alpha.6" },
    { path: "sea_orm::DbErr::sql_err", reason: "use database_error_kind", since: "0.1.0-alpha.5" },
    { path: "sea_orm::QuerySelect::lock_exclusive", reason: "use LockingSelect", since: "0.1.0-alpha.7" },
  ],
});

const CHANGELOG = `# Changelog

## [Unreleased]

### Added

- **Read snapshots** — \`with_read_snapshot\` runs reads against one
  committed snapshot.

  Continued after a blank line (#112).
- **Commit outcome classification (behavior)** — \`commit\` reports
  \`CommitOutcomeUnknown\`.

### Changed

- **Configuration validation (breaking)** — Sections must implement
  \`ValidatableConfig\`.
- **Middleware release intent** — Already published in the previous batch.

## [2026-11-23 batch] - 2026-11-23

### Fixed

- **Panic filesystem side effects** — Old entry.
`;

const PREVIOUS_CHANGELOG = `# Changelog

## [Unreleased]

### Changed

- **Middleware release intent** — Already published in the previous batch.

## [2026-11-23 batch] - 2026-11-23

### Fixed

- **Panic filesystem side effects** — Old entry.
`;

function lock(packages: Record<string, string | readonly string[]>): string {
  return Object.entries(packages)
    .flatMap(([name, versions]) => (typeof versions === "string" ? [versions] : versions).map((version) =>
      `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`))
    .join("\n");
}

// Release commits in history order.
const HISTORY = ["d".repeat(40), PREVIOUS, REVISION];
const BOT = { login: "astercommunity-automation[bot]", type: "Bot" };

function release(overrides: Partial<ForgeRelease> = {}): ForgeRelease {
  const revision = overrides.revision ?? REVISION;
  return {
    repository: FORGE,
    revision,
    precedes: (other) => HISTORY.includes(other) && HISTORY.indexOf(other) < HISTORY.indexOf(revision),
    previousRevision: PREVIOUS,
    crates: [{ name: "aster_forge_db", version: "0.1.0-alpha.6" }, { name: "aster_forge_audit", version: "0.1.0-alpha.6" }],
    entries: batchEntries(CHANGELOG, PREVIOUS_CHANGELOG),
    changelog: "CHANGELOG.md",
    ...overrides,
  };
}

function adoptionIssue(number: number, repository: string, revision: string, overrides: Partial<Issue> = {}): Issue {
  return { number, state: "open", title: `adoption ${number}`, body: `${adoptionMarker(repository, revision)}\nbody`, labels: [{ name: "Dependencies" }], user: BOT, ...overrides };
}

// One recorded write: the operation name followed by its arguments.
type Write =
  | ["createIssue", IssueRequest]
  | ["updateIssue", number, IssueRequest]
  | ["createIssueComment", number, string];

interface RepoState {
  lock?: string | null;
  issues?: Issue[];
  comments?: Record<number, IssueComment[]>;
  branch?: string;
}

// An in-memory downstream repository: reads answer from `state`, writes are
// recorded and applied, so a second run sees the first run's issue.
function fakeRepo({ lock: lockSource = null, issues = [], comments = {}, branch = "master" }: RepoState = {}) {
  const writes: Write[] = [];
  const labels = labelState(Object.fromEntries(issues.map((issue) => [issue.number, issue.labels?.flatMap((label) => typeof label === "string" ? [label] : label.name ?? []) ?? []])));
  const store = issues.map((issue) => ({ ...issue }));
  const notes = new Map(Object.entries(comments).map(([number, list]) => [Number(number), [...list]]));
  // Issue labels are served from the label state, so label writes are visible.
  const withLabels = (issue: Issue): Issue => ({ ...issue, labels: labels.final(issue.number).map((name) => ({ name })) });
  const client = {
    getRepository: async () => ({ default_branch: branch }),
    getFileText: async (path: string, ref: string) => {
      assert.equal(path, "Cargo.lock");
      assert.equal(ref, branch);
      return lockSource;
    },
    listIssues: async (state?: string, names?: string[]) => {
      assert.equal(state, "all");
      assert.deepEqual(names, ["Dependencies"]);
      return store.map(withLabels).filter((issue) => issue.labels?.some((label) => typeof label !== "string" && label.name === "Dependencies"));
    },
    listIssueComments: async (number: number) => notes.get(number) ?? [],
    createIssue: async (body: IssueRequest) => {
      writes.push(["createIssue", body]);
      const number = Math.max(100, ...store.map((issue) => issue.number)) + 1;
      store.push({ number, state: "open", title: body.title ?? "", body: body.body ?? "", user: BOT });
      await labels.addIssueLabels(number, body.labels ?? []);
      return { number };
    },
    updateIssue: async (number: number, body: IssueRequest) => {
      writes.push(["updateIssue", number, body]);
      const issue = defined(store.find((entry) => entry.number === number));
      Object.assign(issue, body);
    },
    createIssueComment: async (number: number, body: string) => {
      writes.push(["createIssueComment", number, body]);
      notes.set(number, [...(notes.get(number) ?? []), { id: 1000 + writes.length, body, user: BOT }]);
    },
  } satisfies AdoptionClient;
  return { client, writes, labels, store };
}

type FakeRepo = ReturnType<typeof fakeRepo>;

function options(repos: Record<string, FakeRepo>, overrides: Partial<PublishAdoptionOptions> = {}): PublishAdoptionOptions & { requested: string[] } {
  const requested: string[] = [];
  return {
    requested,
    release: release(),
    settings,
    contract,
    dryRun: false,
    serverUrl: "https://github.com",
    clientFor: (repository) => {
      requested.push(repository);
      return defined(repos[repository], repository).client;
    },
    ...overrides,
  };
}

// The issue-writing result of one subscriber, failing for a skip outcome.
function written(result: SubscriberResult | undefined): Extract<SubscriberResult, { linked: number[] }> {
  if (!result || !("linked" in result)) throw new assert.AssertionError({ message: "expected an issue result", actual: result });
  return result;
}

function createdBody(write: Write | undefined): IssueRequest {
  if (write?.[0] !== "createIssue") throw new assert.AssertionError({ message: "expected a createIssue call", actual: write });
  return write[1];
}

const current = lock({ aster_forge_db: "0.1.0-alpha.6", aster_forge_audit: "0.1.0-alpha.6" });
const outdated = lock({ aster_forge_db: "0.1.0-alpha.5", aster_forge_audit: "0.1.0-alpha.5", serde: "1.0.0" });

test("forgeAdoption configuration is validated", () => {
  assert.deepEqual(config.forgeAdoption, settings);
  const invalid = (forgeAdoption: unknown) => () => validateConfig({ ...fixture, forgeAdoption });
  assert.throws(invalid({ ...settings, subscribers: ["AsterDrive"] }), /subscribers\[0\] must be owner\/repo/);
  assert.throws(invalid({ ...settings, subscribers: ["AsterCommunity/.."] }), /must be owner\/repo/);
  assert.throws(invalid({ ...settings, subscribers: [DRIVE, DRIVE.toLowerCase()] }), /subscribers must be unique/);
  assert.throws(invalid({ ...settings, subscribers: [] }), /at least one repository/);
  assert.throws(invalid({ ...settings, releasePlan: "/etc/plan.json" }), /releasePlan must be repository-relative/);
  assert.throws(invalid({ ...settings, changelog: "../CHANGELOG.md" }), /changelog must be repository-relative/);
  assert.throws(invalid({ ...settings, label: "" }), /label must be a non-empty string/);
});

test("the release plan's publish order is the batch", () => {
  const plan = decodeReleasePlan({ format_version: 2, base_commit: "a".repeat(40), plan: { changed: [], publish_order: [{ name: "aster_forge_db", version: "0.1.0-alpha.6" }] } });
  assert.deepEqual(plan.plan.publish_order, [{ name: "aster_forge_db", version: "0.1.0-alpha.6" }]);
  assert.throws(() => decodeReleasePlan({ format_version: 1, plan: { publish_order: [] } }), /format_version must be 2/);
  assert.throws(() => decodeReleasePlan({ format_version: 2, plan: { publish_order: [] } }), /publishes no crate/);
  assert.throws(() => decodeReleasePlan({ format_version: 2, plan: { publish_order: [{ name: "x", version: "1" }] } }), /invalid version: 1/);
  assert.throws(() => decodeReleasePlan({ format_version: 2, plan: { publish_order: [{ name: "a b", version: "1.0.0" }] } }), /name must be a crate name/);
});

test("changelog bullets keep their continuation lines and impact markers", () => {
  const entries = parseChangelog(CHANGELOG);
  assert.deepEqual(entries.map((entry) => [entry.release, entry.category, entry.impact]), [
    ["[Unreleased]", "Added", null],
    ["[Unreleased]", "Added", "behavior"],
    ["[Unreleased]", "Changed", "breaking"],
    ["[Unreleased]", "Changed", null],
    ["[2026-11-23 batch] - 2026-11-23", "Fixed", null],
  ]);
  assert.match(item(entries, 0).markdown, /committed snapshot\.\n\n {2}Continued after a blank line \(#112\)\.$/);
  assert.equal(item(parseChangelog("## [Unreleased]\n\n### Breaking\n\n- Removed `old`.\n"), 0).impact, "breaking");
});

test("the batch's entries are those the previous release did not have", () => {
  const titles = (entries: ReturnType<typeof batchEntries>) => entries.map((entry) => /\*\*(.+?)\*\*/.exec(entry.markdown)?.[1]);
  assert.deepEqual(titles(batchEntries(CHANGELOG, PREVIOUS_CHANGELOG)), [
    "Read snapshots",
    "Commit outcome classification (behavior)",
    "Configuration validation (breaking)",
  ]);
  // Without a previous release the whole Unreleased section is the batch.
  assert.equal(batchEntries(CHANGELOG, undefined).length, 4);
  // Reflowed text is the same entry; a section cut after the previous
  // release only contributes entries the previous changelog lacks.
  const cut = "## [2026-12-01 batch]\n\n- **Middleware release intent** — Already published\n  in the previous batch.\n- **New** — Added in this batch.\n";
  assert.deepEqual(titles(batchEntries(cut, PREVIOUS_CHANGELOG)), ["New"]);
});

function gitIn(workspace: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: workspace }).toString().trim();
}

async function commitFiles(workspace: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(workspace, path)), { recursive: true });
    await writeFile(join(workspace, path), content);
  }
  gitIn(workspace, "add", "-A");
  gitIn(workspace, "commit", "-q", "-m", message);
  return gitIn(workspace, "rev-parse", "HEAD");
}

async function withForge(body: (workspace: string, revisions: { first: string; second: string }) => Promise<void>): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), "aster-automation-forge-"));
  try {
    gitIn(workspace, "init", "-q");
    const plan = (version: string) => JSON.stringify({ format_version: 2, base_commit: "a".repeat(40), plan: { publish_order: [{ name: "aster_forge_db", version }] } });
    const first = await commitFiles(workspace, { "release-plan.json": plan("0.1.0-alpha.5"), "CHANGELOG.md": PREVIOUS_CHANGELOG }, "release one");
    await commitFiles(workspace, { "CHANGELOG.md": CHANGELOG, "src/lib.rs": "" }, "feature");
    const second = await commitFiles(workspace, { "release-plan.json": plan("0.1.0-alpha.6") }, "release two");
    await body(workspace, { first, second });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

test("the release is read from the release commit and the previous one", async () => {
  await withForge(async (workspace, { first, second }) => {
    const read = readForgeRelease({ workspace, repository: FORGE, settings });
    assert.equal(read.revision, second);
    assert.equal(read.previousRevision, first);
    assert.deepEqual(read.crates, [{ name: "aster_forge_db", version: "0.1.0-alpha.6" }]);
    assert.equal(read.entries.length, 3);
    assert.equal(read.precedes(first), true);
    assert.equal(read.precedes(second), false);
    assert.equal(read.precedes("e".repeat(40)), false, "an unknown commit precedes nothing");
  });
});

test("the first release uses the whole Unreleased section", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "aster-automation-forge-"));
  try {
    gitIn(workspace, "init", "-q");
    await commitFiles(workspace, {
      "release-plan.json": JSON.stringify({ format_version: 2, base_commit: "a".repeat(40), plan: { publish_order: [{ name: "aster_forge_db", version: "0.1.0" }] } }),
      "CHANGELOG.md": CHANGELOG,
    }, "first release");
    const read = readForgeRelease({ workspace, repository: FORGE, settings });
    assert.equal(read.previousRevision, undefined);
    assert.equal(read.entries.length, 4);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("only a full checkout of the release commit is accepted", async () => {
  await withForge(async (workspace) => {
    await commitFiles(workspace, { "src/lib.rs": "// later" }, "after the release");
    assert.throws(() => readForgeRelease({ workspace, repository: FORGE, settings }), /does not change release-plan\.json/);
    assert.throws(() => readForgeRelease({ workspace, repository: FORGE, settings: { ...settings, changelog: "missing.md" } }), /does not change/);
  });
  await withForge(async (workspace) => {
    assert.throws(() => readForgeRelease({ workspace, repository: FORGE, settings: { ...settings, changelog: "missing.md" } }), /missing\.md does not exist/);
    const shallow = await mkdtemp(join(tmpdir(), "aster-automation-shallow-"));
    try {
      execFileSync("git", ["clone", "-q", "--depth", "1", `file://${workspace}`, shallow]);
      assert.throws(() => readForgeRelease({ workspace: shallow, repository: FORGE, settings }), /fetch-depth: 0/);
    } finally {
      await rm(shallow, { recursive: true, force: true });
    }
  });
});

test("relevance compares every locked registry copy with the published version", () => {
  const crates = release().crates;
  assert.deepEqual(crateUpdates(lock({ serde: "1.0.0" }), crates), { locked: [], outdated: [] });
  assert.equal(crateUpdates(current, crates).outdated.length, 0);
  // A newer release line is not outdated; an older copy next to it is.
  assert.equal(crateUpdates(lock({ aster_forge_db: "0.2.0" }), crates).outdated.length, 0);
  assert.deepEqual(crateUpdates(lock({ aster_forge_db: ["0.2.0", "0.1.0-alpha.4"] }), crates).outdated, [
    { name: "aster_forge_db", locked: ["0.1.0-alpha.4", "0.2.0"], version: "0.1.0-alpha.6", specs: ["aster_forge_db@0.1.0-alpha.4"] },
  ]);
  // Git copies are not registry releases.
  assert.deepEqual(crateUpdates('[[package]]\nname = "aster_forge_db"\nversion = "0.1.0-alpha.1"\nsource = "git+https://github.com/AsterCommunity/AsterForge#abc"\n', crates).locked, []);
  assert.equal(crateUpdates(lock({ aster_forge_db: "0.1.0-alpha.1" }).replace("registry+", "sparse+"), crates).outdated.length, 1);
  // A workspace member of the same name has no source and is not a registry copy.
  assert.deepEqual(crateUpdates('[[package]]\nname = "aster_forge_db"\nversion = "0.1.0-alpha.1"\n', crates).locked, []);
});

test("the clippy delta is the entries the update newly reaches", () => {
  const { outdated: updates } = crateUpdates(outdated, release().crates);
  const [delta, ...others] = clippyDeltas(contract, updates);
  assert.deepEqual(others, []);
  assert.deepEqual([defined(delta).from, defined(delta).to], ["0.1.0-alpha.5", "0.1.0-alpha.6"]);
  // alpha.5 is already required and alpha.7 is not reached yet.
  assert.deepEqual(defined(delta).entries.map((entry) => entry.path), ["sea_orm::TransactionTrait::begin"]);
  assert.deepEqual(clippyDeltas(contract, crateUpdates(lock({ aster_forge_audit: "0.1.0-alpha.5" }), release().crates).outdated), []);
  assert.equal(clippyDeltas(contract, crateUpdates(lock({ aster_forge_db: "0.1.0-alpha.5.1" }), [{ name: "aster_forge_db", version: "0.1.0-alpha.6" }]).outdated)[0]?.entries.length, 1);
  const noNew = crateUpdates(lock({ aster_forge_db: "0.1.0-alpha.4" }), [{ name: "aster_forge_db", version: "0.1.0-alpha.5" }]).outdated;
  assert.deepEqual(defined(clippyDeltas(contract, noNew)[0]).entries.map((entry) => entry.path), ["sea_orm::DbErr::sql_err"]);
});

test("each gate crate gets its own clippy delta from its own update", () => {
  const mixed = validateClippyContract({
    ...contract,
    entries: [...contract.entries, { path: "sea_orm_migration::MigratorTrait::up", reason: "use run_product_migrations", since: "0.1.0-beta.1", crate: "aster_forge_db_migration" }],
  });
  const updates = crateUpdates(
    lock({ aster_forge_db: "0.1.0-alpha.5", aster_forge_db_migration: "0.1.0-alpha.4" }),
    [{ name: "aster_forge_db", version: "0.1.0-alpha.6" }, { name: "aster_forge_db_migration", version: "0.1.0-beta.1" }],
  ).outdated;
  assert.deepEqual(clippyDeltas(mixed, updates).map((delta) => [delta.crate, delta.from, delta.to, delta.entries.map((entry) => entry.path)]), [
    ["aster_forge_db", "0.1.0-alpha.5", "0.1.0-alpha.6", ["sea_orm::TransactionTrait::begin"]],
    ["aster_forge_db_migration", "0.1.0-alpha.4", "0.1.0-beta.1", ["sea_orm_migration::MigratorTrait::up"]],
  ]);
  // The migration crate's update alone reaches no aster_forge_db entry.
  const migrationOnly = crateUpdates(lock({ aster_forge_db: "0.1.0-alpha.5", aster_forge_db_migration: "0.1.0-alpha.4" }), [{ name: "aster_forge_db_migration", version: "0.1.0-beta.1" }]).outdated;
  assert.deepEqual(clippyDeltas(mixed, migrationOnly).map((delta) => delta.crate), ["aster_forge_db_migration"]);
});

test("a subscriber gets one issue with the crates, command, impact entries, clippy delta and changelog", async () => {
  const drive = fakeRepo({ lock: lock({ aster_forge_db: "0.1.0-alpha.5", aster_forge_audit: "0.1.0-alpha.6" }) });
  const results = await publishAdoptionIssues(options({ [DRIVE]: drive, [YGG]: fakeRepo({ lock: current }), [ACME]: fakeRepo({ lock: lock({ serde: "1.0.0" }) }) }));
  assert.deepEqual(results.map((result) => [result.repository, result.outcome]), [
    [DRIVE, "opened_adoption_issue"],
    [YGG, "up_to_date"],
    [ACME, "no_locked_crate"],
  ]);
  assert.deepEqual(written(item(results, 0)), { repository: DRIVE, outcome: "opened_adoption_issue", issue: 101, crates: ["aster_forge_db"], linked: [] });
  assert.equal(drive.writes.length, 1);
  const created = createdBody(item(drive.writes, 0));
  assert.deepEqual(created.labels, ["Dependencies"]);
  assert.equal(created.title, "chore(deps): adopt AsterForge release bbbbbbb (aster_forge_db 0.1.0-alpha.6)");
  const body = defined(created.body);
  assert.ok(body.startsWith(`${adoptionMarker(DRIVE, REVISION)}\n`));
  // Partially affected: only the outdated crate is listed and updated.
  assert.match(body, /\| `aster_forge_db` \| `0\.1\.0-alpha\.5` \| `0\.1\.0-alpha\.6` \|/);
  assert.doesNotMatch(body, /\| `aster_forge_audit`/);
  assert.match(body, /```sh\nCARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE=allow cargo update -p aster_forge_db\n```/);
  // Breaking first, then behavior, and neither is repeated below.
  const impact = defined(/## Breaking and behavior changes\n\n([\s\S]*?)\n\n## /.exec(body)?.[1]);
  assert.match(impact, /^- \*\*Configuration validation \(breaking\)\*\*[\s\S]*\n- \*\*Commit outcome classification \(behavior\)\*\*/);
  assert.equal(body.match(/Configuration validation/g)?.length, 1);
  assert.match(body, /## Clippy contract\n\n`aster_forge_db` 0\.1\.0-alpha\.6 reaches[^\n]*not required at 0\.1\.0-alpha\.5[^\n]*\n\n- `sea_orm::TransactionTrait::begin` — use with_transaction\n\n/);
  assert.doesNotMatch(body, /sql_err|lock_exclusive/);
  assert.match(body, /since the previous release AsterCommunity\/AsterForge@a{40}\./);
  assert.match(body, /### Added\n\n- \*\*Read snapshots\*\*/);
  // A bare reference names AsterForge, not the downstream repository.
  assert.match(body, /\(AsterCommunity\/AsterForge#112\)/);
  assert.doesNotMatch(body, /Middleware release intent/);
});

test("subscribers without a lockfile are skipped and unsubscribed repositories are never read", async () => {
  const acme = fakeRepo({ lock: outdated, branch: "main" });
  const gate = fakeRepo({ lock: outdated });
  const opts = options({ [DRIVE]: fakeRepo({ lock: outdated }), [YGG]: fakeRepo(), [ACME]: acme, "AsterCommunity/AsterGate": gate });
  const results = await publishAdoptionIssues(opts);
  assert.deepEqual(opts.requested, [DRIVE, YGG, ACME]);
  assert.deepEqual(results.map((result) => result.outcome), ["opened_adoption_issue", "no_lockfile", "opened_adoption_issue"]);
  assert.deepEqual(gate.writes, []);
  // The lockfile is read from each subscriber's own default branch.
  assert.match(defined(createdBody(item(acme.writes, 0)).body), /`main` of this repository locks 2 of its crates/);
});

test("a rerun for the same release updates the marked issue instead of opening another", async () => {
  const drive = fakeRepo({ lock: outdated });
  const opts = options({ [DRIVE]: drive, [YGG]: fakeRepo({ lock: current }), [ACME]: fakeRepo({ lock: current }) });
  await publishAdoptionIssues(opts);
  const rerun = await publishAdoptionIssues(opts);
  assert.deepEqual(written(item(rerun, 0)), { repository: DRIVE, outcome: "adoption_issue_current", issue: 101, crates: ["aster_forge_db", "aster_forge_audit"], linked: [] });
  assert.deepEqual(drive.writes.map((write) => write[0]), ["createIssue"]);

  // Entries edited in an older section are not part of the batch.
  const edited = await publishAdoptionIssues({ ...opts, release: release({ entries: batchEntries(CHANGELOG.replace("Old entry", "Edited"), PREVIOUS_CHANGELOG) }) });
  assert.equal(item(edited, 0).outcome, "adoption_issue_current");

  // A changed rendering rewrites title and body in place and leaves the
  // labels maintainers added alone.
  await drive.labels.addIssueLabels(101, ["Priority: High"]);
  const changed = await publishAdoptionIssues({ ...opts, release: release({ entries: [] }) });
  assert.equal(item(changed, 0).outcome, "updated_adoption_issue");
  const update = item(drive.writes, -1);
  assert.deepEqual(update.slice(0, 2), ["updateIssue", 101]);
  assert.deepEqual(Object.keys(defined(update[2])).sort(), ["body", "title"]);
  assert.match(defined(item(drive.store, 0).body), /No changelog entry of this release is marked breaking or behavior-changing\./);
  assert.deepEqual(drive.labels.final(101).sort(), ["Dependencies", "Priority: High"]);
  assert.equal(drive.store.length, 1);
});

test("a closed issue for the release is left alone", async () => {
  const drive = fakeRepo({ lock: outdated, issues: [adoptionIssue(7, DRIVE, REVISION, { state: "closed" }), adoptionIssue(5, DRIVE, PREVIOUS)] });
  const results = await publishAdoptionIssues(options({ [DRIVE]: drive, [YGG]: fakeRepo({ lock: current }), [ACME]: fakeRepo({ lock: current }) }));
  assert.deepEqual(written(item(results, 0)), { repository: DRIVE, outcome: "adoption_issue_closed", issue: 7, crates: ["aster_forge_db", "aster_forge_audit"], linked: [] });
  assert.deepEqual(drive.writes, []);
});

test("a newer release links from the previous open adoption issue once", async () => {
  const humanQuote: IssueComment = { id: 1, body: supersededMarker(DRIVE, REVISION), user: { login: "someone", type: "User" } };
  const drive = fakeRepo({
    lock: outdated,
    issues: [
      adoptionIssue(5, DRIVE, PREVIOUS),
      adoptionIssue(6, DRIVE, "d".repeat(40), { state: "closed" }),
      // Another repository's marker, a pull request and an unmarked issue are not adoption issues of this repository.
      adoptionIssue(8, "AsterCommunity/Other", PREVIOUS),
      adoptionIssue(9, DRIVE, PREVIOUS, { pull_request: {} }),
      // A person's issue quoting a marker is never treated as an adoption issue.
      adoptionIssue(11, DRIVE, PREVIOUS, { user: { login: "someone", type: "User" } }),
      { number: 10, state: "open", body: null, labels: [{ name: "Dependencies" }] },
    ],
    comments: { 5: [humanQuote] },
  });
  const opts = options({ [DRIVE]: drive, [YGG]: fakeRepo({ lock: current }), [ACME]: fakeRepo({ lock: current }) });
  const results = await publishAdoptionIssues(opts);
  assert.deepEqual(written(item(results, 0)).linked, [5]);
  assert.deepEqual(drive.writes.map((write) => [write[0], write[0] === "createIssue" ? null : write[1]]), [["createIssue", null], ["createIssueComment", 5]]);
  const comment = item(drive.writes, 1);
  assert.match(String(comment[2]), new RegExp(`^${supersededMarker(DRIVE, REVISION)}\nAsterForge release AsterCommunity/AsterForge@b{40} is tracked in #101\.`));
  assert.match(defined(createdBody(item(drive.writes, 0)).body), /Earlier adoption issues that are still open: #5\. Each links here\./);

  // The rerun finds the bot comment and does not comment again.
  const rerun = await publishAdoptionIssues(opts);
  assert.deepEqual(written(item(rerun, 0)).linked, []);
  assert.equal(drive.writes.length, 2);

  // Rerunning the older release never comments on the newer release's issue.
  const older = await publishAdoptionIssues({ ...opts, release: release({ revision: PREVIOUS, previousRevision: undefined }) });
  assert.deepEqual(written(item(older, 0)), { repository: DRIVE, outcome: "updated_adoption_issue", issue: 5, crates: ["aster_forge_db", "aster_forge_audit"], linked: [] });
  assert.equal(drive.writes.filter((write) => write[0] === "createIssueComment").length, 1);
});

test("a late first run of an older release does not comment on a newer release's issue", async () => {
  // The newer release's issue (#20) exists; the older release had no issue yet.
  const drive = fakeRepo({ lock: outdated, issues: [adoptionIssue(20, DRIVE, REVISION), adoptionIssue(4, DRIVE, "d".repeat(40))] });
  const results = await publishAdoptionIssues(options({ [DRIVE]: drive, [YGG]: fakeRepo({ lock: current }), [ACME]: fakeRepo({ lock: current }) }, {
    release: release({ revision: PREVIOUS }),
  }));
  assert.deepEqual(written(item(results, 0)).linked, [4]);
  assert.deepEqual(drive.writes.filter((write) => write[0] === "createIssueComment").map((write) => write[1]), [4]);
});

test("a dry run reads and renders but writes nothing", async () => {
  const drive = fakeRepo({ lock: outdated, issues: [adoptionIssue(5, DRIVE, PREVIOUS)] });
  const ygg = fakeRepo({ lock: outdated, issues: [adoptionIssue(3, YGG, REVISION)] });
  const acme = fakeRepo({ lock: outdated, issues: [adoptionIssue(4, ACME, REVISION, { title: "stale" })] });
  const results = await publishAdoptionIssues(options({ [DRIVE]: drive, [YGG]: ygg, [ACME]: acme }, { dryRun: true }));
  const open = written(item(results, 0));
  assert.equal(open.outcome, "would_open_adoption_issue");
  assert.equal(open.issue, undefined);
  assert.deepEqual(open.linked, [5]);
  assert.match(defined(open.preview).body, /^<!-- forge-adoption: AsterCommunity\/AsterDrive b{40} -->/);
  assert.equal(written(item(results, 1)).outcome, "would_update_adoption_issue");
  assert.equal(written(item(results, 2)).outcome, "would_update_adoption_issue");
  for (const repo of [drive, ygg, acme]) {
    assert.deepEqual(repo.writes, []);
    assert.deepEqual(repo.labels.ops, []);
  }
  // An issue that already matches the rendering is reported as current.
  const preview = defined(written(item(results, 1)).preview);
  const same = fakeRepo({ lock: outdated, issues: [adoptionIssue(3, YGG, REVISION, preview)] });
  const again = await publishAdoptionIssues(options({ [DRIVE]: fakeRepo({ lock: current }), [YGG]: same, [ACME]: fakeRepo({ lock: current }) }, { dryRun: true }));
  assert.equal(item(again, 1).outcome, "adoption_issue_current");
});

test("an API failure in one subscriber fails the run after the others are processed", async () => {
  const drive = fakeRepo({ lock: outdated });
  const ygg = fakeRepo({ lock: outdated });
  const acme = fakeRepo({ lock: outdated });
  const failing = {
    ...ygg.client,
    getFileText: async () => {
      throw new Error("GET /repos/AsterCommunity/AsterYggdrasil/contents/Cargo.lock failed (403): Resource not accessible by integration");
    },
  } satisfies AdoptionClient;
  const repos = { [DRIVE]: drive, [YGG]: { ...ygg, client: failing }, [ACME]: acme };
  const error = await publishAdoptionIssues(options(repos)).then(
    () => assert.fail("expected the run to fail"),
    (caught: unknown) => caught,
  );
  if (!(error instanceof AggregateError)) throw new assert.AssertionError({ message: "expected an AggregateError", actual: error });
  assert.equal(error.errors.length, 1);
  assert.match(error.message, /failed for AsterCommunity\/AsterYggdrasil: GET .* failed \(403\)/);
  assert.match(error.message, /completed: AsterCommunity\/AsterDrive opened_adoption_issue, AsterCommunity\/AsterACME opened_adoption_issue/);
  assert.equal(drive.writes.length, 1);
  assert.equal(acme.writes.length, 1);

  // A failed write is reported the same way; the rerun completes it.
  const flaky = fakeRepo({ lock: outdated });
  let failures = 1;
  const failingCreate = {
    ...flaky.client,
    createIssue: async (body: IssueRequest) => {
      if (failures-- > 0) throw new Error("POST /repos/AsterCommunity/AsterACME/issues failed (502): Bad Gateway");
      return flaky.client.createIssue(body);
    },
  } satisfies AdoptionClient;
  const retry = options({ [DRIVE]: fakeRepo({ lock: current }), [YGG]: fakeRepo({ lock: current }), [ACME]: { ...flaky, client: failingCreate } });
  await assert.rejects(publishAdoptionIssues(retry), AggregateError);
  assert.equal(item(await publishAdoptionIssues(retry), 2).outcome, "opened_adoption_issue");
  assert.equal(flaky.store.length, 1);
});

test("a crate locked in several copies is updated by version spec", () => {
  const twoCopies = lock({ aster_forge_db: ["0.1.0-alpha.4", "0.2.0"], aster_forge_audit: "0.1.0-alpha.5" });
  const issue = renderAdoptionIssue({
    release: release(),
    repository: DRIVE,
    branch: "master",
    outdated: crateUpdates(twoCopies, release().crates).outdated,
    clippy: [],
    earlier: [],
    serverUrl: "https://github.com",
  });
  assert.match(issue.body, /cargo update -p aster_forge_db@0\.1\.0-alpha\.4 -p aster_forge_audit\n/);
  assert.match(issue.body, /\| `aster_forge_db` \| `0\.1\.0-alpha\.4`, `0\.2\.0` \| `0\.1\.0-alpha\.6` \|/);
});

test("git and path copies of the same name make the spec name the version or the source", () => {
  const crates = [{ name: "aster_forge_db", version: "0.1.0-alpha.6" }];
  const gitCopy = (version: string) => `[[package]]\nname = "aster_forge_db"\nversion = "${version}"\nsource = "git+https://github.com/AsterCommunity/AsterForge#abc"\n`;
  const pathCopy = (version: string) => `[[package]]\nname = "aster_forge_db"\nversion = "${version}"\n`;
  const specs = (source: string) => crateUpdates(source, crates).outdated.flatMap((crate) => crate.specs);
  // One registry copy next to a git copy of another version: the bare name is ambiguous.
  assert.deepEqual(specs(`${lock({ aster_forge_db: "0.1.0-alpha.5" })}\n${gitCopy("0.1.0-alpha.9")}`), ["aster_forge_db@0.1.0-alpha.5"]);
  // The same version from git (or a path): only the source tells them apart.
  assert.deepEqual(specs(`${lock({ aster_forge_db: "0.1.0-alpha.5" })}\n${gitCopy("0.1.0-alpha.5")}`), [
    "registry+https://github.com/rust-lang/crates.io-index#aster_forge_db@0.1.0-alpha.5",
  ]);
  assert.deepEqual(specs(`${lock({ aster_forge_db: "0.1.0-alpha.5" })}\n${pathCopy("0.1.0-alpha.5")}`), [
    "registry+https://github.com/rust-lang/crates.io-index#aster_forge_db@0.1.0-alpha.5",
  ]);
  // A single registry copy keeps the bare name.
  assert.deepEqual(specs(lock({ aster_forge_db: "0.1.0-alpha.5" })), ["aster_forge_db"]);
});

test("a body too long for GitHub links the changelog instead of quoting it", () => {
  const long = (title: string, impact: string) => `- **${title}${impact}** — ${"x".repeat(MAX_ISSUE_BODY / 2)}\n`;
  const content = {
    repository: DRIVE,
    branch: "master",
    outdated: crateUpdates(outdated, release().crates).outdated,
    clippy: [],
    earlier: [],
    serverUrl: "https://github.com",
  };
  const otherHeavy = renderAdoptionIssue({ ...content, release: release({ entries: parseChangelog(`## [Unreleased]\n\n${long("A", "")}${long("B", "")}${long("C (breaking)", "")}`.replace("C (breaking)** — xxxxx", "C (breaking)** — short")) }) });
  assert.ok(otherHeavy.body.length <= MAX_ISSUE_BODY);
  assert.match(otherHeavy.body, /## Breaking and behavior changes\n\n- \*\*C \(breaking\)\*\*/);
  assert.match(otherHeavy.body, /## Changelog\n\n[^\n]*\n\nOmitted here to stay within GitHub's issue size limit; see \[CHANGELOG\.md\]\(https:\/\/github\.com\/AsterCommunity\/AsterForge\/blob\/b{40}\/CHANGELOG\.md\)\./);
  const impactHeavy = renderAdoptionIssue({ ...content, release: release({ entries: parseChangelog(`## [Unreleased]\n\n${long("A", " (breaking)")}${long("B", " (breaking)")}${long("C", " (behavior)")}`) }) });
  assert.ok(impactHeavy.body.length <= MAX_ISSUE_BODY);
  assert.match(impactHeavy.body, /## Breaking and behavior changes\n\nOmitted here/);
  // A long batch keeps the title short.
  const many = renderAdoptionIssue({ ...content, release: release(), outdated: ["a", "b", "c", "d"].map((name) => ({ name: `aster_forge_${name}`, locked: ["0.1.0"], version: "0.2.0", specs: [`aster_forge_${name}`] })) });
  assert.equal(many.title, "chore(deps): adopt AsterForge release bbbbbbb (aster_forge_a 0.2.0, aster_forge_b 0.2.0 and 2 more crates)");
});

test("the mode does nothing without a forgeAdoption section", async () => {
  const result = await runForgeAdoption({
    config: fixture,
    workspace: "/nonexistent",
    repository: FORGE,
    dryRun: false,
    clientFor: () => assert.fail("no subscriber is read"),
  });
  assert.deepEqual(result, { outcome: "forge_adoption_not_configured" });
});

test("the mode reads the checkout and processes every subscriber", async () => {
  await withForge(async (workspace, { first, second }) => {
    const repos: Record<string, FakeRepo> = { [DRIVE]: fakeRepo({ lock: outdated }), [YGG]: fakeRepo({ lock: current }), [ACME]: fakeRepo({ lock: lock({ serde: "1.0.0" }) }) };
    const result = await runForgeAdoption({
      config,
      workspace,
      repository: FORGE,
      dryRun: true,
      serverUrl: "https://github.example/",
      contract,
      clientFor: (repository) => defined(repos[repository]).client,
    });
    if (result.outcome !== "forge_adoption_processed") throw new assert.AssertionError({ message: "expected a processed result", actual: result });
    assert.deepEqual([result.revision, result.previousRevision, result.crates, result.dryRun], [second, first, 1, true]);
    assert.deepEqual(result.subscribers.map((subscriber) => subscriber.outcome), ["would_open_adoption_issue", "up_to_date", "no_locked_crate"]);
    assert.match(defined(written(item(result.subscribers, 0)).preview).body, /\(https:\/\/github\.example\/AsterCommunity\/AsterForge\/blob\//);
  });
});
