# AsterCommunity review guidelines: GitHub workflows

Applies to `.github/workflows/**` in every AsterCommunity repository.

- `uses: AsterCommunity/aster-automation@<sha>` pins are full 40-character commit SHAs that exist on aster-automation's `main` branch. Flag tags, branches and short SHAs.
- Workflows, path filters and the Gate are reconciled with `.github/aster-automation.json`. Flag a workflow trigger that drifts from its configured pull-request rules.
- Untrusted pull-request data (titles, bodies, paths, branch names) is passed as data, never interpolated into shell source.
- In AsterForge, per-crate test matrices come from the `[[package.metadata.aster-forge.test]]` plans (RFC 0002). Flag a hand-written per-crate workflow or script that duplicates them.
