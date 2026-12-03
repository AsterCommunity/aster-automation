# AsterCommunity review guidelines: tests

Applies to Rust test code in every AsterCommunity repository: `tests/` directories, `tests.rs` and `tests/` modules, and `#[cfg(test)]` modules.

New or changed mechanisms ship with complete tests and boundary tests in the first version of the pull request, not after review asks for them. Small pull requests don't get smaller test suites.

- **Boundaries on both sides of every threshold:** exactly at a deadline, TTL or cap; one step before and one step after; zero, maximum and overflow values.
- **Every backend** the code supports runs the same scenarios: memory and Redis; SQLite and PostgreSQL locally, MySQL in CI.
- **Concurrency is asserted exactly:** N concurrent operations produce exactly the expected result, with no lost updates and no duplicates.
- **Deterministic time and ordering:** injected clocks, plus fail-commit and pause-point interleavings. Flag `sleep` used to provoke or wait out a race.
- **Isolation and cleanup:** keys and tenants don't leak into each other, and state is removed when expected and stays bounded.
- **Regression tests:** each fix of a review finding comes with a test that fails without the fix.

Flag tests that only assert `is_ok()` or `is_err()` where the value or the error kind matters, and tests that hide a real boundary problem behind test-only shortcuts.
