# AsterCommunity Automation

Deterministic GitHub pull-request and CI lifecycle automation shared by AsterCommunity repositories.

The action owns reusable mechanics; each target repository owns its product-specific path, label, workflow, and diagnostic configuration in `.github/aster-automation.json`.

## Capabilities

- Idempotent changed-file labels while preserving human-owned labels; every entry point adds or removes only the labels it changes, never replacing the list.
- Native closing-issue lifecycle synchronization through GitHub GraphQL relationships.
- One aggregate Check Run for path-filtered workflows.
- One separate `PR Readiness` Check Run for external checks, mergeability, draft state, current-head human review, and unresolved threads.
- One update-in-place diagnostic comment per pull request HEAD.
- Fingerprinted default-branch and scheduled CI incident Issues that accumulate recurrences, reopen after later regressions, and close after consecutive-success recovery; each event sweeps every completed run of its commit, so an event displaced by the per-SHA concurrency group is not lost. Each counted run is an append-only state record comment and the issue body is a summary derived from them, so concurrent events for different commits never overwrite each other's counts.
- Scheduled open-PR reconciliation that repairs missed events, fork routing gaps, stale labels, readiness reports, and tracking-issue lifecycle.
- Deterministic milestone release-readiness dashboards and repository workflow/pin contract validation.
- An opt-in AI-attribution gate that files one Request Changes review on a pull request whose commits carry AI attribution, quotes the repository's own policy, and dismisses itself once the head is clean; see [AI attribution gate](#ai-attribution-gate).
- An opt-in contributor notice that posts the repository's own text as one comment on a pull request — contribution requirements, project status, or maintenance state — and updates that comment in place when the notice changes; see [Contributor notice](#contributor-notice).
- Superseded-head cleanup and closed pull request recovery that terminate abandoned pending gates across the full PR history.
- Configuration validation without runtime dependencies or generated bundles.
- A shared clippy `disallowed-methods` contract that keeps raw SeaORM transaction, locking and error-inspection entry points behind their AsterForge replacements, keeps entities from creating tables, keeps code from reading the system clock directly and keeps SQL text on a path the database query metrics see, each entry gated by the locked registry version of the crate that ships its replacement (`aster_forge_db`, including `ExecuteSql` for raw `execute_unprepared`, `aster_forge_db_migration` for the `MigratorTrait` migration entry points and the entity DDL builders, or `aster_forge_utils` for the system clock reads; a direct `TimeSource::now` is gated on `aster_forge_db`, whose `clock::Clock` replaces every clock read). A workspace, path or git copy of the gate crate is a source checkout whose manifest version may lag the release, so it carries every entry gated on it.
- An opt-in guard that rejects Rust code classifying errors by their message text, with reasoned, audited exemptions.
- An opt-in guard, gated on `aster_forge_db` `0.1.0-beta.1`, that reports wall-clock readings taken outside the lock they date (an unlocked reading in transaction code, a reading passed into a function that takes a lock, a reading carried into a transaction closure), with reasoned allowances in the repository configuration.
- An opt-in guard that rejects test-only crate features, such as `aster_forge_db/test-support`, in the normal feature graph of a shipping build, naming the member and the dependency path that enables them.
- An opt-in organization floor for the root `Cargo.toml` `[workspace.lints]`: every repository sets at least the shared lints at their minimum level, and may be stricter but never looser.
- Adoption issues in opt-in downstream repositories after an AsterForge release batch is published, one per repository and batch, with the crates to update, the upgrade command, breaking changes and the clippy contract entries the update starts to require.

## Trust boundary

- `pull_request_target` and `workflow_run` callers execute a pinned copy of this action (a release tag that only repository admins can move, or a full commit SHA; see [Versioning](#versioning)) and checkout only the target repository's trusted default branch.
- Pull request titles, bodies, paths, job names, logs, and links are data, never shell source.
- The repository configuration is JSON, bounded to 256 KiB, validated before API writes, and constrained to `GITHUB_WORKSPACE`.
- A GitHub App installation token is the intended production identity. A workflow `GITHUB_TOKEN` remains suitable during migration.
- Models do not control merge, release, priority, security, or incident closure decisions.
- Incident state records are trusted only from bot authors (GitHub Apps and `github-actions`); a record comment posted by a person is ignored, so anyone able to comment cannot change an incident's counts.

## Usage

Copy and adapt [`examples/asterdrive.json`](examples/asterdrive.json) to `.github/aster-automation.json`, then pin the action to a release (see [Versioning](#versioning)):

```yaml
- uses: AsterCommunity/aster-automation@vX.Y
  with:
    mode: pr-automation
    token: ${{ steps.app-token.outputs.token }}
    config-path: .github/aster-automation.json
```

Supported modes:

- `pr-automation`
- `ci-diagnostics`
- `pr-readiness`
- `ai-attribution` — runs the [AI attribution gate](#ai-attribution-gate) for the triggering pull request
- `contributor-notice` — runs the [contributor notice](#contributor-notice) for the triggering pull request
- `reconcile-repository`
- `milestone-dashboard`
- `sync-clippy-contract` — from a scheduled default-branch run, opens or refreshes the `aster-automation/clippy-contract` pull request when the managed `clippy.toml` block is out of date, and closes it once the default branch is in sync
- `forge-adoption-issues` — AsterForge only: run after a release batch is published, from a full-history checkout of the release commit. For every repository in `forgeAdoption.subscribers` whose default-branch `Cargo.lock` locks an older version of a published crate, opens one adoption issue (or updates the one for this release) listing those crates old → new, the `CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE=allow cargo update -p ...` command, the breaking and behavior changes, the clippy contract entries the new versions of their gate crates start to require, and the other changelog entries of the batch; older adoption issues that are still open get one comment linking the new one. Set `dry-run: true` to print the issues without writing
- `check-test-only-features` — runs the [test-only feature guard](#test-only-feature-guard) on the workspace whose root `Cargo.toml` is the `manifest-path` input (absolute or relative to `GITHUB_WORKSPACE`), with every member shipping; for workspaces that exist only during the job, such as a project generated from a template. It reads no automation configuration
- `validate-config`
- `validate-repository` — additionally rejects path patterns in `labels.rules` and `workflows` that match no tracked file, so renamed or deleted directories cannot silently disable labels and CI triggers
- `validate-repository` — additionally requires every `workflows` rule to describe exactly when its workflow runs for a pull request; see [Workflow rules](#workflow-rules)

- `validate-repository` with `clippyContract` — additionally requires the managed block in the repository's `clippy.toml` to match [`contracts/clippy-disallowed-methods.json`](contracts/clippy-disallowed-methods.json) for its gate crates in `Cargo.lock`: entries follow the oldest registry copy of each gate crate, and a workspace, path or git copy is a source checkout that carries every entry gated on it. An entry whose root crate is not a package in `Cargo.lock` (`std`, `core` and `alloc` are always present; `sea-orm` matches the path root `sea_orm`) is omitted, because Clippy would warn about a path it cannot resolve in a crate without that dependency; the sync pull request lists the omitted entries. The comparison uses package names: a package whose `[lib] name` differs from its package name is not detected. Run `node scripts/clippy-contract.ts sync <repository>` from the pinned revision to update it
- `validate-repository` with `messageClassificationGuard` — additionally rejects Rust code that classifies errors by their message text; see [Message classification guard](#message-classification-guard)
- `validate-repository` with `clockReadingGuard` — additionally, once `Cargo.lock` locks `aster_forge_db` `0.1.0-beta.1` or later, rejects clock readings taken outside the lock they date; see [Clock reading guard](#clock-reading-guard)
- `validate-repository` with `testOnlyFeatureGuard` — additionally rejects test-only crate features in a shipping build; see [Test-only feature guard](#test-only-feature-guard)
- `validate-repository` with `workspaceLintFloor` — additionally requires the root `Cargo.toml` to set every lint of [`contracts/workspace-lints.json`](contracts/workspace-lints.json) at its floor level or stricter; see [Workspace lint floor](#workspace-lint-floor)
- `validate-repository` with `cargoDenyBans` — additionally requires the repository's `deny.toml` `[bans]` table to carry every crate of [`contracts/cargo-deny-bans.json`](contracts/cargo-deny-bans.json) with its allowed wrappers; see [cargo-deny bans](#cargo-deny-bans)
- `validate-repository` with `codecovContract` — additionally requires the repository's `codecov.yml` to equal [`contracts/codecov.yml`](contracts/codecov.yml), the shared Codecov thresholds, flags and ignore list; see [codecov contract](#codecov-contract)
- `validate-repository` with `aiAttribution` — additionally requires the configured policy file to be a tracked file; see [AI attribution gate](#ai-attribution-gate)
- `validate-repository` with `contributorNotice` — additionally requires the configured notice file to be a tracked file; see [Contributor notice](#contributor-notice)

### Workflow rules

`PR Gate` waits for every workflow in `workflows` whose `paths` match a changed file of the pull request, so each rule must say exactly when GitHub starts that workflow for a pull request. `validate-repository` reads the workflow file whose top-level `name:` is the rule's `name` and rejects, listing every mismatch of every rule:

- a rule whose workflow has neither a `pull_request` nor a `pull_request_target` trigger (a tag-only release, a scheduled benchmark, a docs deploy): the gate would wait for it forever. Remove the rule; workflows that do not run for pull requests stay out of `workflows` (they can still be subscribed by `CI Diagnostics`);
- a path only the workflow has: the gate would pass before that run finishes;
- a path only the rule has: the gate would wait for a run that never starts;
- several workflow files with the rule's name, and a trigger the reader cannot interpret (for example `paths-ignore`, which a rule cannot express).

Paths are compared as sets of the literal patterns, so order does not matter but equivalent spellings do. A workflow with both pull-request events runs for the union of their `paths`. A pull-request event without a `paths` filter runs for every pull request; its rule must be exactly `"paths": ["**"]`, which matches every changed file. Branch and activity-type filters are not compared. The trigger is read without a YAML dependency, covering block and flow sequences, quoted scalars, comments, and anchors with aliases defined inside `on:` (`paths: &paths` on `push`, `paths: *paths` on `pull_request`).

### Message classification guard

Deciding what an error means from its rendered text breaks silently: rewording a message, or user data inside one (an object key containing `429`, a column named `unique_…`), changes retryability or the HTTP status without any compile error or test failure. Classify errors by their structure instead: a variant, an error kind, a status or error code, a constraint name the driver reports. Clippy's `disallowed-methods` cannot express this because `str::contains` is fine almost everywhere, so `validate-repository` runs a dedicated guard over the tracked `.rs` files matching the configured globs:

```json
"messageClassificationGuard": {
  "paths": ["src/**/*.rs", "crates/*/src/**/*.rs"]
}
```

Every pattern must match at least one tracked Rust file. A finding is rendered error text followed or preceded by a text test:

| Rendered text | Examples |
| --- | --- |
| `.to_string()` of an error-named value (`e`, `err`, `error`, `source`, `cause`, `*_err`, `*_error`, `err_*`, `error_*`) | `error.to_string()`, `self.last_error.to_string()` |
| `.unwrap_err().to_string()`, `.expect_err(…).to_string()` | `result.unwrap_err().to_string()` |
| `.message()` and any `*_message()` accessor | `err.message()`, `error.protocol_message()` |
| `format!` of an error-named value | `format!("{error:?}")`, `format!("{}", err)` |
| a variable or field named like a message | `message`, `msg`, `errmsg`, `*_message`, `*_msg`, `error_text`, `err_str`, `error_string`, `status.error_message` |
| an error-rendering helper | `format_sdk_error(&err)`, `Self::render_error(…)`, `error_chain(err)` |
| a local bound to any of the above | `let marker = error.to_string();` then `marker` |

each optionally followed by `.to_ascii_lowercase()`, `.to_lowercase()`, `.as_str()`, `.trim()` or similar conversions, and

| Text test | Example |
| --- | --- |
| `.contains(`, `.starts_with(`, `.ends_with(`, `.find(`, `.rfind(`, `.strip_prefix(`, `.strip_suffix(` with any argument | `message.contains(needle)`, `message.find(prefix)?` |
| `==` / `!=` against a string literal, on either side; for every form but a message-named variable, against any value | `msg == "timed out"`, `"busy" != error.to_string()`, `err.message() == duplicate_name_message(name)` |
| `matches!` or `match` with string-literal patterns | `matches!(message.as_str(), "a" \| "b")` |
| passing it to an `infer*` / `classify*` function | `infer_storage_error_kind(error.message())` |

The scanner lexes each file just enough to ignore comments and the contents of string, raw string, byte string and character literals, and matches across lines, so formatting, method chains, `?`, and macro invocations and `macro_rules!` bodies are all covered.

Test code is skipped: files under a `tests` or `test_support` directory, `tests.rs`, `*_tests.rs` and `test_support.rs` files, files starting with `#![cfg(test)]`, items whose attributes require a test build (`#[cfg(test)]`, `#[cfg(all(…, test, …))]`, a `cfg(any(…))` of test-only predicates, or a test attribute such as `#[test]`, `#[tokio::test]` or `#[sqlx::test(…)]`), covering inline `mod x { … }` blocks, functions and impls, and files that only test code declares: a test-only `mod x;` (resolved like rustc: `x.rs` or `x/mod.rs` next to a crate root or `mod.rs`, otherwise in the directory named after the declaring file, or the item's `#[path]` wherever it sits among the attributes) and every `mod` a test file declares in turn. A file that production code also declares stays in the scan. Declarations are read from every tracked Rust file, including files outside `paths`. Limits: `#[cfg(any(test, feature = "…"))]` and `cfg_attr` are production code; a `mod x;` inside an inline module is resolved as if it were declared at the top of the file; a local bound from error text stops counting at the next `let` or assignment of the same name, even one in an inner block; a multi-line attribute between a marker and its `fn` ends the marker's comment block.

A finding that cannot be fixed yet needs an explicit, reasoned exemption, a plain `//` comment (not a doc comment):

```rust
// aster-allow(message-classification): aria2 reports these only as text under code 1 (AsterDrive#800)
```

A marker exempts the findings whose expression has it on one of its lines, the findings directly below its comment block, the findings in the head of the statement directly below its comment block (up to the statement's first `{` or `;`, so one marker covers an `if a || b || c {` condition), or, when it is in the comment and attribute lines directly above a `fn`, every finding in that function. Link the issue tracking the removal; removing the marker is part of closing it. Validation fails, naming `file:line`, the matched form and the source, with a link to this section, for every finding without a marker, every marker without a reason, and every marker that exempts nothing, so stale markers are removed once the code is fixed.

### Clock reading guard

A wall-clock reading dates the write it is stored with. Taken before a lock wait, it is older than that write by however long the lock was contended, so a deletion grace period, an expiry or an ordering decided under the lock is off by that wait. AsterForge's `Clock` reads either after a lock (`now(&held)`, which takes the lock's witness) or with a named wait bound (`now_unlocked(WaitBound)`), and lock-taking code gets a `TxnClock` that has only the first (AsterCommunity/AsterForge#849). What the types cannot see is a reading taken elsewhere and carried in as a value, so `validate-repository` runs a source guard over the tracked `.rs` files matching the configured globs:

```json
"clockReadingGuard": {
  "paths": ["src/**/*.rs", "crates/*/src/**/*.rs"],
  "transactionTypes": ["AuthTxn"],
  "lockFunctions": ["lock_by_id", "find_by_id_locked"],
  "nowParameters": ["at"],
  "allow": [
    {
      "path": "crates/aster_forge_tasks/src/queue/store/claim.rs",
      "function": "claim_cancellations",
      "rule": "G1",
      "reason": "every row lock after the reading is SKIP LOCKED, so nothing waits behind it"
    }
  ]
}
```

The guard applies once `Cargo.lock` locks `aster_forge_db` `0.1.0-beta.1` or later (the oldest registry copy decides, as for the clippy contract), or has a source copy that is not from a registry (AsterForge's own workspace, a path dependency, a `[patch]` to a local checkout or a git dependency); before that, `validate-repository` reports the gate and scans nothing. Every pattern in `paths` must match a tracked Rust file either way. `transactionTypes`, `lockFunctions` and `nowParameters` add the repository's own names to the built-in ones; all three are optional. `lockFunctions` are globs over the function name (`*` for any run of characters); list only helpers that take a lock. In Forge's naming a `*_locked` helper such as `update_locked` usually works under a lock its caller already holds, so a `*_locked` glob reports every function that receives `now` and calls one. Product lock helpers are opt-in, not built in as the issue first proposed, for that reason.

| Rule | Finding | Built-in names |
| --- | --- | --- |
| G1 | `.now_unlocked(` (or `Clock::now_unlocked(`) in transaction code: in a function with a transaction parameter, inside a closure passed to a `with_transaction` / `with_transaction_*` call, or after `begin_write(` and before the next `commit(` / `rollback(` in the same function | a parameter whose type is `InTransaction` or `DatabaseTransaction` at its head, after `&`, a lifetime, `mut`, `impl` or `dyn` (`&impl InTransaction`, `&sea_orm::DatabaseTransaction`, `&mut dyn InTransaction`), or a generic bounded by one in the generics or the `where` clause (`C: Send + InTransaction`); a name only inside a closure signature (`FnOnce(&DatabaseTransaction)`) or generic arguments (`Store<Txn = DatabaseTransaction>`) is not one |
| G2 | a function with a `DateTime<Utc>` parameter named `now` (path-qualified types included) whose body calls a lock-family function: a function that takes a lock takes the clock and reads after the lock | Forge's lock family by exact name: `one_for_update`, `all_for_update`, `touch_one_for_update`, `one_for_share`, `all_for_share`, `ensure_locked`, `insert_locked`; a call whose name or arguments say `skip_locked` / `SkipLocked` never waits and is not one |
| G3 | a `let` bound from `now_unlocked(` and used inside a later `with_transaction` / `with_transaction_*` closure in the binding's block: a reading taken before the transaction, reused by every retry | |

Each finding names the file, the line, the rule, what made it one and the innermost enclosing function. The scanner shares the message classification guard's lexer, so comments and the contents of string literals never match, and it skips test code exactly as that guard does: test paths, `#![cfg(test)]` files, test-only items and files only test code declares. A `#[cfg(any(test, feature = "testing"))]` module, such as a crate's `testing` feature module, is production code and is scanned.

Precision comes before recall, because every false positive costs each product an allowance; only these literal shapes are findings. Known limits:

- A value derived from a reading (`let cutoff = now - retention;`) is not followed into the closure, and neither is a reading captured by a closure stored in a variable before the transaction call or passed through a helper function.
- A parameter or binding renamed on the way (`let at = now;`) is not followed, and G2 only knows the names in `nowParameters`; a `&DateTime<Utc>` or `Option<DateTime<Utc>>` parameter is not a reading.
- A transaction reached through a type the guard does not know (a `ConnectionTrait` generic, a struct field, an `impl` block's generic, a wrapper such as `Option<&DatabaseTransaction>`, an alias missing from `transactionTypes`) is not transaction code, and a lock taken through a helper whose name matches no glob is not a lock.
- G3 reads scope from the text: the binding counts until the end of its block or the next place the name is bound in a pattern (`let`, `if let`, a closure parameter, `for`, a `match` arm), and inside the closure until such a binding there. The binding check is broad (a `| now |` in a boolean expression counts), which can only drop a finding. Paths (`Instant::now()`), fields, struct field labels and `name = …` (an assignment or a macro's named argument) are not uses.
- G1 counts a `begin_write(` region up to the next `commit(` or `rollback(` call in the function's text, whatever the control flow.
- Code outside any function (a `static` initializer) is not scanned.

A finding whose reading is correct gets an entry in `allow` with its `path` (the repository-relative file), `function` (the innermost enclosing function, as the finding names it), `rule` and `reason`, for example a reading after a lock on another row that the lock order covers, or a `SKIP LOCKED` claim. One entry covers every finding of its rule in every function of that name in that file. Validation fails, naming `file:line`, the rule, the reason it is a finding and the source line, with a link to this section, for every finding no entry covers, and for every entry that matches no finding, so an entry is removed once its code changes.

### Test-only feature guard

Some crates have features that exist only for tests and turn on code in whatever they are compiled into: `aster_forge_db/test-support` makes `pause_point!` live and enables the `interleave` scenario API and `fail_commit`, and `database-container-tests` implies it. Products enable them in `[dev-dependencies]` only. With Cargo resolver 2 or later, dev-dependency features never reach a non-test build, but one workspace member that enables such a feature in normal `[dependencies]` makes Cargo's feature unification compile it into the release binary, without any error. [`contracts/test-only-features.json`](contracts/test-only-features.json) lists these features per crate, each entry with the first release of the crate in which they are test-only (`since`):

```json
{ "crate": "aster_forge_db", "features": ["test-support", "database-container-tests"], "since": "0.1.0-alpha.6" },
{ "crate": "aster_forge_db_migration", "features": ["test-support", "database-container-tests"], "since": "0.1.0-alpha.4" },
{ "crate": "aster_forge_audit", "features": ["database-container-tests"], "since": "0.1.0-alpha.7" },
{ "crate": "aster_forge_mail", "features": ["database-container-tests"], "since": "0.1.0-alpha.5" },
{ "crate": "aster_forge_tasks", "features": ["database-container-tests"], "since": "0.1.0-alpha.5" },
{ "crate": "aster_forge_config", "features": ["database-container-tests"], "since": "0.1.0-alpha.5" },
{ "crate": "aster_forge_runtime", "features": ["database-container-tests"], "since": "0.1.0-alpha.5" },
{ "crate": "aster_forge_auth", "features": ["test-support", "database-container-tests", "login-backoff-redis-tests"], "since": "0.1.0-alpha.6" },
{ "crate": "aster_forge_middleware", "features": ["shared-rate-limit-redis-tests"], "since": "0.1.0-alpha.7" },
{ "crate": "aster_forge_logging", "features": ["test-support"], "since": "0.1.0-alpha.4" },
{ "crate": "aster_forge_mail", "features": ["test-support"], "since": "0.1.0-beta.1" },
{ "crate": "aster_forge_config", "features": ["test-support", "test-support-notification"], "since": "0.1.0-beta.1" },
{ "crate": "aster_forge_tasks", "features": ["test-support"], "since": "0.1.0-beta.1" },
{ "crate": "aster_forge_runtime", "features": ["test-support"], "since": "0.1.0-beta.1" },
{ "crate": "aster_forge_audit", "features": ["test-support"], "since": "0.1.0-beta.1" },
{ "crate": "aster_forge_cache", "features": ["test-support"], "since": "0.1.0-beta.1" },
{ "crate": "tokio", "features": ["test-util"], "since": "0.2.0" }
```

`aster_forge_db_migration/test-support` adds `testing`, the panicking schema and identifier assertions domain crates run in their tests; `database-container-tests` (in `aster_forge_db_migration` and each domain crate) enables the PostgreSQL and MySQL tests (RFC 0001, RFC 0002). `aster_forge_logging/test-support` adds `test_support::CapturedLogs`, the scoped log capture tests assert on (AsterCommunity/AsterForge#295). `aster_forge_auth/login-backoff-redis-tests` and `aster_forge_middleware/shared-rate-limit-redis-tests` turn on the cache's Redis backend for the Redis container tests of the shared login backoff (AsterCommunity/AsterForge#126) and the deployment-wide rate limits (AsterCommunity/AsterForge#190). `aster_forge_mail/test-support` adds the outbox reads `MailOutboxStore::find` and `find_latest` and the test sender's `SmtpFailure::refused`, and `aster_forge_config/test-support` adds `SystemConfigStore::delete_any`, which deletes system rows too; its `test-support-notification` (same release) adds `testing::ScriptedConfigNotifier`, `InMemoryConfigNotifier::published` and `ConfigSyncRuntime::disabled_for` without `store` or `aster_forge_db/test-support` (AsterCommunity/AsterForge#987), and `aster_forge_tasks/test-support` adds `ScheduledTaskDbStore::find`, a scheduled task's state, and `aster_forge_runtime/test-support` adds `RuntimeLeaseDbStore::find`, a lease row as stored (AsterCommunity/AsterForge#377), and `aster_forge_audit/test-support` adds the retention cleanup `AuditLogRetention` and the writer's fault control `AuditWriter::faults()` (AsterCommunity/AsterForge#913); all five also enable `aster_forge_db/test-support`. `aster_forge_cache/test-support` exposes the `cache_backend_forward!` forwarding macro for `CacheBackend` test doubles and its `__private` support (AsterCommunity/AsterForge#989, PR #1009); it enables no `aster_forge_db/test-support`. `tokio`'s `test-util` feature exposes `tokio::time::pause`/`advance` and `#[tokio::test(start_paused = true)]` for deterministic timing tests; it is a third-party crate, and the first release that has it is `0.2.0`. Products enable it in `[dev-dependencies]` only, so resolver 2 keeps it out of shipping builds.

Enable the guard in `validate-repository`:

```json
"testOnlyFeatureGuard": {
  "manifestPath": "Cargo.toml",
  "exclude": ["my_test_helpers"]
}
```

Both fields are optional; `{}` checks the workspace of the root `Cargo.toml` with every member shipping; unknown fields are rejected. `exclude` lists, by package name, members that never ship, such as a `publish = false` crate of test helpers; each must be a workspace member, and a new member ships until it is excluded. Excluding a member removes it as a starting point, not from the graph: a shipping member that depends on it normally still fails.

For every locked copy of a listed crate the contract applies to (a source copy that is not from a registry always: a workspace member, as in AsterForge; a path dependency, as in a project patched to an AsterForge checkout; or a git dependency pinned to an AsterForge commit, each a source checkout whose manifest version may lag behind the release that adds an entry; a registry copy from `since`; a crate that is not in `Cargo.lock` is skipped; copies of one version from different sources are selected by source), the guard asks Cargo for the inverted feature graph of the shipping members with normal edges only, every feature of every shipping member and every target platform:

```bash
cargo tree --locked --workspace [--exclude <member> ...] --all-features --target all \
  --edges features,normal --invert <crate>@<version> --prefix depth
```

`cargo metadata` cannot answer this: it reports one feature set per package with dev-dependencies unified in. Each path from a listed feature to a shipping member or member feature fails validation, one line per member and feature with the shortest path, for example:

```text
app: aster_forge_db 0.1.0-alpha.6 feature "test-support" via app/default -> app v0.1.0 -> lib/default -> lib v0.1.0 -> aster_forge_db/database-container-tests -> aster_forge_db/test-support
```

This covers a direct normal dependency, a dependency through another member or any other crate, a feature implied by another feature, a member feature that forwards a test-only feature (all member features are checked, since any of them may be in a release build), and a platform-specific dependency. A listed feature selected on the command line is not an activation, so AsterForge's own tests can build with them and a test-only feature may enable another one (`aster_forge_db/database-container-tests` enables `aster_forge_db/test-support`; AsterForge's `aster_forge_auth/test-support` enables `aster_forge_db/test-support`). The search continues past it, so a shipping member or member feature that enables a listed feature still fails, including an unlisted feature of the listed crate itself: list it or move it out of the shipping build. The guard rejects a workspace on resolver 1 (a virtual workspace without `resolver`, or an edition before 2021), where dev-dependency features do reach normal builds and the graph would not show them, and a workspace without `Cargo.lock`; it never updates the lockfile.

The guard runs cargo, so the job needs a Rust toolchain on `PATH` (GitHub-hosted Ubuntu runners have one; a `rust-toolchain.toml` is honoured) and network access to download the crates Cargo needs to read their manifests. It fails when cargo is missing rather than skipping the check. The `check-test-only-features` mode runs the same check on a workspace outside the repository's configuration, such as a project generated from a template.

### Workspace lint floor

Each repository writes its own `[workspace.lints]` in the root `Cargo.toml`, and members inherit them with `[lints] workspace = true`. [`contracts/workspace-lints.json`](contracts/workspace-lints.json) is the organization floor: the minimum level of each lint, by tool, that a repository meets before it moves its pin to a release that raised the floor:

```json
"rust": { "unsafe_code": "deny", "unsafe_op_in_unsafe_fn": "deny", "missing_docs": "warn" },
"clippy": {
  "allow_attributes": "deny", "allow_attributes_without_reason": "deny",
  "cast_possible_truncation": "deny", "cast_sign_loss": "deny",
  "undocumented_unsafe_blocks": "deny", "multiple_unsafe_ops_per_block": "deny",
  "arithmetic_side_effects": "deny", "indexing_slicing": "deny", "string_slice": "deny",
  "let_underscore_must_use": "deny", "let_underscore_future": "deny", "unused_result_ok": "deny",
  "significant_drop_in_scrutinee": "deny", "dbg_macro": "deny", "wildcard_enum_match_arm": "deny"
}
```

Enable the check in `validate-repository`:

```json
"workspaceLintFloor": {}
```

`manifestPath` (default `Cargo.toml`) names another root manifest; unknown fields are rejected. A repository may be stricter (`forbid` instead of `deny`, extra lints, groups such as `pedantic = { level = "warn", priority = -1 }`, `rustdoc` lints) but never looser. Levels are ordered `allow < warn < deny < forbid`, and only the level is compared: priority orders a group against its members, and the floor lists no group. Validation fails, listing every lint, when a floor lint is missing from its `[workspace.lints.<tool>]` table or set below the floor, for example:

```text
Cargo.toml [workspace.lints] is below the AsterCommunity lint floor (...); a repository may be stricter than contracts/workspace-lints.json, never looser:
[workspace.lints.rust] unsafe_code is "warn"; raise it to "deny" or stricter
[workspace.lints.clippy] cast_sign_loss is missing; add cast_sign_loss = "deny" or stricter
```

Test code meets the floor too, since Cargo applies `[workspace.lints]` to every target. `allow-indexing-slicing-in-tests = true` in `clippy.toml` exempts `#[test]` functions and `#[cfg(test)]` modules from `indexing_slicing`; `arithmetic_side_effects` and `string_slice` have no such option, and helpers in an integration test (`tests/*.rs`, `tests/common/`) are not exempt either. Where test code needs them, put `#![expect(clippy::arithmetic_side_effects, reason = "...")]` (and the others) on that test module or integration test crate: an overflow or a bad index there panics, which fails the test, the outcome a test wants. Production code takes `checked_`, `saturating_` or `wrapping_` arithmetic chosen for each site, `get`, iterators or pattern matching for indexing, and `char_indices`, `split_at_checked` or `get` for string slices. The last six lints catch values dropped silently (`let_underscore_must_use`, `let_underscore_future`, `unused_result_ok`), a lock guard held across a `match` or `if let` body (`significant_drop_in_scrutinee`), a leftover `dbg!` (`dbg_macro`) and a wildcard arm that hides a variant added later (`wildcard_enum_match_arm`); test code exempts them the same way, by a file-level `#![expect(clippy::<lint>, reason = "...")]`.

There is no sync step: the lint tables stay hand-written, and only the floor is enforced. The manifest is parsed as TOML (see [Pinned code is executed code](docs/migration.md#pinned-code-is-executed-code)), so any spelling TOML allows is read the same way: `name = "level"` or `name = { level = "level", priority = N }` in the tool's table, `lints.rust.unsafe_code = …` in `[workspace]`, an inline tool table in `[workspace.lints]`, `unsafe_code.level = …` or a `[workspace.lints.rust.unsafe_code]` table. Only the level is read; Cargo validates `priority` and the other keys. A lint without a level, an unknown level and a manifest that is not valid TOML (a table or key defined twice included) fail validation instead of being read as missing. A group set to a lower level at a higher priority than a floor lint it contains (`pedantic = { level = "allow", priority = 1 }`) would still weaken that lint; the check does not resolve group membership, so review such entries.

### cargo-deny bans

[`contracts/cargo-deny-bans.json`](contracts/cargo-deny-bans.json) is the organization dependency-ban contract: crates a repository must refuse at the dependency level in its `deny.toml`, so reintroducing one fails `cargo deny check` instead of being a lint at call sites. Each ban names the crate and its `wrappers`, the crates that pull it in transitively regardless; the ban refuses a direct edge from the repository's own code while allowing that transitive one:

```json
{ "crate": "dotenvy", "wrappers": ["sea-orm-cli", "sea-orm-migration", "sqlx-macros-core", "sqlx-mysql", "sqlx-postgres"] }
```

`dotenvy` is banned because `.env` loading is not a supported configuration channel: configuration comes from `config.toml` and `ASTER__*` environment overrides, and a dotenv loader mutates the process environment outside the configuration system.

Enable the check in `validate-repository`:

```json
"cargoDenyBans": {}
```

`path` (default `deny.toml`) names another `deny.toml`; unknown fields are rejected. The check reads the `[bans]` table's `deny` list in every form cargo-deny accepts (`[[bans.deny]]` with `name` or `crate`, an inline table, or a bare string) and fails, naming the entry to add, when a contract crate is missing, its entry lacks one of the allowed wrappers, its wrappers include a crate the contract does not allow (an extra wrapper would let the repository's own crate depend on the banned crate directly), or the entry carries a `version` requirement (it would ban only matching versions, not the crate). Each matching entry is checked on its own, because cargo-deny applies every one of them and a bare string next to a complete entry still bans every edge. Extra bans the repository adds are left alone.

### codecov contract

[`contracts/codecov.yml`](contracts/codecov.yml) is the organization's Codecov configuration, carried by every repository that reports coverage as its root `codecov.yml` unchanged. A merge-blocking `codecov/patch` gate whose thresholds live only in Codecov's defaults is unauditable; the shared file states them in the repository: `coverage.status.patch.default.target: auto` and `coverage.status.project.default.target: auto` (the patch must not fall below the project's existing coverage), `codecov.require_ci_to_pass: true`, the `rust` and `frontend` flags with `carryforward: true` (a flag a path-filtered workflow does not upload keeps its previous coverage instead of dropping out), and an `ignore` list for generated code and fixtures (`**/*.generated.ts`, `**/generated/**`, `**/fixtures/**`). Codecov reads the YAML from the branch being tested, so a pull request's own copy is its gate; the contract check holds that copy to the shared file.

Enable the check in `validate-repository`:

```json
"codecovContract": {}
```

`path` (default `codecov.yml`) names the file within the locations Codecov reads a repository YAML from: `codecov.yml` or `.codecov.yml` in the repository root, `dev/` or `.github/`; any other path is rejected. Unknown fields are rejected. The check compares the file with the contract byte for byte and fails, naming the sync command, when it is missing or differs. Copy the contract into a repository with:

```bash
node scripts/codecov-contract.ts sync <repository> [codecov.yml path]
```

Change thresholds only in `contracts/codecov.yml` here, through a release; a repository that edits its copy fails `validate-repository` until it syncs again, and the `codecov.yml` review path (`contracts/review/coverage.md`) flags edits to one repository's copy. The file is validated against Codecov's public validator (`https://api.codecov.io/validate`) before a contract change.

### AI attribution gate

An opt-in pre-review that keeps AI attribution out of the repository's history. On every run it reads the pull request's commit list and flags `Co-Authored-By` trailers naming an AI tool (a shared word list, from Claude and Copilot to DeepSeek and Qwen; adding a tool is one edit in `src/ai-attribution.ts`), plus `Generated with`, `Assisted-By` and robot-emoji lines anywhere in a commit message. When at least one commit offends, it files one `CHANGES_REQUESTED` review that lists each offending commit with its attribution lines and quotes the repository's policy file verbatim. It never approves; a false positive costs a human dismissal, a missed trailer costs a policy violation in history.

The review is deterministic and idempotent per head: a second run over the same offending commits does nothing, changed commits refile it (dismissing the superseded one), and a clean or opted-out head dismisses the gate's earlier review. The gate recognizes its own reviews by their marker line plus a bot author (GitHub reserves the `[bot]` suffix for apps and actions, the trust boundary the incident records use; an installation token cannot read `GET /user`), and never dismisses a review that lacks either.

A repository opts in through its configuration and owns the policy text:

```json
"aiAttribution": {
  "policyPath": ".github/ai-policy.md",
  "optOutLabel": "Review: Ignore"
}
```

`policyPath` is the repository-relative file quoted in the review (`validate-repository` requires it to be a tracked file; see [`examples/ai-policy.md`](examples/ai-policy.md) for a starting point). `optOutLabel` names an existing label that opts a pull request out; adding it dismisses the gate's review.

Wire the mode into a `pull_request_target` workflow so commits stay data and the checkout stays on the trusted default branch:

```yaml
jobs:
  ai-attribution:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: AsterCommunity/aster-automation@vX.Y
        with:
          mode: ai-attribution
          token: ${{ steps.app-token.outputs.token }}
          config-path: .github/aster-automation.json
```

### Contributor notice

An opt-in comment that tells a contributor what the project expects and where it stands. On a pull request, `contributor-notice` reads the repository-owned notice file from the checked-out trusted default branch and posts it verbatim as one comment beginning with the marker `<!-- aster-automation: contributor-notice -->`. The repository owns the text: contribution requirements, project status, maintenance state, review availability, anything a new pull request author should know.

The comment is deterministic and idempotent per pull request. A rerun over an unchanged notice does nothing, changed notice text updates the automation's own comment in place instead of posting another, and only a bot-authored comment that starts with the marker counts as the automation's own — a marker copied into another comment is ignored and no person's comment is ever edited.

A repository opts in through its configuration and owns the notice text:

```json
"contributorNotice": {
  "noticePath": ".github/contributor-notice.md"
}
```

`noticePath` is the repository-relative markdown file posted verbatim (`validate-repository` requires it to be a tracked file; see [`examples/contributor-notice.md`](examples/contributor-notice.md) for a starting point). The file must be non-empty and fit in a pull request comment (50,000 characters).

Wire the mode into a `pull_request_target` workflow on `opened` so commits stay data and the checkout stays on the trusted default branch. Add `reopened` if a reopened pull request should pick up a notice published since it was opened; rerunning on other events is harmless because the comment updates in place. The token needs `pull-requests: write`:

```yaml
name: Contributor Notice

on:
  pull_request_target:
    types: [opened, reopened]

concurrency:
  group: contributor-notice-${{ github.event.pull_request.number }}
  cancel-in-progress: true

permissions:
  contents: read
  pull-requests: write

jobs:
  notice:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - uses: AsterCommunity/aster-automation@vX.Y
        with:
          mode: contributor-notice
          token: ${{ steps.app-token.outputs.token }}
          config-path: .github/aster-automation.json
```

### Forge adoption issues

AsterForge lists its opt-in downstream repositories in `forgeAdoption`:

```json
"forgeAdoption": {
  "releasePlan": "release-plan.json",
  "changelog": "CHANGELOG.md",
  "label": "Dependencies",
  "subscribers": ["AsterCommunity/AsterDrive", "AsterCommunity/AsterYggdrasil", "AsterCommunity/AsterACME"]
}
```

- The batch is the release plan's `publish_order` at the checked-out commit, which must be the commit that last changed the plan. Its full SHA identifies the batch.
- The batch's changelog entries are the top-level bullets in `[Unreleased]` (or in a section the previous release did not have) that the changelog at the previous release commit (the one before it that changed the plan) does not contain. AsterForge keeps one workspace changelog and cuts `[Unreleased]` some time after a release, so this is what tells two published batches apart. Entries whose bold title (or `###` heading) says `breaking` or `behavior` are called out first; bare `#123` references are qualified with the AsterForge repository.
- A subscriber is skipped when its default branch has no root `Cargo.lock`, locks none of the batch's crates from a registry, or already locks the published versions; git and path copies do not count. Only the outdated crates are listed and updated, and the lockfile is read with the raw media type, so it is not limited to 1 MB. When a crate name has several copies in `Cargo.lock` (registry, git or path), each outdated copy is passed as `name@version`, or as `<source>#name@version` when another copy has the same version, so Cargo can tell them apart.
- The clippy delta lists, per gate crate of the bundled contract, the entries gated on it whose `since` the published version reaches and the oldest locked one does not.
- Each issue starts with `<!-- forge-adoption: <owner/repo> <release SHA> -->`. Issues are found by listing the configured label (open and closed) and reading that marker on bot-authored issues, so the label must already exist in every subscriber and stay on the issue. A rerun rewrites only the title and body of an open issue and leaves a closed one alone; a release comments `<!-- forge-adoption-superseded-by: <owner/repo> <release SHA> -->` once on every open adoption issue of a release commit that precedes it in history (not by issue number, so a late rerun of an older release never points a newer issue back at it) and never closes it.
- Subscribers are processed independently. If any fails, the run fails after the others are done and names each failure; every write is idempotent, so rerunning the job completes the rest.
- The token needs `issues: write` and `contents: read` on every subscriber, and nothing on AsterForge itself: the release is read from the checkout.

Locally, a dry run against a release commit (with any token that can read the subscribers):

```bash
echo '{}' > /tmp/event.json
env INPUT_MODE=forge-adoption-issues INPUT_DRY-RUN=true INPUT_TOKEN="$(gh auth token)" \
  GITHUB_WORKSPACE="$PWD" GITHUB_REPOSITORY=AsterCommunity/AsterForge GITHUB_EVENT_PATH=/tmp/event.json \
  node /path/to/aster-automation/src/action.ts
```

See [migration](docs/migration.md) and [GitHub App identity](docs/github-app.md) for the complete workflow shape.

## Review guidelines

`contracts/review/` holds the review rules shared by every AsterCommunity repository, one file per kind of file:

| File | Scope (`applyTo`) |
|---|---|
| `contracts/review/rust.md` | `**/*.rs` |
| `contracts/review/tests.md` | `**/tests/**`, `**/tests.rs` |
| `contracts/review/cargo.md` | `**/Cargo.toml` |
| `contracts/review/workflows.md` | `.github/workflows/**` |
| `contracts/review/coverage.md` | `codecov.yml` |

CodeRabbit reads them at review time from this repository's default branch through the organization-level code-guideline setting (`aster-automation:contracts/review/<file>`, one entry per file with the `applyTo` above). These entries extend CodeRabbit's default guideline patterns, so each repository's own `AGENTS.md` still applies and holds its repository-specific rules. Don't add a central `coderabbit` repository: repositories that use it stop reading their own guideline files.

## Development

The action is written in TypeScript and has no build step: the runner's `node24` executes `src/action.ts` directly by stripping types, so the commit a repository's pin resolves to is exactly the code that runs. Nothing generated is committed, there is no bundle or `dist/`, and `package.json` has no runtime `dependencies`.

- `src/` holds the action, `scripts/` the maintainer CLI and `test/` the `node --test` suite, all as `.ts`.
- Only erasable TypeScript is allowed (no `enum`, `namespace`, parameter properties or decorators), and relative imports use the `.ts` extension. `tsconfig.json` enforces both with `erasableSyntaxOnly` and `allowImportingTsExtensions`.
- Untrusted JSON (configuration, event payloads, GitHub API responses, the clippy, test-only feature and workspace lint contracts, `cargo metadata` output) enters as `unknown` and is narrowed by the decoders in `src/decode.ts`, `src/config.ts` and `src/github-types.ts`; the types are derived from those checks.
- `typescript` and `@types/node` are development dependencies used only for type checking.

Requires Node.js 24 or newer.

```bash
npm ci
npm run validate   # tsc --noEmit, then node --test test/*.test.ts
```

The test-only feature tests run cargo (offline) on generated workspaces whose crates.io dependencies come from a vendored directory source, so they need a Rust toolchain.

The `Self-test` workflow runs the action from the checkout (`uses: ./`) on a GitHub-hosted runner in `validate-config` mode, and in `validate-repository` mode against the fixture repository in `test/fixtures/repository` (including the test-only feature guard with the runner's cargo), requires `check-test-only-features` to reject `test/fixtures/test-only-features-violation`, then runs the same validation.

## Versioning

Every caller of the action in a repository uses the same pin, in one of three forms:

| Pin | Runs | Use |
|---|---|---|
| `vX.Y`, such as `v0.1` | the latest `vX.Y.Z` release | the default: a repository picks up patch releases without editing its workflows |
| `vX.Y.Z`, such as `v0.1.0` | exactly that release | a repository that reviews every release before it runs |
| a full 40-character commit SHA | exactly that commit | an unreleased fix, or a repository that wants no tag in its trust boundary |

`validate-repository` rejects branches (`@main`), short SHAs, other tag shapes (`v0`, `v0.1-rc`) and callers with different pins. It checks the pin's shape offline, not that the tag or commit exists: a pin to a release that was never cut passes the check and fails when GitHub resolves the action.

Release tags are part of the trust boundary: a tag ruleset restricts creating, updating and deleting `v*` tags to repository admins, `vX.Y.Z` never moves, and `vX.Y` only moves forward to the latest patch release of its minor line. A patch release keeps every mode, input and configuration field; a change callers must act on gets a new minor version, which each repository adopts by changing its pin. Releases are cut as described in [`docs/releasing.md`](docs/releasing.md).

## License

MIT
