# AsterCommunity review guidelines: Rust source

Applies to `**/*.rs` in every AsterCommunity repository. A repository's own `AGENTS.md` adds repository-specific rules and wins where the two differ.

## Startup and runtime failures

- **Fail fast at startup.** Invalid configuration, weak or malformed keys, and schema gaps must refuse to start, with an error that names the rule that failed. Flag warn-and-continue, silent fallbacks, and "legacy leniency" on startup paths.
- **Degrade explicitly at runtime.** When an external dependency such as Redis, the database or mail fails while the process is already running, degrade rather than hard-refuse. The caller chooses the fallback (no hidden default), the degradation is logged at `warn` and counted in a metric, and the cost is documented. Flag a runtime path that silently swallows the failure.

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

- Prefer builders with chained calls. Flag macros that generate impls per tuple arity (`(A,)`, `(A, B)`, …).
- Enforce rules at the strongest layer: the compiler (newtypes, private constructors, typestate, sealed traits) before Clippy, Clippy before CI guards, CI guards before documentation. Flag a rule that is only documented when the type system could express it.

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
