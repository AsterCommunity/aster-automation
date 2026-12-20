# AsterCommunity review guidelines: Rust source

Applies to `**/*.rs` in every AsterCommunity repository. A repository's own `AGENTS.md` adds repository-specific rules and wins where the two differ.

## Startup and runtime failures

- **Fail fast at startup.** Invalid configuration, weak or malformed keys, and schema gaps must refuse to start, with an error that names the rule that failed. Flag warn-and-continue, silent fallbacks, and "legacy leniency" on startup paths.
- **Degrade explicitly at runtime.** When an external dependency such as Redis, the database or mail fails while the process is already running, degrade rather than hard-refuse. The caller chooses the fallback (no hidden default), the degradation is logged at `warn` and counted in a metric, and the cost is documented. Flag a runtime path that silently swallows the failure.
- **Recover at runtime; never "until restart".** A failure while the process runs either heals by itself (retry with capped backoff, reconnect, a periodic reconcile against the source of truth) or is refused at startup. Flag a state that only a restart or a manual call clears: a writer or worker that stays blocked after one failure, a cache or subscription that stays stale after one lost message, a setting read once at startup although it can change at runtime, a partial reload that is published as complete. One bad input must not stop the processing of the others: it is set aside where an operator can find it. The exception is a batch write whose storage reports no per-record error: guessing which record is bad sets good ones aside during an outage. There, inputs are validated before they are accepted, and a refused batch is held and retried, with alerts that escalate. A component that must stop instead (strict ordering, a write that is unsafe to repeat) is chosen explicitly by the product, and the stop is visible in a snapshot or health check.

## Boundaries

- **Facades only for Forge-owned state.** Entities, row structs and table names of AsterForge-owned tables stay crate-private. Flag public APIs that expose SeaORM entities or `ActiveModel`s, and product code that builds rows, queries Forge entities or runs SQL against Forge-owned tables. A missing capability belongs in the Forge facade.
- **Public APIs have explicit boundaries.** Flag a `bool` in a public signature that selects a mode, audience or state; it should be an enum.
- **Identifiers are reverse DNS.** Namespaces, domains, plugin ids and connector ids use `com.astercosm.<product>.<name>`, validated through `aster_forge_utils::reverse_dns::ReverseDns`.

## Errors

- Errors that callers or retry logic must distinguish get structured variants or kinds. Flag any classification by message text.
- Flag `#[error(transparent)]` on a public error that wraps a driver or library error: the driver's text leaks through `Display`.
- Don't hard-code product-facing text in shared crates.

## Lints and panics

- No `unwrap`, `expect`, `panic!`, `todo!` or `unimplemented!` outside tests.
- A lint exception uses `#[expect(lint, reason = "...")]`, never `#[allow]`.
- Flag a `Box`, clone or other allocation added only to silence a Clippy lint. Raise thresholds in `clippy.toml` or change the design instead.
- Raw SeaORM entry points listed in the shared `disallowed-methods` contract go through their Forge replacements.

## API shape

- **A page's `total` and its items share one predicate.** In cursor and offset pagination (`aster_forge_api::CursorPage`, `OffsetPage`), the count behind `total` and the returned items must come from the same SQL filter. Filtering a fetched page's items in memory — by registry membership, feature flags, visibility or anything else that changes the set — hides rows the count still reports and breaks the client's paging; move the predicate into the query instead. Display-only transforms (renaming, ordering, redaction) stay exempt. This rule is review-only: no tool can tie a count's predicate to an in-memory filter's. (2026-12-20, AsterYggdrasil#237.)
- Prefer builders with chained calls. Flag macros that generate impls per tuple arity (`(A,)`, `(A, B)`, …).
- Enforce rules at the strongest layer: the compiler (newtypes, private constructors, typestate, sealed traits) before Clippy, Clippy before CI guards, CI guards before documentation. Flag a rule that is only documented when the type system could express it.
- **Shared types carry no implementation-specific hooks.** Flag a method on a shared type that exists for one implementation (often behind `#[cfg(feature = "<one provider>")]`), and code that rewrites a value, such as an error, after it was built. Each implementation maps its own cases where the value is built, through one function it supplies.
- **Protocol enums hold only protocol values.** An enum that mirrors a protocol (OAuth 2.0 error codes, HTTP statuses, SQLSTATEs) holds the protocol's values and `Other`. The crate's own conclusions (misconfigured, rate-limited) are separate variants of the crate's error, not values dressed up as protocol codes, and a provider's private codes are matched in that provider's mapping, not in the shared parser.
- **Function pointers before boxed closures.** Store `fn(…) -> …` where callers pass plain functions. A `Box<dyn Fn>` needs a reason: the caller must capture state, and the API says so.

## Databases

- SQLite, PostgreSQL and MySQL behave the same. A string column that is compared, unique, a key or a fence is byte-exact on MySQL (`aster_forge_db_migration::ddl::binary_key`, `utf8mb4_0900_bin`; never `utf8mb4_bin`, which ignores trailing spaces). Flag a new such column without it.
- A rule that ignores case (usernames, player names) is enforced by a canonical key column with a unique index on every backend, never by a database collation.
- A column's type comes from an `aster_forge_db_migration::ddl` helper (`short_text`, `large_text`, `binary_key`, `timestamp`), which states its size and content limits per backend; Clippy refuses `ColumnDef`'s raw type builders. A raw type built through `ColumnDef::new_with_type` or `custom` outside those helpers needs a stated reason; flag one without it.
- On MySQL, a locking read of a key that may not exist takes a gap lock, and two transactions that each "lock-read, then insert if absent" the same range deadlock. Flag that shape: use an upsert (`aster_forge_db::lock::ensure_locked`, `insert_locked`), or ensure the row in a separate short transaction, and run the locking transaction with deadlock retry.

## Shared state and concurrency

For anything shared across tasks, processes or nodes:

- The design names the atomic primitive it relies on (atomic counter, compare-and-set, conditional update, fenced lease, set-with-TTL), and that primitive exists on every supported backend (memory and Redis; SQLite, PostgreSQL and MySQL). Flag emulation with weaker operations.
- Time is read after a lock wait, not before it, through `aster_forge_db::clock::Clock`: `now(&held)` with the witness of the lock it follows, `now_unlocked(WaitBound)` only where no lock precedes the reading. A crate without `aster_forge_db` reads an injected `aster_forge_utils::time::TimeSource`, after its own lock where one applies. A function that takes a lock takes `&Clock` and reads after the lock; only a pure function takes the current time as a `DateTime` parameter (a stored or product-supplied time such as an `expires_at` is fine). Flag a `now: DateTime` threaded into a function that locks. Forge's documented direct `TimeSource::now` reads carry `#[expect(clippy::disallowed_methods, reason = "...")]`; flag one without it, and in a product flag any outside a test fake.
- A trait a product implements is never handed a wall-clock reading by Forge: it receives durations (a lease length, a retry delay) and reads its own `Clock` after its locks. Flag a request type or trait method that carries a `now`, a `*_at` computed before the implementation's locks, or a method that "refreshes" such a time.
- Locks are taken in a documented global order.
- State keyed by user input has a TTL or eviction bound.
- When a second flaw turns up in the same design, the primitive underneath is the likely problem. Flag another point fix.

## Comments

New comments and doc comments are written in English. Existing non-English comments stay as they are unless the code around them changes.
