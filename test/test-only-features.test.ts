import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { errorMessage } from "../src/github-client.ts";
import {
  applicableCopies,
  checkTestOnlyFeatures,
  effectiveResolver,
  featureActivations,
  loadTestOnlyFeatureContract,
  parseFeatureTree,
  validateTestOnlyFeatureContract,
} from "../src/test-only-features.ts";
import type { TestOnlyFeatureValidation } from "../src/test-only-features.ts";
import { cargoWorkspace, forgeDb } from "./cargo-fixture.ts";
import type { Member, RegistryCrate } from "./cargo-fixture.ts";

const contract = validateTestOnlyFeatureContract({
  version: 1,
  entries: [{ crate: "aster_forge_db", features: ["test-support", "database-container-tests"], since: "0.1.0-alpha.6" }],
});

const DB = "aster_forge_db = { version = \"=0.1.0-alpha.6\"";

// Locks a workspace, runs the guard on it and removes it.
async function guard(
  members: readonly Member[],
  { registry = [forgeDb("0.1.0-alpha.6")], exclude, workspace, guardContract = contract }: {
    registry?: readonly RegistryCrate[];
    exclude?: readonly string[];
    workspace?: string;
    guardContract?: typeof contract;
  } = {},
): Promise<TestOnlyFeatureValidation> {
  const root = await cargoWorkspace({ members, registry, ...(workspace === undefined ? {} : { workspace }) });
  try {
    return await checkTestOnlyFeatures({ manifestPath: join(root, "Cargo.toml"), exclude, contract: guardContract });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// The guard's rejection message for a workspace.
async function guardError(...args: Parameters<typeof guard>): Promise<string> {
  let message = "";
  await assert.rejects(guard(...args), (error: unknown) => {
    message = errorMessage(error);
    return true;
  });
  return message;
}

test("the bundled contract lists the test-only features from the release that ships each", async () => {
  const bundled = await loadTestOnlyFeatureContract();
  assert.deepEqual(bundled.entries, [
    { crate: "aster_forge_db", features: ["test-support", "database-container-tests"], since: "0.1.0-alpha.6" },
    { crate: "aster_forge_db_migration", features: ["test-support", "database-container-tests"], since: "0.1.0-alpha.4" },
    { crate: "aster_forge_audit", features: ["database-container-tests"], since: "0.1.0-alpha.7" },
    { crate: "aster_forge_mail", features: ["database-container-tests"], since: "0.1.0-alpha.5" },
    { crate: "aster_forge_tasks", features: ["database-container-tests"], since: "0.1.0-alpha.5" },
    { crate: "aster_forge_config", features: ["database-container-tests"], since: "0.1.0-alpha.5" },
    { crate: "aster_forge_runtime", features: ["database-container-tests"], since: "0.1.0-alpha.5" },
    { crate: "aster_forge_auth", features: ["test-support", "database-container-tests", "login-backoff-redis-tests"], since: "0.1.0-alpha.6" },
    { crate: "aster_forge_middleware", features: ["shared-rate-limit-redis-tests"], since: "0.1.0-alpha.7" },
    { crate: "aster_forge_logging", features: ["test-support"], since: "0.1.0-alpha.4" },
    { crate: "aster_forge_mail", features: ["test-support"], since: "0.1.0-beta.1" },
    { crate: "aster_forge_config", features: ["test-support", "test-support-notification"], since: "0.1.0-beta.1" },
    { crate: "aster_forge_tasks", features: ["test-support"], since: "0.1.0-beta.1" },
    { crate: "aster_forge_runtime", features: ["test-support"], since: "0.1.0-beta.1" },
    { crate: "aster_forge_audit", features: ["test-support"], since: "0.1.0-beta.1" },
    { crate: "aster_forge_cache", features: ["test-support"], since: "0.1.0-beta.1" },
    { crate: "tokio", features: ["test-util"], since: "0.2.0" },
  ]);
});

test("contract validation rejects malformed entries", () => {
  const entry = { crate: "aster_forge_db", features: ["test-support"], since: "0.1.0-alpha.6" };
  assert.throws(() => validateTestOnlyFeatureContract({ version: 2, entries: [] }), /version must be 1/);
  assert.throws(() => validateTestOnlyFeatureContract({ version: 1, entries: {} }), /entries must be an array/);
  assert.throws(() => validateTestOnlyFeatureContract({ version: 1, entries: [{ ...entry, crate: "a b" }] }), /entries\[0\]\.crate must be a crate name/);
  assert.throws(() => validateTestOnlyFeatureContract({ version: 1, entries: [{ ...entry, features: [] }] }), /entries\[0\]\.features must be a non-empty array/);
  assert.throws(() => validateTestOnlyFeatureContract({ version: 1, entries: [{ ...entry, features: ["a/b"] }] }), /entries\[0\]\.features\[0\] must be a feature name/);
  assert.throws(() => validateTestOnlyFeatureContract({ version: 1, entries: [{ ...entry, since: "alpha" }] }), /invalid version: alpha/);
  assert.throws(() => validateTestOnlyFeatureContract({ version: 1, entries: [entry, { ...entry, since: "0.2.0" }] }), /lists aster_forge_db\/test-support twice/);
  // A later entry may add other features of the same crate.
  validateTestOnlyFeatureContract({ version: 1, entries: [entry, { ...entry, features: ["fault-injection"], since: "0.2.0" }] });
});

test("the contract applies to source copies always and to registry copies from since", () => {
  const lock = (version: string, source = "source = \"registry+https://github.com/rust-lang/crates.io-index\"\n") =>
    `version = 4\n\n[[package]]\nname = "aster_forge_db"\nversion = "${version}"\n${source}`;
  assert.deepEqual(applicableCopies(contract, lock("0.1.0-alpha.5")), {
    checked: [],
    skipped: [{ crate: "aster_forge_db", features: ["test-support", "database-container-tests"], reason: "locked 0.1.0-alpha.5, below 0.1.0-alpha.6" }],
  });
  assert.deepEqual(applicableCopies(contract, lock("0.1.0-alpha.7")).checked, [
    { crate: "aster_forge_db", version: "0.1.0-alpha.7", local: false, spec: "aster_forge_db", features: ["test-support", "database-container-tests"] },
  ]);
  // Copies of one version from two sources are told apart by their source.
  const registry = "source = \"registry+https://github.com/rust-lang/crates.io-index\"\n";
  const gitSource = "source = \"git+https://github.com/AsterCommunity/AsterForge#abc\"\n";
  assert.deepEqual(applicableCopies(contract, `${lock("0.1.0-alpha.7", registry)}\n${lock("0.1.0-alpha.7", gitSource).replace("version = 4\n\n", "")}\n${lock("0.1.0-alpha.6").replace("version = 4\n\n", "")}`).checked.map((copy) => copy.spec), [
    "registry+https://github.com/rust-lang/crates.io-index#aster_forge_db@0.1.0-alpha.7",
    "git+https://github.com/AsterCommunity/AsterForge#abc#aster_forge_db@0.1.0-alpha.7",
    "aster_forge_db@0.1.0-alpha.6",
  ]);
  // A git dependency is a source checkout: its manifest version may lag the
  // release that adds the feature, so it applies even below `since`.
  assert.deepEqual(applicableCopies(contract, lock("0.1.0-alpha.5", gitSource)), {
    checked: [{ crate: "aster_forge_db", version: "0.1.0-alpha.5", local: false, spec: "aster_forge_db", features: ["test-support", "database-container-tests"] }],
    skipped: [],
  });
  // Next to a registry copy of the same version, only the git source applies
  // and its spec names that source.
  assert.deepEqual(applicableCopies(contract, `${lock("0.1.0-alpha.5", registry)}\n${lock("0.1.0-alpha.5", gitSource).replace("version = 4\n\n", "")}`).checked.map((copy) => copy.spec), [
    "git+https://github.com/AsterCommunity/AsterForge#abc#aster_forge_db@0.1.0-alpha.5",
  ]);
  // A path dependency outside the workspace, such as a project patched to an
  // AsterForge checkout, is the crate's current source as well.
  assert.equal(applicableCopies(contract, lock("0.1.0-alpha.1", "")).checked[0]?.local, true);
  const unknown = validateTestOnlyFeatureContract({ version: 1, entries: [{ crate: "not_locked", features: ["x"], since: "1.0.0" }] });
  assert.deepEqual(applicableCopies(unknown, lock("0.1.0-alpha.7")), { checked: [], skipped: [{ crate: "not_locked", features: ["x"], reason: "not in Cargo.lock" }] });
});

test("the effective resolver follows the workspace, the package and the edition", () => {
  assert.equal(effectiveResolver("[workspace]\nmembers = [\"a\"]\nresolver = \"3\"\n"), 3);
  assert.equal(effectiveResolver("[workspace]\nmembers = [\"a\"]\n"), 1);
  assert.equal(effectiveResolver("[package]\nname = \"a\"\nedition = \"2021\"\n"), 2);
  assert.equal(effectiveResolver("[package]\nname = \"a\"\nedition = \"2018\"\n"), 1);
  assert.equal(effectiveResolver("[package]\nname = \"a\"\n"), 1);
  assert.equal(effectiveResolver("[package]\nname = \"a\"\nedition = \"2018\"\nresolver = \"2\"\n"), 2);
  assert.equal(effectiveResolver("[workspace]\nresolver = '2' # pinned\n\n[package]\nedition = \"2024\"\n"), 2);
  assert.equal(effectiveResolver("[workspace.package]\nedition = \"2024\"\n\n[package]\nname = \"a\"\nedition.workspace = true\n"), 3);
  assert.equal(effectiveResolver("[workspace.package]\nedition = \"2024\" # shared\n\n[package]\nname = \"a\"\nedition.workspace = true # inherit\n"), 3);
  assert.equal(effectiveResolver("[workspace.package]\nedition = \"2024\"\n\n[package]\nname = \"a\"\nedition = { workspace = true } # inherit\n"), 3);
  assert.equal(effectiveResolver("[workspace.package]\nedition = \"2021\"\n\n[package]\nname = \"a\"\nedition = { workspace = true }\n\n[[bin]]\nresolver = \"9\"\n"), 2);
});

// Recorded from `cargo tree --invert aster_forge_db --edges features,normal --prefix depth`.
const RECORDED = [
  "0aster_forge_db v0.1.0-alpha.6",
  "1aster_forge_db feature \"database-container-tests\"",
  "2helper v0.1.0 (/w/helper)",
  "3helper feature \"default\" (command-line)",
  "4lib2 v0.1.0 (/w/lib2)",
  "5lib2 feature \"default\" (command-line)",
  "6app v0.1.0 (/w/app)",
  "7app feature \"default\" (command-line)",
  "1aster_forge_db feature \"default\"",
  "2app v0.1.0 (/w/app) (*)",
  "1aster_forge_db feature \"test-support\"",
  "2aster_forge_db feature \"database-container-tests\" (*)",
  "",
].join("\n");

test("activations are the shortest path from every member that reaches the feature", () => {
  const tree = parseFeatureTree(RECORDED);
  assert.deepEqual(featureActivations(tree, "aster_forge_db", "0.1.0-alpha.6", "test-support").map(({ member, path }) => ({ member, path })), [
    { member: "app", path: ["app/default", "app v0.1.0", "lib2/default", "lib2 v0.1.0", "helper/default", "helper v0.1.0", "aster_forge_db/database-container-tests", "aster_forge_db/test-support"] },
    { member: "helper", path: ["helper/default", "helper v0.1.0", "aster_forge_db/database-container-tests", "aster_forge_db/test-support"] },
    { member: "lib2", path: ["lib2/default", "lib2 v0.1.0", "helper/default", "helper v0.1.0", "aster_forge_db/database-container-tests", "aster_forge_db/test-support"] },
  ]);
  assert.deepEqual(featureActivations(tree, "aster_forge_db", "0.1.0-alpha.6", "absent"), []);
  assert.throws(() => parseFeatureTree("aster_forge_db v1.0.0\n"), /unexpected cargo tree line/);
  assert.throws(() => parseFeatureTree("0a v1.0.0\n2b v1.0.0\n"), /unexpected cargo tree depth/);
});

test("the crate's own listed command-line features are not activations", () => {
  const tree = parseFeatureTree([
    "0aster_forge_db v0.1.0-alpha.7 (/w/crates/aster_forge_db)",
    "1aster_forge_db feature \"test-support\" (command-line)",
    "2aster_forge_db feature \"database-container-tests\" (command-line)",
    "2aster_forge_db feature \"fixtures\" (command-line)",
  ].join("\n"));
  const listed = new Set(["aster_forge_db/test-support", "aster_forge_db/database-container-tests"]);
  // An unlisted feature of the crate itself may ship, so it is still an activation.
  assert.deepEqual(featureActivations(tree, "aster_forge_db", "0.1.0-alpha.7", "test-support", listed).map(({ path }) => path), [
    ["aster_forge_db/fixtures", "aster_forge_db/test-support"],
  ]);
  assert.deepEqual(featureActivations(tree, "aster_forge_db", "0.1.0-alpha.7", "database-container-tests", listed), []);
});

test("a feature enabled only through dev-dependencies passes", async () => {
  const result = await guard([
    { name: "app", manifest: `[dependencies]\n${DB}, features = ["other"] }\n\n[dev-dependencies]\n${DB}, features = ["test-support", "database-container-tests"] }\n` },
  ]);
  assert.deepEqual(result, {
    outcome: "validated_test_only_features",
    members: 1,
    excluded: [],
    checked: [{ crate: "aster_forge_db", version: "0.1.0-alpha.6", local: false, spec: "aster_forge_db", features: ["test-support", "database-container-tests"] }],
    skipped: [],
  });
});

test("a feature enabled through a normal dependency fails, naming the member and the path", async () => {
  const message = await guardError([
    { name: "app", manifest: `[dependencies]\n${DB}, features = ["test-support"] }\n` },
  ]);
  assert.match(message, /^test-only features reach a shipping build \(https:\/\/github\.com\/AsterCommunity\/aster-automation\/blob\/main\/README\.md#test-only-feature-guard\)/);
  assert.match(message, /\napp: aster_forge_db 0\.1\.0-alpha\.6 feature "test-support" via app\/default -> app v0\.1\.0 -> aster_forge_db\/test-support$/);
});

test("a feature enabled transitively through another member fails for every shipping member", async () => {
  const members = [
    { name: "app", manifest: "[dependencies]\nlib = { path = \"../lib\" }\n" },
    { name: "lib", manifest: "[dependencies]\nhelper = { path = \"../helper\" }\n" },
    { name: "helper", manifest: `[dependencies]\n${DB}, features = ["test-support"] }\n` },
  ];
  const all = await guardError(members);
  assert.match(all, /\napp: aster_forge_db 0\.1\.0-alpha\.6 feature "test-support" via app\/default -> app v0\.1\.0 -> lib\/default -> lib v0\.1\.0 -> helper\/default -> helper v0\.1\.0 -> aster_forge_db\/test-support\n/);
  assert.match(all, /\nhelper: .* via helper\/default -> helper v0\.1\.0 -> aster_forge_db\/test-support\n/);
  assert.match(all, /\nlib: /);
  // Excluding the members does not hide a path from a shipping member.
  const excluded = await guardError(members, { exclude: ["lib", "helper"] });
  assert.match(excluded, /\napp: aster_forge_db 0\.1\.0-alpha\.6 feature "test-support" via app\/default -> app v0\.1\.0 -> lib\/default -> lib v0\.1\.0 -> helper\/default -> helper v0\.1\.0 -> aster_forge_db\/test-support$/);
  assert.doesNotMatch(excluded, /\n(lib|helper): /);
});

test("an explicitly excluded non-shipping member passes", async () => {
  const members = [
    { name: "app", manifest: `[dependencies]\n${DB} }\n\n[dev-dependencies]\nhelper = { path = "../helper" }\n` },
    { name: "helper", manifest: `[dependencies]\n${DB}, features = ["test-support"] }\n` },
  ];
  assert.match(await guardError(members), /\nhelper: aster_forge_db 0\.1\.0-alpha\.6 feature "test-support" via helper\/default -> helper v0\.1\.0 -> aster_forge_db\/test-support$/);
  const result = await guard(members, { exclude: ["helper"] });
  assert.equal(result.members, 1);
  assert.deepEqual(result.excluded, ["helper"]);
});

test("a locked version below since is not checked", async () => {
  const result = await guard(
    [{ name: "app", manifest: "[dependencies]\naster_forge_db = { version = \"=0.1.0-alpha.5\", features = [\"database-container-tests\"] }\n" }],
    { registry: [forgeDb("0.1.0-alpha.5")] },
  );
  assert.deepEqual(result.checked, []);
  assert.deepEqual(result.skipped, [{ crate: "aster_forge_db", features: ["test-support", "database-container-tests"], reason: "locked 0.1.0-alpha.5, below 0.1.0-alpha.6" }]);
});

test("a feature implied by another feature is caught with the implying feature on the path", async () => {
  const message = await guardError([
    { name: "app", manifest: `[dependencies]\n${DB}, features = ["database-container-tests"] }\n` },
  ]);
  assert.match(message, /\napp: aster_forge_db 0\.1\.0-alpha\.6 feature "test-support" via app\/default -> app v0\.1\.0 -> aster_forge_db\/database-container-tests -> aster_forge_db\/test-support\n/);
  assert.match(message, /\napp: aster_forge_db 0\.1\.0-alpha\.6 feature "database-container-tests" via app\/default -> app v0\.1\.0 -> aster_forge_db\/database-container-tests$/);
});

test("a member feature that forwards a test-only feature fails, because every member feature may ship", async () => {
  const message = await guardError([
    { name: "app", manifest: `[features]\nfixtures = ["aster_forge_db/test-support"]\n\n[dependencies]\n${DB} }\n` },
  ]);
  assert.match(message, /\napp: aster_forge_db 0\.1\.0-alpha\.6 feature "test-support" via app\/fixtures -> aster_forge_db\/test-support$/);
});

test("a listed test-only feature may enable another one, but a shipping feature that enables it fails", () => {
  // AsterForge's own workspace: aster_forge_auth/test-support (listed) enables aster_forge_db/test-support.
  const tree = parseFeatureTree([
    "0aster_forge_db v0.1.0-beta.1 (/w/crates/aster_forge_db)",
    "1aster_forge_db feature \"test-support\"",
    "2aster_forge_auth feature \"test-support\" (command-line)",
    "3aster_forge_auth feature \"fixtures\" (command-line)",
    "2aster_forge_mail feature \"test-support\" (command-line)",
    "2aster_forge_audit feature \"fixtures\" (command-line)",
    "",
  ].join("\n"));
  const testOnly = new Set(["aster_forge_db/test-support", "aster_forge_auth/test-support", "aster_forge_mail/test-support"]);
  assert.deepEqual(featureActivations(tree, "aster_forge_db", "0.1.0-beta.1", "test-support", testOnly).map(({ member, path }) => ({ member, path })), [
    { member: "aster_forge_audit", path: ["aster_forge_audit/fixtures", "aster_forge_db/test-support"] },
    { member: "aster_forge_auth", path: ["aster_forge_auth/fixtures", "aster_forge_auth/test-support", "aster_forge_db/test-support"] },
  ]);
  // Without the list every forwarding member feature is a shipping activation.
  assert.deepEqual(featureActivations(tree, "aster_forge_db", "0.1.0-beta.1", "test-support").map(({ member }) => member), ["aster_forge_audit", "aster_forge_auth", "aster_forge_mail"]);
});

test("in the crate's own workspace, a listed member feature that forwards a test-only feature passes", async () => {
  const listed = validateTestOnlyFeatureContract({
    version: 1,
    entries: [
      { crate: "aster_forge_db", features: ["test-support"], since: "0.1.0" },
      { crate: "aster_forge_auth", features: ["test-support"], since: "0.1.0" },
    ],
  });
  const db: Member = { name: "aster_forge_db", manifest: "[features]\ntest-support = []\n" };
  const auth = (features: string): Member => ({
    name: "aster_forge_auth",
    manifest: `[features]\n${features}\n\n[dependencies]\naster_forge_db = { path = "../aster_forge_db" }\n`,
  });
  const passed = await guard([db, auth('test-support = ["aster_forge_db/test-support"]')], { registry: [], guardContract: listed });
  assert.equal(passed.outcome, "validated_test_only_features");
  const message = await guardError(
    [db, auth('test-support = ["aster_forge_db/test-support"]\nfixtures = ["test-support"]')],
    { registry: [], guardContract: listed },
  );
  assert.match(message, /\naster_forge_auth: aster_forge_db 0\.1\.0 feature "test-support" via aster_forge_auth\/fixtures -> aster_forge_auth\/test-support -> aster_forge_db\/test-support\n/);
  assert.match(message, /\naster_forge_auth: aster_forge_auth 0\.1\.0 feature "test-support" via aster_forge_auth\/fixtures -> aster_forge_auth\/test-support$/);
});

test("a dependency of another target platform is checked", async () => {
  const message = await guardError([
    { name: "app", manifest: `[target.'cfg(windows)'.dependencies]\n${DB}, features = ["test-support"] }\n` },
  ]);
  assert.match(message, /\napp: .* via app\/default -> app v0\.1\.0 -> aster_forge_db\/test-support$/);
});

test("aster_forge_cache test-support is a test-only feature from 0.1.0-beta.1 (#67)", async () => {
  const cache = (version: string): RegistryCrate => ({ name: "aster_forge_cache", version, features: { default: [], "test-support": [] } });
  const withCache = validateTestOnlyFeatureContract({
    version: 1,
    entries: [{ crate: "aster_forge_cache", features: ["test-support"], since: "0.1.0-beta.1" }],
  });
  // A registry copy before the release that ships the feature is skipped.
  const below = await guard(
    [{ name: "app", manifest: "[dependencies]\naster_forge_cache = { version = \"=0.1.0-alpha.4\", features = [\"test-support\"] }\n" }],
    { registry: [cache("0.1.0-alpha.4")], guardContract: withCache },
  );
  assert.deepEqual(below.checked, []);
  assert.deepEqual(below.skipped, [{ crate: "aster_forge_cache", features: ["test-support"], reason: "locked 0.1.0-alpha.4, below 0.1.0-beta.1" }]);
  // From 0.1.0-beta.1, a normal dependency fails and dev-dependencies pass.
  const message = await guardError(
    [{ name: "app", manifest: "[dependencies]\naster_forge_cache = { version = \"=0.1.0-beta.1\", features = [\"test-support\"] }\n" }],
    { registry: [cache("0.1.0-beta.1")], guardContract: withCache },
  );
  assert.match(message, /\napp: aster_forge_cache 0\.1\.0-beta\.1 feature "test-support" via app\/default -> app v0\.1\.0 -> aster_forge_cache\/test-support$/);
  const dev = await guard(
    [{ name: "app", manifest: "[dev-dependencies]\naster_forge_cache = { version = \"=0.1.0-beta.1\", features = [\"test-support\"] }\n" }],
    { registry: [cache("0.1.0-beta.1")], guardContract: withCache },
  );
  assert.deepEqual(dev.checked, [{ crate: "aster_forge_cache", version: "0.1.0-beta.1", local: false, spec: "aster_forge_cache", features: ["test-support"] }]);
  assert.deepEqual(dev.skipped, []);
});

test("a contract crate the workspace does not lock is skipped", async () => {
  const withUnknown = validateTestOnlyFeatureContract({
    version: 1,
    entries: [...contract.entries, { crate: "not_locked", features: ["test-support"], since: "0.1.0" }],
  });
  const result = await guard([{ name: "app", manifest: `[dependencies]\n${DB} }\n` }], { guardContract: withUnknown });
  assert.deepEqual(result.skipped, [{ crate: "not_locked", features: ["test-support"], reason: "not in Cargo.lock" }]);
  assert.equal(result.checked.length, 1);
});

test("in the crate's own workspace, dev-dependency use passes and a normal dependency fails", async () => {
  const db: Member = { name: "aster_forge_db", manifest: "[features]\ndatabase-container-tests = [\"test-support\"]\ntest-support = []\n" };
  const dev = await guard(
    [db, { name: "aster_forge_audit", manifest: "[dependencies]\naster_forge_db = { path = \"../aster_forge_db\" }\n\n[dev-dependencies]\naster_forge_db = { path = \"../aster_forge_db\", features = [\"database-container-tests\"] }\n" }],
    { registry: [] },
  );
  assert.deepEqual(dev.checked, [{ crate: "aster_forge_db", version: "0.1.0", local: true, spec: "aster_forge_db", features: ["test-support", "database-container-tests"] }]);
  const message = await guardError(
    [db, { name: "aster_forge_audit", manifest: "[dependencies]\naster_forge_db = { path = \"../aster_forge_db\", features = [\"test-support\"] }\n" }],
    { registry: [] },
  );
  assert.match(message, /\naster_forge_audit: aster_forge_db 0\.1\.0 feature "test-support" via aster_forge_audit\/default -> aster_forge_audit v0\.1\.0 -> aster_forge_db\/test-support$/);
  assert.doesNotMatch(message, /\naster_forge_db: /);
});

test("tokio test-util is a test-only feature of a third-party crate: dev-dependencies pass, a shipping dependency fails", async () => {
  const tokio = (version: string): RegistryCrate => ({ name: "tokio", version, features: { default: [], "test-util": [], time: [] } });
  const withTokio = validateTestOnlyFeatureContract({
    version: 1,
    entries: [{ crate: "tokio", features: ["test-util"], since: "0.2.0" }],
  });
  // [dev-dependencies]: resolver 2 keeps the feature out of shipping builds.
  const dev = await guard(
    [{ name: "app", manifest: "[dev-dependencies]\ntokio = { version = \"=1.54.2\", features = [\"test-util\"] }\n" }],
    { registry: [tokio("1.54.2")], guardContract: withTokio },
  );
  assert.deepEqual(dev.checked, [{ crate: "tokio", version: "1.54.2", local: false, spec: "tokio", features: ["test-util"] }]);
  assert.deepEqual(dev.skipped, []);
  // In [dependencies] the feature reaches every shipping build.
  const message = await guardError(
    [{ name: "app", manifest: "[dependencies]\ntokio = { version = \"=1.54.2\", features = [\"test-util\"] }\n" }],
    { registry: [tokio("1.54.2")], guardContract: withTokio },
  );
  assert.match(message, /\napp: tokio 1\.54\.2 feature "test-util" via app\/default -> app v0\.1\.0 -> tokio\/test-util$/);
  // A member feature that forwards it fails too.
  const forwarded = await guardError(
    [{ name: "app", manifest: "[features]\nfake-clock = [\"tokio/test-util\"]\n\n[dependencies]\ntokio = { version = \"=1.54.2\" }\n" }],
    { registry: [tokio("1.54.2")], guardContract: withTokio },
  );
  assert.match(forwarded, /\napp: tokio 1\.54\.2 feature "test-util" via app\/fake-clock -> tokio\/test-util$/);
  // A registry copy older than the release that has the feature is not checked.
  const below = await guard(
    [{ name: "app", manifest: "[dependencies]\ntokio = { version = \"=0.1.22\", features = [\"test-util\"] }\n" }],
    { registry: [tokio("0.1.22")], guardContract: withTokio },
  );
  assert.deepEqual(below.checked, []);
  assert.deepEqual(below.skipped, [{ crate: "tokio", features: ["test-util"], reason: "locked 0.1.22, below 0.2.0" }]);
});

test("the guard rejects resolver 1, unknown exclusions, a missing lockfile and a missing cargo", async () => {
  const app = { name: "app", manifest: `[dev-dependencies]\n${DB}, features = ["test-support"] }\n` };
  assert.match(await guardError([app], { workspace: "" }), /requires Cargo resolver 2 or later/);
  assert.match(await guardError([app], { exclude: ["ghost"] }), /excludes packages that are not workspace members: ghost/);
  assert.match(await guardError([app], { exclude: ["app"] }), /excludes every workspace member/);
  const root = await cargoWorkspace({ members: [app], registry: [forgeDb("0.1.0-alpha.6")] });
  try {
    await assert.rejects(
      checkTestOnlyFeatures({ manifestPath: join(root, "Cargo.toml"), contract, cargo: "cargo-that-does-not-exist" }),
      /needs cargo: install a Rust toolchain before this step/,
    );
    await rm(join(root, "Cargo.lock"));
    await assert.rejects(checkTestOnlyFeatures({ manifestPath: join(root, "Cargo.toml"), contract }), /requires a Cargo\.lock at the workspace root/);
    // A lockfile that no longer matches the manifests is never rewritten.
    await writeFile(join(root, "Cargo.lock"), "version = 4\n\n[[package]]\nname = \"aster_forge_db\"\nversion = \"0.1.0-alpha.6\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n");
    await assert.rejects(checkTestOnlyFeatures({ manifestPath: join(root, "Cargo.toml"), contract }), /cargo tree failed \(exit \d+\): .*--locked/s);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("check-test-only-features needs no automation configuration", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "aster-automation-standalone-"));
  const action = fileURLToPath(new URL("../src/action.ts", import.meta.url));
  const violation = fileURLToPath(new URL("fixtures/test-only-features-violation/Cargo.toml", import.meta.url));
  const run = (manifest: string) => execFileSync(process.execPath, [action], {
    env: { ...process.env, GITHUB_WORKSPACE: workspace, GITHUB_STEP_SUMMARY: "", INPUT_MODE: "check-test-only-features", "INPUT_MANIFEST-PATH": manifest },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    assert.throws(() => run(violation), (error: unknown) => {
      assert.match(String(Reflect.get(Object(error), "stderr")), /violation: aster_forge_db 0\.1\.0-alpha\.6 feature "test-support"/);
      return true;
    });
    assert.throws(() => run(""), (error: unknown) => {
      assert.match(String(Reflect.get(Object(error), "stderr")), /requires the manifest-path input/);
      return true;
    });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
