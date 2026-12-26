# AsterCommunity review guidelines: Codecov configuration

Applies to `codecov.yml` in every AsterCommunity repository.

- The file is the organization's shared contract (`contracts/codecov.yml` in aster-automation), carried byte for byte: do not edit thresholds or flags in a single repository. Change the contract in aster-automation and sync it (`scripts/codecov-contract.ts sync <repository>`).
- The patch status is the merge-blocking gate (`readiness.requiredChecks` `codecov/patch`); `coverage.status.patch.default.target` stays `auto` and the project status stays `auto` so the thresholds are auditable here instead of living only in Codecov's defaults. Codecov reads the YAML from the branch being tested, so a pull request that edits its own copy changes that pull request's gate: flag an edit to the copy in a pull request unless the shared contract changes with it.
- Per-flag policy (`rust` / `frontend`, `carryforward: true`) keeps every flag's coverage stable when a path-filtered workflow does not upload it for a commit.
- `ignore` lists generated code and test fixtures only (`**/*.generated.ts`, `**/generated/**`, `**/fixtures/**`); ignore paths shrink the patch denominator, so flag any change that would hide production code.
- Flag any repository that uploads coverage (`codecov/codecov-action`) without carrying this file, or whose `validate-repository` does not enable `codecovContract`.
