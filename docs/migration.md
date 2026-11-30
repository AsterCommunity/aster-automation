# Repository migration

## Target repository ownership

The target repository retains:

- `.github/aster-automation.json`
- event triggers and explicit workflow permissions
- product labels, path rules, expected workflow names, and diagnostic hints
- branch rules that require the configured aggregate gate

This repository owns the GitHub API client, state machines, rendering, validation, and recovery semantics.

## Pinned code is executed code

The action is TypeScript run without a build step. `action.yml` declares `runs.using: node24` with `main: src/action.ts`, and the runner executes the source directly by stripping types. There is no bundle, no `dist/` and no runtime dependency, so the full commit SHA a workflow pins is exactly the code that runs. Review a pin update by reading the source diff; there is no generated artifact to compare.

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
      - uses: AsterCommunity/aster-automation@PINNED_AUTOMATION_SHA
        with:
          mode: pr-automation
          token: ${{ steps.app-token.outputs.token }}
```

## CI diagnostics workflow

Use the same trusted checkout and App-token steps, then invoke mode `ci-diagnostics`. The caller retains its complete `workflow_run.workflows` list because GitHub event subscriptions are workflow-file metadata, not action configuration.

`PR Gate` is intentionally limited to configured path-filtered CI. Add a separate scheduled trusted workflow invoking `reconcile-repository` and `milestone-dashboard`; this is the eventual-consistency repair path for missed workflow, fork-PR association, and App-identity events.

The `PR Readiness` check reports configured external checks, mergeability, draft state, current-head human review, and unresolved current review threads. It publishes facts and never dismisses reviews, resolves threads, or merges a pull request.

Use the strict body field `Tracking-Issue: #123` for a non-closing acceptance relationship. Native closing issue references remain the only relationship that can drive automatic issue closure.

## Validation workflow

Call modes `validate-config` and `validate-repository` after checkout. Both modes perform no GitHub writes; `validate-repository` cross-checks workflow names, diagnostics subscriptions, and the shared immutable automation pin.

## Acceptance

- The target repository configuration validates.
- Type checking, unit tests and the `Self-test` workflow pass in the shared repository.
- A target pull request receives labels and one aggregate gate from the pinned action commit.
- A source workflow completion updates the same gate and diagnostic comment.
- A readiness check explains external-check, review, draft, conflict, and thread blockers for the current head.
- A scheduled sweep repairs a missed event without requiring a new pull request push.
- Closing a pending pull request completes its gate as cancelled.
- A default-branch failure creates or updates one fingerprinted incident, reopens that same issue when the failure recurs after recovery, and closes only after the configured success streak.
- API write actors are the organization App bot after identity cutover.

## Shared clippy contract

`contracts/clippy-disallowed-methods.json` is the single source for SeaORM entry points that must go through AsterForge primitives (raw `begin`/`commit`, `lock_exclusive`, `DbErr::sql_err`). Each entry records the `aster_forge_db` release that ships its replacement in `since`; a repository is required to carry exactly the entries released at or before the oldest `aster_forge_db` version in its `Cargo.lock`, so a lint never points at a primitive the repository cannot call yet. A `Cargo.lock` package without `source` is the crate's own workspace (AsterForge itself): it carries every entry, because its replacements are in the tree while its locked version may lag until the release sync.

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
      - uses: AsterCommunity/aster-automation@PINNED_AUTOMATION_SHA
        with:
          mode: sync-clippy-contract
          token: ${{ steps.clippy-token.outputs.token }}
```

The mode only runs on the default branch. With no open pull request it resets `aster-automation/clippy-contract` to the checked-out commit, writes the synchronized file, and opens a pull request; pull requests opened by the App run the repository's CI, so new clippy violations show up there. While the pull request is open, maintainers may push violation fixes to its branch: later contract changes are added as new commits computed from the branch's own `clippy.toml` and the branch is never reset. Once the default branch carries the current block (merged, or synchronized by hand) the stale pull request is closed.

A new AsterForge primitive adds its entries here (with `since` set to its first release) in the same change set that syncs AsterForge's own `clippy.toml`.
