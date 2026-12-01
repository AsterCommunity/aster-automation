# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Migrated the action, scripts and tests from JavaScript to TypeScript without a build step. The runner's `node24` executes `src/action.ts` directly, nothing generated is committed and there are still no runtime dependencies, so a pinned commit remains exactly the code that runs. `npm run validate` now runs `tsc --noEmit` under a strict configuration and the `node --test` suite; `typescript` and `@types/node` are development dependencies.
- Configuration, event payloads, GitHub API responses and the clippy contract are decoded from `unknown` at the boundary. Fields the REST contract marks nullable or optional are accepted (a job's `html_url`, a run's `name` and `status`, a dispatch event's `inputs`, an issue label's `name`); a response missing a field the action relies on fails with an error naming the field instead of failing later or writing `undefined`. A run without a workflow name never matches a configured workflow or an incident, and a label object without a name is ignored.
- A label `color` must be a six-digit hex string; values that only stringify to one, such as the number `123456`, are rejected because GitHub requires a string.
- The clippy CLI is now `node scripts/clippy-contract.ts`; the managed `clippy.toml` marker text is unchanged, so synchronized repositories stay in sync.
- The `CI` workflow is replaced by `Self-test`, which runs the action from the checkout on a GitHub-hosted runner in `validate-config` mode and, against the committed fixture repository in `test/fixtures/repository`, in `validate-repository` mode, then type-checks and tests on Node.js 24.

### Fixed

- Write labels incrementally. PR automation, CI diagnostics and reconciliation add or remove only the labels that differ from their own snapshot instead of replacing the whole list, so a label another entry point added concurrently (for example `Risk: High`, which gates approval) is never dropped.
- Recover default-branch CI incidents whose diagnostics event was displaced. Callers serialize diagnostics per head SHA and GitHub keeps one pending run per group, so every default-branch event now sweeps all completed runs of the configured workflows for its commit. Runs are processed per attempt and ordered by completion time. Each incident keeps a bounded ledger of counted runs (run id, attempt, completion time) with a floor for evicted entries: a failure counts once regardless of sweep order (an older run that completes late is still new), and a success counts once and only when it completed after the newest counted failure, so a successful rerun of the failing run recovers it. Incidents created before the ledger keep their latest failure counted, resolved to its real completion time (or ordered by run id when the run is gone). Failed jobs are read from the processed attempt, so an earlier attempt keeps its fingerprint. A failure that completed before already counted runs adds an occurrence without resetting recovery, reopening the incident or replacing its latest run. A legacy failure stands for any attempt of its run and takes the completion time of its newest failed attempt; only a missing run leaves that time unknown, and other API errors are retried. A late failure with another fingerprint does not reset the recovery of related incidents. Lifecycle cleanup removes the wait label last so a partial failure stays discoverable.
- Keep CI incident state in append-only state record comments instead of the issue body. Diagnostics for different commits run concurrently and GitHub issues have no compare-and-swap, so two events that each rewrote the whole body could drop each other's counted runs and recovery steps. Each counted failure, success and related-failure reset is now one bot comment with a hidden JSON record; occurrences, the recovery streak, the latest failure and the open state are derived by replaying the records in comment order with the existing counting rules, and a duplicate record is a no-op. The body is a summary that every writer re-renders until no new record appeared after its write, and only the writer of the record that decided the open state sets it, so a manual close stands until a new failure. The flaky and infrastructure labels follow the replayed state, and a redelivery completes a close whose write failed (a summary that is still current means that write landed, so a later manual change stands). Incidents written by earlier releases, with or without the run ledger, are migrated by a one-time `baseline` record copied from their body. Records are trusted only from bot authors. Incident label updates are incremental instead of replacing the list when an incident reopens.

### Added

- Message-classification guard (#10). `validate-repository` with the new optional `messageClassificationGuard.paths` rejects non-test Rust code that decides what an error means from its rendered text: `.to_string()` of an error, `.message()`, `format!` of an error, message-named variables, error-rendering helpers and locals bound to any of them, tested with `.contains` / `.starts_with` / `.ends_with` / `.find` (and `rfind`, `strip_prefix`, `strip_suffix`), compared with a string literal through `==`, `!=`, `matches!` or `match` (with `==` / `!=`, an error's own text against any value), or passed to an `infer*` / `classify*` function. A dependency-free lexer ignores comments and literal contents and matches across lines. Test files, items whose `cfg` requires `test` or that carry a test attribute, and modules only test code declares (read from every tracked Rust file) are skipped. Exceptions need a `// aster-allow(message-classification): <reason>` marker on the expression, directly above it or its statement, or above the enclosing `fn`; a marker without a reason or one that exempts nothing fails. Each failure names `file:line`, the matched form and a link to the rule.
- `validate-repository` rejects `workflows` rules that disagree with their workflow's pull-request trigger. A rule whose workflow has neither `pull_request` nor `pull_request_target` left `PR Gate` waiting forever, a path only the workflow had let the gate pass before that run finished, and a path only the rule had made it wait for a run that never starts. Each rule's `paths` must now equal the union of its workflow's pull-request `paths` as a set, or be exactly `["**"]` when a pull-request event has no `paths` filter; workflows that never run for pull requests must not have a rule. Every mismatch of every rule is listed. The trigger is read by a dependency-free reader for the YAML subset workflow triggers use (block and flow sequences, quoted scalars, comments, anchors and aliases inside `on:`); `paths-ignore` and syntax it cannot interpret are rejected instead of guessed. Workflow names are now unquoted, so `name: "Rust CI"` matches a rule named `Rust CI`.
- `forge-adoption-issues` mode for AsterForge (AsterCommunity/AsterForge#122). After a release batch is published it reads the release plan and the changelog entries added since the previous release from the checkout, reads each subscriber's default-branch `Cargo.lock` through the API, and opens one adoption issue per affected subscriber with the outdated crates, the publish-age-override `cargo update` command, the breaking and behavior changes, and the clippy contract entries the new `aster_forge_db` version starts to require. A hidden per-repository, per-release marker makes reruns update the issue, a newer release links from older open adoption issues without closing them, and `dry-run: true` prints the issues without writing. Subscribers are configured in the new optional `forgeAdoption` section.
- Shared clippy `disallowed-methods` contract for raw SeaORM transaction, locking and error-inspection entry points. Entries are gated by the AsterForge release that ships their replacement; `validate-repository` checks the managed `clippy.toml` block when `clippyContract` is configured, and `scripts/clippy-contract.ts sync` updates it.
- `sync-clippy-contract` mode opens or refreshes a synchronization pull request for an out-of-date managed block, never resets a branch with an open pull request, and closes the pull request once the default branch is in sync.

### Fixed

- Paginate all review threads before publishing readiness. Missing pages, failed requests and non-advancing cursors withhold success; each page is counted and discarded.

- Reuse and reopen closed CI incident issues when the same failure fingerprint recurs instead of creating duplicate issues, while ignoring duplicate workflow-run deliveries.
- Recover missed fork pull-request workflow events through scheduled reconciliation and publish explicit routing outcomes.
- Recover fork pull requests by workflow head owner and branch when GitHub omits both workflow and commit PR associations.
- Cancel pending gates on superseded PR heads and reconcile every historical head when a pull request closes or is manually recovered.
- Publish the stable per-HEAD diagnostics comment for successful CI, including PRs that never had an earlier failure comment.
- Create a new authoritative gate when an identity cutover leaves an in-progress gate owned by a different GitHub App.

## [0.1.0] - 2026-08-15

### Added

- Separate PR readiness checks, strict tracking-issue links, incident verification/flaky state, milestone dashboards, and repository workflow contract validation.
- Configuration-driven PR metadata, aggregate CI gates, update-in-place diagnostics, fingerprinted CI incidents, and closed-PR gate recovery.
- Dependency-free Node.js 24 action with bounded repository-local JSON configuration.
- GitHub App permission and migration contracts for organization-owned bot identity.

[Unreleased]: https://github.com/AsterCommunity/aster-automation/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/AsterCommunity/aster-automation/releases/tag/v0.1.0
