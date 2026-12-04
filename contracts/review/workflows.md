# AsterCommunity review guidelines: GitHub workflows

Applies to `.github/workflows/**` in every AsterCommunity repository.

- Every `uses: AsterCommunity/aster-automation@<pin>` in a repository has the same pin: a release tag `vX.Y` (such as `v0.1`) or `vX.Y.Z` (such as `v0.1.0`) that exists in aster-automation, or a full 40-character commit SHA on its `main` branch. Flag branches, short SHAs, other tag shapes (`v0`, `v0.1-rc`) and callers with different pins.
- Workflows, path filters and the Gate are reconciled with `.github/aster-automation.json`. Flag a workflow trigger that drifts from its configured pull-request rules.
- Untrusted pull-request data (titles, bodies, paths, branch names) is passed as data, never interpolated into shell source.
- In AsterForge, per-crate test matrices come from the `[[package.metadata.aster-forge.test]]` plans (RFC 0002). Flag a hand-written per-crate workflow or script that duplicates them.
