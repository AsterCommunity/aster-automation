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
- Superseded-head cleanup and closed pull request recovery that terminate abandoned pending gates across the full PR history.
- Configuration validation without runtime dependencies or generated bundles.
- A shared clippy `disallowed-methods` contract that keeps raw SeaORM transaction, locking and error-inspection entry points behind their AsterForge replacements, gated by the locked `aster_forge_db` version.

## Trust boundary

- `pull_request_target` and `workflow_run` callers execute a commit-pinned copy of this action and checkout only the target repository's trusted default branch.
- Pull request titles, bodies, paths, job names, logs, and links are data, never shell source.
- The repository configuration is JSON, bounded to 256 KiB, validated before API writes, and constrained to `GITHUB_WORKSPACE`.
- A GitHub App installation token is the intended production identity. A workflow `GITHUB_TOKEN` remains suitable during migration.
- Models do not control merge, release, priority, security, or incident closure decisions.
- Incident state records are trusted only from bot authors (GitHub Apps and `github-actions`); a record comment posted by a person is ignored, so anyone able to comment cannot change an incident's counts.

## Usage

Copy and adapt [`examples/asterdrive.json`](examples/asterdrive.json) to `.github/aster-automation.json`, then pin the action to an immutable commit:

```yaml
- uses: AsterCommunity/aster-automation@FULL_COMMIT_SHA
  with:
    mode: pr-automation
    token: ${{ steps.app-token.outputs.token }}
    config-path: .github/aster-automation.json
```

Supported modes:

- `pr-automation`
- `ci-diagnostics`
- `pr-readiness`
- `reconcile-repository`
- `milestone-dashboard`
- `sync-clippy-contract` — from a scheduled default-branch run, opens or refreshes the `aster-automation/clippy-contract` pull request when the managed `clippy.toml` block is out of date, and closes it once the default branch is in sync
- `validate-config`
- `validate-repository` — additionally rejects path patterns in `labels.rules` and `workflows` that match no tracked file, so renamed or deleted directories cannot silently disable labels and CI triggers

- `validate-repository` with `clippyContract` — additionally requires the managed block in the repository's `clippy.toml` to match [`contracts/clippy-disallowed-methods.json`](contracts/clippy-disallowed-methods.json) for the `aster_forge_db` version in `Cargo.lock`; run `node scripts/clippy-contract.ts sync <repository>` from the pinned revision to update it

See [migration](docs/migration.md) and [GitHub App identity](docs/github-app.md) for the complete workflow shape.

## Development

The action is written in TypeScript and has no build step: the runner's `node24` executes `src/action.ts` directly by stripping types, so the commit a repository pins is exactly the code that runs. Nothing generated is committed, there is no bundle or `dist/`, and `package.json` has no runtime `dependencies`.

- `src/` holds the action, `scripts/` the maintainer CLI and `test/` the `node --test` suite, all as `.ts`.
- Only erasable TypeScript is allowed (no `enum`, `namespace`, parameter properties or decorators), and relative imports use the `.ts` extension. `tsconfig.json` enforces both with `erasableSyntaxOnly` and `allowImportingTsExtensions`.
- Untrusted JSON (configuration, event payloads, GitHub API responses, the clippy contract) enters as `unknown` and is narrowed by the decoders in `src/decode.ts`, `src/config.ts` and `src/github-types.ts`; the types are derived from those checks.
- `typescript` and `@types/node` are development dependencies used only for type checking.

Requires Node.js 24 or newer.

```bash
npm ci
npm run validate   # tsc --noEmit, then node --test test/*.test.ts
```

The `Self-test` workflow runs the action from the checkout (`uses: ./`) on a GitHub-hosted runner in `validate-config` mode, and in `validate-repository` mode against the fixture repository in `test/fixtures/repository`, then runs the same validation.

## Versioning

Workflow callers must pin a full commit SHA. Release tags provide discovery and changelog identity, not a mutable execution trust boundary.

## License

MIT
