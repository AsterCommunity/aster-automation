# Repository migration

## Target repository ownership

The target repository retains:

- `.github/aster-automation.json`
- event triggers and explicit workflow permissions
- product labels, path rules, expected workflow names, and diagnostic hints
- branch rules that require the configured aggregate gate

This repository owns the GitHub API client, state machines, rendering, validation, and recovery semantics.

## Pinned code is executed code

The action is TypeScript run without a build step. `action.yml` declares `runs.using: node24` with `main: src/action.ts`, and the runner executes the source directly by stripping types. There is no bundle, no `dist/` and no runtime dependency, so the commit a workflow's pin resolves to is exactly the code that runs. Review a pin update, or a release that moves the `vX.Y` tag a repository pins, by reading the source diff; there is no generated artifact to compare.

`AUTOMATION_PIN` below is the repository's one shared pin: a release tag `vX.Y` (the default), an exact release `vX.Y.Z` or a full commit SHA. See [Versioning](../README.md#versioning).

The one third-party module, the TOML parser, is vendored in `src/vendor/smol-toml/`: the package's published ESM build copied unmodified, with its license and a README naming the version, the source commit and how to update it. The action imports it by relative path like any other source file.

The maintainer CLI (`scripts/clippy-contract.ts`) is run the same way with Node.js 24 or newer and needs no `npm install`.

## Pull request workflow

```yaml
name: PR Automation

on:
  pull_request_target:
    types: [opened, reopened, synchronize, ready_for_review, converted_to_draft, closed]
  workflow_dispatch:
    inputs:
      pull_request_number:
        required: true
        type: string

permissions:
  checks: write
  contents: read
  issues: write
  pull-requests: write

jobs:
  synchronize:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@PINNED_CHECKOUT_SHA
        with:
          persist-credentials: false
      - id: app-token
        uses: actions/create-github-app-token@PINNED_APP_TOKEN_SHA
        with:
          app-id: ${{ vars.ASTER_AUTOMATION_APP_ID }}
          private-key: ${{ secrets.ASTER_AUTOMATION_PRIVATE_KEY }}
      - uses: AsterCommunity/aster-automation@AUTOMATION_PIN
        with:
          mode: pr-automation
          token: ${{ steps.app-token.outputs.token }}
```

## CI diagnostics workflow

Use the same trusted checkout and App-token steps, then invoke mode `ci-diagnostics`. The caller retains its complete `workflow_run.workflows` list because GitHub event subscriptions are workflow-file metadata, not action configuration.

`PR Gate` is intentionally limited to configured path-filtered CI. Add a separate scheduled trusted workflow invoking `reconcile-repository` and `milestone-dashboard`; this is the eventual-consistency repair path for missed workflow, fork-PR association, and App-identity events.

The `PR Readiness` check reports configured external checks, mergeability, draft state, current-head human review, and unresolved current review threads. It publishes facts and never dismisses reviews, resolves threads, or merges a pull request.

Use the strict body field `Tracking-Issue: #123` for a non-closing acceptance relationship. Native closing issue references remain the only relationship that can drive automatic issue closure.

### Incident state format

Each CI incident issue keeps its state in comments written by the automation, one per counted run, and the issue body is a summary rendered from them. A state record is a comment that starts with a hidden marker:

```text
<!-- aster-automation-incident-record {"v":1,"kind":"failure","run":"500.1","time":1764460800,...} -->
```

- `failure` records a failed attempt with the incident's fingerprint (its run link, commit, failed jobs and whether it looked like an infrastructure failure), `success` a successful attempt of the same workflow and branch, and `reset` a failure with another fingerprint that restarted this incident's recovery. `run` is `<run id>.<attempt>` and `time` the completion time in seconds.
- Occurrences, the recovery streak, the verification status, the latest failure and whether the incident is open are derived by replaying the records in comment order with the counting rules: a failure counts once whatever order it arrives in, one that completed before already counted runs only adds an occurrence, a success counts once and only after the newest counted failure (a successful rerun of the failing run counts), and the success that completes `recoverySuccesses` closes the incident. Replay keeps the bounded ledger and its floor, so a run that completed at or before the floor is treated as already seen.
- A record whose run was already counted is a no-op, so redelivered events and racing writers are harmless. Concurrent events for different commits each append their own record instead of rewriting the body, so no counted run or recovery step is lost; the summary is re-rendered by every writer until a listing after its write shows no new record. The issue state is only set by the writer whose record last decided it (or a later one), so a manual close stands until a new failure.
- Only comments by bot authors (GitHub Apps and `github-actions`) are read as records. Do not edit or delete them; doing so changes the incident's counts. Comments by people are ignored, and discussion on incident issues is unaffected.
- Each counted run adds one comment, so an incident accumulates one comment per counted failure and success, and every event that touches it reads them all (100 per request). If GitHub rejects a new comment, the diagnostics run fails and the run is not recorded; the action does not retry. It is recorded when a later event for the same commit sweeps it, or when the failed diagnostics run is rerun. Events for other commits do not sweep it.

### Migrating existing incidents

Incidents created by earlier releases, including the run ledger release (`<!-- aster-automation-ledger: ... -->` in the body), are migrated on the first event that touches them. That event appends one `baseline` record copied from the body: occurrences, recovery streak, verification status, open or closed, the run ledger with its floor (or, for incidents from before the ledger, the latest run as a counted failure of any attempt with its completion time resolved once), and the latest failure's run link, commit and failed jobs. The body is then rewritten as a summary carrying `<!-- aster-automation-incident-summary: v1 -->`; a body with that marker is never read as state again. Racing migrations may each append a baseline; replay uses the first.

No manual step is needed. Upgrade every caller of `ci-diagnostics` in a repository to the same pin: a caller on an earlier release would keep writing counts into the body, which this release no longer reads.

## Validation workflow

Call modes `validate-config` and `validate-repository` after checkout. Both modes perform no GitHub writes; `validate-repository` cross-checks workflow names, diagnostics subscriptions, and the shared automation pin, and requires each `workflows` rule's `paths` to equal its workflow's pull-request `paths` (`["**"]` for an unfiltered workflow; workflows that never run for pull requests have no rule). See [Workflow rules](../README.md#workflow-rules).

## Acceptance

- The target repository configuration validates.
- Type checking, unit tests and the `Self-test` workflow pass in the shared repository.
- A target pull request receives labels and one aggregate gate from the pinned action.
- A source workflow completion updates the same gate and diagnostic comment.
- A readiness check explains external-check, review, draft, conflict, and thread blockers for the current head.
- A scheduled sweep repairs a missed event without requiring a new pull request push.
- Closing a pending pull request completes its gate as cancelled.
- A default-branch failure creates or updates one fingerprinted incident, reopens that same issue when the failure recurs after recovery, and closes only after the configured success streak.
- API write actors are the organization App bot after identity cutover.

## Shared clippy contract

`contracts/clippy-disallowed-methods.json` is the single source for SeaORM entry points that must go through AsterForge primitives (raw `begin`/`commit`, `lock_exclusive`, `DbErr::sql_err`, the `MigratorTrait` `up`/`down`/`fresh`/`refresh`/`reset` that `aster_forge_db_migration::run_product_migrations` replaces, and the entity DDL builders `Schema::create_{table,table_with_index,index,enum}_from_entity`, `Schema::create_enum_from_active_enum` and `SchemaBuilder::{register, apply}`, because a table's DDL comes only from its migration entries; `SchemaBuilder::sync` and `get_schema_registry` exist only with SeaORM's `schema-sync` and `entity-registry` features, which no AsterCommunity repository enables, so they are not listed: clippy warns about a path it cannot resolve, and a repository that enables `schema-sync` adds them first). It also lists the direct system clock reads `chrono::Utc::now`, `chrono::Local::now` and `std::time::SystemTime::now`, and the direct read of a time source, `aster_forge_utils::time::TimeSource::now`: all time is read through `aster_forge_db::clock::Clock`, one handle built at startup over a `TimeSource` (`SystemClock` in production, `ManualClock` in tests) and shared with `ForgeReady::with_clock`, which reads microseconds outside any leap second, never panics before 1970, and reads only with a lock witness (`now(&held)`) or a named `WaitBound` (`now_unlocked`, AsterCommunity/AsterForge#404); elapsed time uses `std::time::Instant`. A crate without `aster_forge_db` (ACME, shortlinker, the parts of Forge below it) reads an injected `aster_forge_utils::time::TimeSource` instead, after its own lock where one applies; that is why the three system clock entries stay gated on `aster_forge_utils`, while the `TimeSource::now` entry is gated on `aster_forge_db`, which ships `Clock`. It lists `sea_orm::ConnectionTrait::execute_unprepared`, which skips SeaORM's metric callback, so the statement never reaches the `db.client.*` metrics: `aster_forge_db::ExecuteSql::execute_sql` runs SQL text through the prepared-statement protocol, where the connection's own callback records it, and `execute_unprepared_sql` runs what that protocol refuses (scripts of several statements on PostgreSQL and MySQL, MySQL statements such as `LOCK TABLES` or `CREATE TRIGGER`) and records one query metric into the recorder it is given. Each entry is gated on one crate: the top-level `crate` (`aster_forge_db`), or the entry's own `crate` when its replacement ships elsewhere (the `MigratorTrait` and entity DDL entries use `aster_forge_db_migration`, the clock entries `aster_forge_utils`). `since` is the release of that crate that ships the replacement. A repository is required to carry exactly the entries whose `since` is at or below the oldest registry version of their gate crate in its `Cargo.lock`, so a lint never points at a primitive the repository cannot call yet; an entry whose gate crate is not in `Cargo.lock` is not required. A `Cargo.lock` copy that is not from a registry is a source checkout: a package without `source` (AsterForge's own workspace, a path dependency or a `[patch]` to a local checkout) or a git dependency (a product pinned to an AsterForge commit). It carries every entry gated on that crate, because its replacements are in the tree while its manifest version may lag until the release sync.

Opt in with:

```json
"clippyContract": { "path": "clippy.toml" }
```

`validate-repository` then rejects a missing or edited managed block. The caller's `validate-repository` workflow must also run when `Cargo.lock` or `clippy.toml` change: add both to its `paths` filter, otherwise an AsterForge upgrade or a hand edit never reaches the check. The action never writes to the repository; update the block locally with the pinned revision after upgrading AsterForge or the automation pin:

```bash
node scripts/clippy-contract.ts sync ../AsterProduct
```

The block lives inside the single `disallowed-methods` array, which must be written as a multi-line array. Repository-owned entries stay in the same array outside the markers and are preserved. Code that genuinely needs a raw entry point opts out with `#[expect(clippy::disallowed_methods, reason = "...")]`, keeping the reason at the call site.

### Automatic sync pull requests

Add a step to the scheduled reconciliation workflow so drift becomes a pull request instead of a failed check. Runs must be serialized: two overlapping runs that both see no open pull request could both reset the branch, discarding fixes a maintainer pushed in between. Keep a workflow-level concurrency group that queues instead of cancelling:

```yaml
concurrency:
  group: repository-reconciliation
  cancel-in-progress: false
```
 The App token needs write access to contents and pull requests, and the checkout keeps `persist-credentials: false` because every write goes through the API:

```yaml
      - id: clippy-token
        uses: actions/create-github-app-token@PINNED_APP_TOKEN_SHA
        with:
          app-id: ${{ vars.ASTER_AUTOMATION_APP_ID }}
          private-key: ${{ secrets.ASTER_AUTOMATION_PRIVATE_KEY }}
          permission-contents: write
          permission-pull-requests: write
          permission-issues: write
      - uses: AsterCommunity/aster-automation@AUTOMATION_PIN
        with:
          mode: sync-clippy-contract
          token: ${{ steps.clippy-token.outputs.token }}
```

The mode only runs on the default branch. With no open pull request it resets `aster-automation/clippy-contract` to the checked-out commit, writes the synchronized file, and opens a pull request; pull requests opened by the App run the repository's CI, so new clippy violations show up there. While the pull request is open, maintainers may push violation fixes to its branch: later contract changes are added as new commits computed from the branch's own `clippy.toml` and the branch is never reset. Once the default branch carries the current block (merged, or synchronized by hand) the stale pull request is closed.

A new AsterForge primitive adds its entries here (with `since` set to its first release) in the same change set that syncs AsterForge's own `clippy.toml`.
