import assert from "node:assert/strict";
import test from "node:test";

import { clockReadingGate, clockReadingProblems, scanClockFiles } from "../src/clock-readings.ts";
import type { ClockReadingAllowance, ClockReadingReport, ClockReadingVocabulary } from "../src/clock-readings.ts";
import { readLockfile } from "../src/clippy-contract.ts";

// Yggdrasil's lock helpers (`account_profile_repo::lock_by_id`, `find_by_id_locked`).
const YGGDRASIL: ClockReadingVocabulary = { lockFunctions: ["lock_*", "*_locked"] };

function scan(source: string, { path = "src/lib.rs", vocabulary = YGGDRASIL, allow = [] }: {
  path?: string;
  vocabulary?: ClockReadingVocabulary;
  allow?: ClockReadingAllowance[];
} = {}): ClockReadingReport {
  return scanClockFiles([{ path, source }], { vocabulary, allow });
}

// `line rule fn` of every unexempted finding.
function found(report: ClockReadingReport): string[] {
  return report.findings.map(({ line, rule, function: fn }) => `${line} ${rule} ${fn}`);
}

// ---------------------------------------------------------------------------
// The shapes found in the AsterYggdrasil adoption (AsterCommunity/AsterForge#849).

test("Yggdrasil ban revoke: a reading before with_transaction reused inside it, and an unlocked reading after the lock", () => {
  const report = scan(String.raw`
pub async fn revoke_user_ban<S>(state: &S, actor_user_id: i64, ban_id: i64) -> Result<UserBanInfo>
where
    S: DatabaseRuntimeState,
{
    let revoked_at = state.clock().now_unlocked(BAN_TRANSACTIONS)?;
    let updated = aster_forge_db::transaction::with_transaction(state.writer_db(), async |txn| {
        let stale = user_ban(txn, ban_id).await?;
        account_profile_repo::lock_by_id(txn, stale.user_id).await?;
        let ban = user_ban_repo::find_by_id_locked(txn, ban_id).await?.ok_or_else(not_found)?;
        // Read after the ban's lock: nothing below waits for another ban transaction.
        let now = state.clock().now_unlocked(WaitBound::NoLock)?;
        if !is_effective(&ban, now) {
            return Err(not_active());
        }
        user_ban_repo::revoke(txn, ban, Some(actor_user_id), revoked_at, now).await
    })
    .await?;
    // No lock: the reading only dates the response.
    Ok(ban_info_at(&updated, state.clock().now_unlocked(WaitBound::NoLock)?))
}
`);
  assert.deepEqual(found(report), ["12 G1 revoke_user_ban", "16 G3 revoke_user_ban"]);
  assert.deepEqual(clockReadingProblems(report), [
    "src/lib.rs:12: G1 unlocked clock reading in transaction code: inside a `with_transaction` closure, in fn revoke_user_ban: let now = state.clock().now_unlocked(WaitBound::NoLock)?;",
    "src/lib.rs:16: G3 clock reading taken before a transaction and used inside it: `revoked_at` is read by `now_unlocked` on line 6, before the `with_transaction` transaction it is used in, in fn revoke_user_ban: user_ban_repo::revoke(txn, ban, Some(actor_user_id), revoked_at, now).await",
  ]);
});

test("the fixed ban revoke reads under the lock and passes", () => {
  assert.deepEqual(found(scan(String.raw`
pub async fn revoke_user_ban<S: DatabaseRuntimeState>(state: &S, ban_id: i64) -> Result<UserBanInfo> {
    let updated = aster_forge_db::transaction::with_transaction(state.writer_db(), async |txn| {
        let ban = user_ban_repo::find_by_id_locked(txn, ban_id).await?.ok_or_else(not_found)?;
        let now = state.clock().now(&ban)?;
        user_ban_repo::revoke(txn, ban, now).await
    })
    .await?;
    Ok(ban_info_at(&updated, state.clock().now_unlocked(WaitBound::NoLock)?))
}
`)), []);
});

test("Yggdrasil texture deletion: a now parameter into a function that locks, and the reading carried into the effects closure", () => {
  const source = String.raw`
pub(in crate::services::texture) async fn delete_asset_on(
    txn: &impl InTransaction,
    effects: &mut CommitEffects,
    texture_id: i64,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Option<DeletedAsset>> {
    let Some(texture) = minecraft_texture_repo::lock_by_id(txn, texture_id).await? else {
        return Ok(None);
    };
    minecraft_texture_repo::delete_by_id_admin(txn, texture.id, now).await?;
    Ok(Some(texture))
}

pub(in crate::services::texture) async fn delete_asset<S>(
    state: &S,
    texture_id: i64,
) -> std::result::Result<Option<DeletedAsset>, TextureError>
where
    S: CacheRuntimeState + DatabaseRuntimeState,
{
    let now = state
        .clock()
        .now_unlocked(TEXTURE_TRANSACTIONS)
        .map_err(AsterError::from)?;
    with_transaction_effects(
        state.writer_db(),
        CommitEffects::new(state),
        async |txn, effects| delete_asset_on(txn, effects, texture_id, now).await,
    )
    .await
    .map_err(TextureError::from)
}
`;
  const report = scan(source);
  assert.deepEqual(found(report), ["6 G2 delete_asset_on", "29 G3 delete_asset"]);
  assert.match(report.findings[0]?.detail ?? "", /`now: chrono::DateTime<chrono::Utc>` dates the lock `lock_by_id\(` takes on line 8/);
  // `lock_by_id` is a product helper: without the repository's globs only Forge's lock family counts.
  assert.deepEqual(found(scan(source, { vocabulary: {} })), ["29 G3 delete_asset"]);
});

test("a closure with a return type and a destructured parameter is still a transaction closure", () => {
  const report = scan(String.raw`
async fn publish<S>(state: &S, user_id: i64) -> Result<Asset> {
    with_transaction_retrying(
        state.writer_db(),
        &RetryConfig::deadlock(),
        |Attempt { txn, .. }| -> Pin<Box<dyn Future<Output = Result<Asset, Error>> + '_>> {
            Box::pin(async move {
                let now = state.clock().now_unlocked(WaitBound::NoLock)?;
                insert(txn, now).await
            })
        },
        Error::is_retryable,
    )
    .await
}
`);
  assert.deepEqual(found(report), ["8 G1 publish"]);
});

// ---------------------------------------------------------------------------
// Forge's legitimate readings: a finding each, allowed with its reason.

const SKIP_LOCKED_CLAIM = String.raw`
impl TaskStore {
    pub(crate) async fn claim_cancellations(&self, limit: u32, lease_ttl: LeaseTtl) -> Result<Vec<Claimed>> {
        let (claimed, quarantined) = with_transaction_retrying(
            &self.db,
            &RetryConfig::deadlock(),
            |Attempt { txn, .. }| {
                Box::pin(async move {
                    let now = self
                        .clock
                        .now_unlocked(WaitBound::RowLocksOf(
                            "another task write transaction, at BEGIN on SQLite",
                        ))
                        .map_err(TaskStoreError::Clock)?;
                    let claimed = self.claim_candidates(txn, limit, lease_ttl, now).await?;
                    Ok::<_, TaskStoreError>(claimed)
                })
            },
            TaskStoreError::is_retryable,
        )
        .await?;
        Ok(claimed)
    }

    async fn lock_expired(&self, txn: &DatabaseTransaction, now: DateTime<Utc>) -> Result<Option<Model>> {
        Entity::find().filter(Column::ExpiresAt.lte(now)).one_for_update_skip_locked(txn).await
    }
}
`;

test("Forge SKIP LOCKED claim: the in-transaction reading is a finding until allowed with its reason", () => {
  const unallowed = scan(SKIP_LOCKED_CLAIM, { path: "crates/aster_forge_tasks/src/queue/store/claim.rs", vocabulary: {} });
  // `one_for_update_skip_locked` never waits, so the now parameter of lock_expired is not a finding.
  assert.deepEqual(found(unallowed), ["11 G1 claim_cancellations"]);
  const allow: ClockReadingAllowance[] = [{
    path: "crates/aster_forge_tasks/src/queue/store/claim.rs",
    function: "claim_cancellations",
    rule: "G1",
    reason: "every row lock after the reading is SKIP LOCKED, so nothing waits behind it",
  }];
  const allowed = scan(SKIP_LOCKED_CLAIM, { path: "crates/aster_forge_tasks/src/queue/store/claim.rs", vocabulary: {}, allow });
  assert.deepEqual(clockReadingProblems(allowed), []);
  assert.deepEqual(allowed.allowed.map(({ line, rule }) => `${line} ${rule}`), ["11 G1"]);
});

test("an allowance names the file, the function and the rule; one that matches nothing is stale", () => {
  const allow: ClockReadingAllowance[] = [
    { path: "src/lib.rs", function: "claim_cancellations", rule: "G3", reason: "wrong rule" },
    { path: "src/other.rs", function: "claim_cancellations", rule: "G1", reason: "wrong file" },
    { path: "src/lib.rs", function: "claim", rule: "G1", reason: "wrong function" },
  ];
  const report = scan(SKIP_LOCKED_CLAIM, { vocabulary: {}, allow });
  assert.deepEqual(found(report), ["11 G1 claim_cancellations"]);
  assert.deepEqual(clockReadingProblems(report).slice(1), [
    "clockReadingGuard.allow entry src/lib.rs fn claim_cancellations G3 matches no finding; remove it",
    "clockReadingGuard.allow entry src/other.rs fn claim_cancellations G1 matches no finding; remove it",
    "clockReadingGuard.allow entry src/lib.rs fn claim G1 matches no finding; remove it",
  ]);
});

test("an allowance covers every finding of its rule in its function", () => {
  const report = scan(String.raw`
async fn audit_batch(txn: &impl InTransaction, clock: &Clock) -> Result<()> {
    let first = clock.now_unlocked(WaitBound::RowLocksOf("the audit chain head"))?;
    let second = clock.now_unlocked(WaitBound::RowLocksOf("the audit chain head"))?;
    write(txn, first, second).await
}
`, { allow: [{ path: "src/lib.rs", function: "audit_batch", rule: "G1", reason: "the chain head lock orders the batch" }] });
  assert.deepEqual(clockReadingProblems(report), []);
  assert.equal(report.allowed.length, 2);
});

// ---------------------------------------------------------------------------
// G1

test("G1: a transaction parameter by InTransaction, DatabaseTransaction, a bounded generic or a configured alias", () => {
  const source = String.raw`
async fn by_impl(txn: &impl InTransaction, clock: &Clock) { clock.now_unlocked(WaitBound::NoLock); }
async fn by_type(txn: &sea_orm::DatabaseTransaction, clock: &Clock) { clock.now_unlocked(WaitBound::NoLock); }
async fn by_generic<C: InTransaction>(db: &C, clock: &Clock) { clock.now_unlocked(WaitBound::NoLock); }
async fn by_where<C, T>(db: &C, clock: &Clock, extra: HashMap<T, Vec<u8>>) where C: ConnectionTrait + InTransaction { Clock::now_unlocked(clock, WaitBound::NoLock); }
async fn by_alias(txn: &AuthTxn<'_>, clock: &Clock) { clock.now_unlocked(WaitBound::NoLock); }
async fn by_connection<C: ConnectionTrait>(db: &C, clock: &Clock) { clock.now_unlocked(WaitBound::NoLock); }
fn by_method(&self, clock: &Clock) -> Result<DateTime<Utc>> { clock.now_unlocked(WaitBound::NoLock) }
`;
  assert.deepEqual(found(scan(source)), ["2 G1 by_impl", "3 G1 by_type", "4 G1 by_generic", "5 G1 by_where"]);
  const aliased = scan(source, { vocabulary: { transactionTypes: ["AuthTxn"] } });
  assert.deepEqual(found(aliased), ["2 G1 by_impl", "3 G1 by_type", "4 G1 by_generic", "5 G1 by_where", "6 G1 by_alias"]);
  assert.match(aliased.findings[0]?.detail ?? "", /in a function that takes a transaction \(`txn: &impl InTransaction`\)/);
});

test("G1: after begin_write until the commit or rollback", () => {
  const report = scan(String.raw`
async fn hold(db: &DatabaseConnection, clock: &Clock) -> Result<()> {
    let before = clock.now_unlocked(WaitBound::NoLock)?;
    let txn = aster_forge_db::transaction::begin_write(db).await?;
    let during = clock.now_unlocked(WaitBound::NoLock)?;
    aster_forge_db::transaction::commit(txn).await?;
    let after = clock.now_unlocked(WaitBound::NoLock)?;
    Ok(())
}
`);
  assert.deepEqual(found(report), ["5 G1 hold"]);
  assert.match(report.findings[0]?.detail ?? "", /after `begin_write\(` on line 4/);
});

test("G1: readings outside transaction code, definitions, comments and strings pass", () => {
  assert.deepEqual(found(scan(String.raw`
impl Clock {
    pub fn now_unlocked(&self, _bound: WaitBound) -> Result<DateTime<Utc>, TimestampProblem> {
        self.read()
    }
}
async fn list_due(&self, limit: u64) -> Result<Vec<Model>> {
    let now = self.clock.now_unlocked(WaitBound::NoLock)?;
    // with_transaction(db, |txn| clock.now_unlocked(WaitBound::NoLock))
    let text = "with_transaction(db, |txn| clock.now_unlocked(x))";
    self.list_claimable(now, limit).await
}
async fn read_snapshot(db: &DatabaseConnection, clock: &Clock) -> Result<()> {
    with_read_snapshot(db, async |txn| { let now = clock.now_unlocked(WaitBound::NoLock)?; list(txn, now).await }).await
}
`)), []);
});

// ---------------------------------------------------------------------------
// G2

test("G2: a now parameter of DateTime<Utc> and a lock-family call in the body", () => {
  const report = scan(String.raw`
async fn by_update(txn: &impl InTransaction, now: DateTime<Utc>) { Entity::find().one_for_update(txn).await; }
async fn by_share(txn: &impl InTransaction, now: DateTime<Utc>) { Entity::find().all_for_share(txn).await; }
async fn by_ensure(txn: &impl InTransaction, now: DateTime<Utc>) { ensure_locked(txn, key).await; }
async fn by_insert(txn: &impl InTransaction, now: DateTime<Utc>) { aster_forge_db::lock::insert_locked(txn, row).await; }
async fn by_touch(txn: &impl InTransaction, now: DateTime<Utc>) { touch_one_for_update::<Entity>(txn, id).await; }
async fn other_name(txn: &impl InTransaction, at: DateTime<Utc>) { Entity::find().one_for_update(txn).await; }
async fn optional(txn: &impl InTransaction, now: Option<DateTime<Utc>>) { Entity::find().one_for_update(txn).await; }
async fn no_lock(txn: &impl InTransaction, now: DateTime<Utc>) { Entity::find().one(txn).await; }
async fn nested(now: DateTime<Utc>) {
    async fn inner(txn: &impl InTransaction) { Entity::find().one_for_update(txn).await; }
    stamp(now);
}
`);
  assert.deepEqual(found(report), ["2 G2 by_update", "3 G2 by_share", "4 G2 by_ensure", "5 G2 by_insert", "6 G2 by_touch"]);
  assert.deepEqual(
    found(scan("async fn other_name(txn: &impl InTransaction, at: DateTime<Utc>) { Entity::find().one_for_update(txn).await; }\n", { vocabulary: { nowParameters: ["at"] } })),
    ["1 G2 other_name"],
  );
});

// ---------------------------------------------------------------------------
// G3

test("G3: shadowing, rebinding, closure parameters and uses outside the closure pass", () => {
  assert.deepEqual(found(scan(String.raw`
async fn shadowed<S>(state: &S) -> Result<()> {
    let now = state.clock().now_unlocked(WaitBound::NoLock)?;
    with_transaction(state.writer_db(), async |txn| {
        let row = lock_row(txn).await?;
        let now = state.clock().now(&row)?;
        write(txn, now).await
    })
    .await?;
    respond(now)
}
async fn rebound<S>(state: &S, at: DateTime<Utc>) -> Result<()> {
    let now = state.clock().now_unlocked(WaitBound::NoLock)?;
    log(now);
    let now = at;
    with_transaction(state.writer_db(), async |txn| write(txn, now).await).await
}
async fn parameter<S>(state: &S) -> Result<()> {
    let now = state.clock().now_unlocked(WaitBound::NoLock)?;
    with_transaction_each(state.writer_db(), items, async |txn, now| write(txn, now).await).await
}
async fn field<S>(state: &S, request: &Request) -> Result<()> {
    let now = state.clock().now_unlocked(WaitBound::NoLock)?;
    with_transaction(state.writer_db(), async |txn| write(txn, Stamp { now: request.now }).await).await
}
`)), []);
});

test("G3: a derived value is not followed, and a later closure after the binding is", () => {
  const report = scan(String.raw`
async fn derived<S>(state: &S) -> Result<()> {
    let now = state.clock().now_unlocked(WaitBound::NoLock)?;
    let cutoff = now - retention;
    with_transaction(state.writer_db(), async |txn| purge(txn, cutoff).await).await?;
    with_transaction(state.writer_db(), async |txn| {
        stamp(txn, Stamp { now }).await
    })
    .await
}
`);
  assert.deepEqual(found(report), ["7 G3 derived"]);
});

test("G3: paths, pattern bindings, macro arguments and bindings in another block are not uses of the reading", () => {
  const inside = [
    "let started = Instant::now();",
    "let (now, rows) = load(txn).await?; write(txn, now).await?;",
    "if let Some(now) = load(txn).await? { write(txn, now).await?; }",
    "let stamps: Vec<_> = rows.iter().map(|now| now.at).collect();",
    "for now in stamps { write(txn, now).await?; }",
    "match load(txn).await? { Some(now) => write(txn, now).await?, None => {} }",
    "tracing::debug!(now = 3, \"retry\");",
  ];
  for (const line of inside) {
    const source = `async fn f(db: &Db, clock: &Clock) -> Result<()> {\n    let now = clock.now_unlocked(WaitBound::NoLock)?;\n    log(now);\n    db.with_transaction(|txn| Box::pin(async move {\n        ${line}\n        Ok(())\n    })).await\n}\n`;
    assert.deepEqual(found(scan(source)), [], line);
  }
  assert.deepEqual(found(scan(String.raw`
async fn block(db: &Db, clock: &Clock, now: Other) -> Result<()> {
    {
        let now = clock.now_unlocked(WaitBound::NoLock)?;
        log(now);
    }
    db.with_transaction(|txn| Box::pin(async move { write(txn, now).await })).await
}
async fn spawned(db: &Db, clock: &Clock, now: Other) -> Result<()> {
    tokio::spawn(async move { let now = clock.now_unlocked(WaitBound::NoLock); log(now); });
    db.with_transaction(|txn| Box::pin(async move { write(txn, now).await })).await
}
`)), []);
});

test("G1: a transaction named only inside a closure signature or an associated type is not a transaction parameter", () => {
  assert.deepEqual(found(scan(String.raw`
async fn runner<F, T>(db: &Db, clock: &Clock, f: F) -> T where F: FnOnce(&DatabaseTransaction) -> T { clock.now_unlocked(WaitBound::NoLock); }
async fn runner_impl(db: &Db, clock: &Clock, f: impl FnOnce(&DatabaseTransaction) -> u8) { clock.now_unlocked(WaitBound::NoLock); }
fn associated<S>(store: &S, clock: &Clock) where S: Store<Txn = DatabaseTransaction> { clock.now_unlocked(WaitBound::NoLock); }
async fn bounded<'a, C>(db: &'a mut C, clock: &Clock) where C: ?Sized + Send + InTransaction { clock.now_unlocked(WaitBound::NoLock); }
async fn boxed(txn: &mut dyn InTransaction, clock: &Clock) { clock.now_unlocked(WaitBound::NoLock); }
`)), ["5 G1 bounded", "6 G1 boxed"]);
});

test("G2: names that merely contain for_update, and SKIP LOCKED by argument, are not locks", () => {
  assert.deepEqual(found(scan(String.raw`
async fn update_user(txn: &impl InTransaction, now: DateTime<Utc>, input: In) { input.validate_for_update()?; write(txn, now).await; }
async fn poll(now: DateTime<Utc>) { client.check_for_updates().await; }
async fn open(now: DateTime<Utc>) { File::open_for_update(path)?; }
async fn dispatch(txn: &impl InTransaction, now: DateTime<Utc>) {
    Entity::find().lock_with_behavior(LockType::Update, LockBehavior::SkipLocked).one(txn).await;
}
`)), []);
});

test("closure forms: move without a space, a turbofish in an expression body, and look-alike runner names", () => {
  assert.deepEqual(found(scan(String.raw`
async fn spaced(db: &Db, clock: &Clock) { with_transaction(db, move|txn| write(txn, clock.now_unlocked(WaitBound::NoLock))).await; }
async fn turbofish(db: &Db, clock: &Clock) { with_transaction(db, |txn| write::<A, B>(txn, clock.now_unlocked(WaitBound::NoLock))).await; }
async fn outbox(db: &Db, clock: &Clock) { with_transactional_outbox(db, |txn| write(txn, clock.now_unlocked(WaitBound::NoLock))).await; }
`)), ["2 G1 spaced", "3 G1 turbofish"]);
});

// ---------------------------------------------------------------------------
// Test code

test("test code is skipped as in the message classification guard; a testing feature module is production", () => {
  const body = "async fn hit(txn: &impl InTransaction, clock: &Clock) { clock.now_unlocked(WaitBound::NoLock); }\n";
  const report = scanClockFiles([
    { path: "src/lib.rs", source: `mod helpers;\n#[cfg(any(test, feature = "testing"))]\npub mod testing {\n    ${body}}\n#[cfg(test)]\nmod tests {\n    ${body}}\n#[tokio::test]\n${body}` },
    { path: "src/helpers.rs", source: `#[cfg(test)]\nmod probe;\n${body}` },
    { path: "src/helpers/probe.rs", source: body },
    { path: "tests/locks.rs", source: body },
    { path: "src/store/tests.rs", source: body },
  ], { vocabulary: {} });
  assert.deepEqual(report.findings.map(({ file, line }) => `${file}:${line}`), ["src/lib.rs:4", "src/helpers.rs:3"]);
});

// ---------------------------------------------------------------------------
// Gate

function lock(...packages: string[]): string {
  return `version = 4\n\n${packages.join("\n")}`;
}

function registry(name: string, version: string): string {
  return `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
}

test("the gate opens at aster_forge_db 0.1.0-beta.1 or in Forge's own workspace", () => {
  const gate = (text: string) => clockReadingGate(readLockfile(text));
  assert.deepEqual(gate(lock()), { crate: "aster_forge_db", since: "0.1.0-beta.1", version: null, applies: false });
  assert.equal(gate(lock(registry("aster_forge_db", "0.1.0-alpha.6"))).applies, false);
  assert.equal(gate(lock(registry("aster_forge_db", "0.1.0-beta.1"))).applies, true);
  assert.equal(gate(lock(registry("aster_forge_db", "0.1.0"))).applies, true);
  // Two copies: the oldest decides, as for the clippy contract.
  assert.deepEqual(gate(lock(registry("aster_forge_db", "0.1.0-beta.2"), registry("aster_forge_db", "0.1.0-alpha.6"))).version, "0.1.0-alpha.6");
  assert.deepEqual(gate(lock("[[package]]\nname = \"aster_forge_db\"\nversion = \"0.1.0-alpha.1\"\n")), { crate: "aster_forge_db", since: "0.1.0-beta.1", version: "local", applies: true });
  // A git dependency is a source checkout too: its manifest version may lag
  // the release that ships Clock, so the gate is open regardless of version.
  const git = "[[package]]\nname = \"aster_forge_db\"\nversion = \"0.1.0-alpha.6\"\nsource = \"git+https://github.com/AsterCommunity/AsterForge?rev=abc#abc\"\n";
  assert.deepEqual(gate(lock(git)), { crate: "aster_forge_db", since: "0.1.0-beta.1", version: "git", applies: true });
});
