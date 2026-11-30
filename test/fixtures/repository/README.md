# Repository contract fixture

A minimal repository that satisfies the `validate-repository` contract: one configured workflow (`Build`), a `CI Diagnostics` workflow subscribed to it with a full-SHA automation pin, and tracked files for every configured path. The `Self-test` workflow and `test/repository-contract.test.ts` copy it into a fresh git repository and validate it there, so `git ls-files` sees only these files. Its workflows never run from this location.
