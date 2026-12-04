# Releasing

Callers pin this action to a release tag (see [Versioning](../README.md#versioning)), so a tag is part of every caller's trust boundary. This document is the only way tags are created or moved.

## Tags

| Tag | Example | Points to | Moves |
|---|---|---|---|
| `vX.Y.Z` | `v0.1.0` | the commit of one release | never |
| `vX.Y` | `v0.1` | the newest `vX.Y.Z` release | forward only, within its minor line |

- Both are annotated tags. `vX.Y` always points to a commit that also has a `vX.Y.Z` tag of the same minor line.
- `vX.Y` only ever moves forward: its new commit is a descendant of its current one. A bad release is fixed by a new patch release that reverts it, never by moving `vX.Y` back.
- A new minor line gets a new `vX.Y` tag; the previous minor tag stays at its last patch release.
- A tag ruleset restricts creating, updating and deleting `v*` tags to repository admins. Don't create branches named like a tag: `uses:` would no longer resolve `@v0.1` unambiguously.

## Patch or minor

Versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html); before 1.0 the minor version marks a change callers must act on.

- **Patch** (`vX.Y.Z+1`, moves `vX.Y`): fixes, opt-in features and contract data for new upstream versions. Every repository on `vX.Y` runs it without a review, so it keeps every mode, input, output and configuration field, and a repository that passes `validate-repository` keeps passing, unless the release notes name the contract entry that now applies to it.
- **Minor** (`vX.Y+1.0`, new `vX.Y+1`): removed or renamed modes, inputs or configuration fields, stricter checks that existing repositories may fail, and state format changes every caller must adopt together. Each repository adopts it by changing its pin.

## Cut `vX.Y.Z`

1. Open a pull request `chore(release): vX.Y.Z` on `main`:
   - Rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD` and add an empty `## [Unreleased]` above it.
   - Update the links at the end of `CHANGELOG.md`:

     ```markdown
     [Unreleased]: https://github.com/AsterCommunity/aster-automation/compare/vX.Y.Z...HEAD
     [X.Y.Z]: https://github.com/AsterCommunity/aster-automation/compare/vPREVIOUS...vX.Y.Z
     ```

   - Set the version in `package.json` and `package-lock.json`: `npm version X.Y.Z --no-git-tag-version`.
2. After it merges, tag the merge commit and push the tag:

   ```bash
   git fetch origin
   sha=$(git rev-parse origin/main)
   git show --stat "$sha"   # must be the release commit
   git tag -a vX.Y.Z -m "vX.Y.Z" "$sha"
   git push origin refs/tags/vX.Y.Z
   ```

3. Create or move `vX.Y` (next section).
4. Publish the GitHub release with the changelog section as notes. The chain stops before `gh release create` when the release commit has no section for X.Y.Z or the section is empty:

   ```bash
   sha=$(git rev-parse 'vX.Y.Z^{commit}') &&
   git show "$sha:CHANGELOG.md" | awk '/^## \[X\.Y\.Z\]/ { found = 1; next } found && /^## \[/ { exit } found' > /tmp/notes.md &&
   grep -q '[^[:space:]]' /tmp/notes.md &&
   gh release create vX.Y.Z --repo AsterCommunity/aster-automation --verify-tag --title vX.Y.Z --notes-file /tmp/notes.md
   ```

Every step after 2 reads the release commit from the `vX.Y.Z` tag, so the steps do not depend on one shell session.

## Create or move `vX.Y`

For the first release of a minor line, create the tag like any other:

```bash
sha=$(git rev-parse 'vX.Y.Z^{commit}')
git tag -a vX.Y -m "vX.Y -> vX.Y.Z" "$sha"
git push origin refs/tags/vX.Y
```

For a patch release, move it only if the move is forward, and only if nobody moved it since you fetched it:

```bash
git fetch origin --tags --force
sha=$(git rev-parse 'vX.Y.Z^{commit}')
old=$(git rev-parse refs/tags/vX.Y)
if git merge-base --is-ancestor "$(git rev-parse 'vX.Y^{commit}')" "$sha"; then
  git tag -f -a vX.Y -m "vX.Y -> vX.Y.Z" "$sha"
  git push --force-with-lease=refs/tags/vX.Y:"$old" origin refs/tags/vX.Y
else
  echo "vX.Y would not move forward; stop" >&2
  false
fi
```

The block fails when `vX.Y` would not move forward; stop the release there, before step 4.

A rejected push (`stale info`) means the tag moved after the fetch: start this section again. This is the only sanctioned force push in this repository: it rewrites nothing but the `vX.Y` tag. Never force-push a branch or a `vX.Y.Z` tag. Confirm the result with `git ls-remote --tags origin 'vX.Y*'`: `vX.Y^{}` and `vX.Y.Z^{}` must name the same commit.

Repositories pinned to `vX.Y` run the new release from their next workflow run. Repositories pinned to `vX.Y.Z` or a SHA, or moving to a new minor line, update their pin in a pull request; every caller in a repository changes in the same pull request, because `validate-repository` requires one shared pin.
