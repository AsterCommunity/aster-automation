import assert from "node:assert/strict";
import test from "node:test";

import { managedPullLabels, validateConfig } from "../src/config.ts";
import { config } from "./fixture-config.ts";

test("AsterDrive example satisfies the runtime configuration contract", () => {
  assert.equal(validateConfig(config), config);
  assert.ok(managedPullLabels(config).includes("Risk: High"));
  assert.ok(managedPullLabels(config).includes("CI: Running"));
  assert.ok(!managedPullLabels(config).includes("Priority: High"));
});

test("configuration rejects unsupported versions and malformed regular expressions", () => {
  assert.throws(() => validateConfig({ ...config, version: 2 }), /version must be 1/);
  assert.throws(
    () => validateConfig({ ...config, diagnosticHints: [{ pattern: "[", message: "broken" }] }),
    /pattern is invalid/,
  );
});

test("configuration requires managed label definitions and unique workflow names", () => {
  const definitions = { ...config.labels.definitions };
  delete definitions[config.gate.runningLabel];
  assert.throws(() => validateConfig({ ...config, labels: { ...config.labels, definitions } }), /managed label/);
  assert.throws(
    () => validateConfig({ ...config, workflows: [...config.workflows, config.workflows[0]] }),
    /workflow names must be unique/,
  );
});

test("label colors must be six-digit hex strings, not values that stringify to one", () => {
  const withColor = (color: unknown) => ({
    ...config,
    labels: { ...config.labels, definitions: { ...config.labels.definitions, Extra: { color, description: "extra" } } },
  });
  assert.throws(() => validateConfig(withColor(123456)), /label Extra must have a six-digit color/);
  assert.equal(validateConfig(withColor("123456")).labels.definitions["Extra"]?.color, "123456");
});

test("workspaceLintFloor takes an optional repository-relative manifest", () => {
  const withFloor = (floor: unknown) => ({ ...config, workspaceLintFloor: floor });
  assert.deepEqual(validateConfig(withFloor({})).workspaceLintFloor, {});
  assert.deepEqual(validateConfig(withFloor({ manifestPath: "rust/Cargo.toml" })).workspaceLintFloor, { manifestPath: "rust/Cargo.toml" });
  assert.equal(validateConfig(config).workspaceLintFloor, undefined);
  assert.throws(() => validateConfig(withFloor(true)), /workspaceLintFloor must be an object/);
  assert.throws(() => validateConfig(withFloor([])), /workspaceLintFloor must be an object/);
  assert.throws(() => validateConfig(withFloor({ manifestpath: "Cargo.toml" })), /workspaceLintFloor has unknown fields: manifestpath/);
  assert.throws(() => validateConfig(withFloor({ manifestPath: "/abs/Cargo.toml" })), /workspaceLintFloor\.manifestPath must be repository-relative/);
  assert.throws(() => validateConfig(withFloor({ manifestPath: "../Cargo.toml" })), /workspaceLintFloor\.manifestPath must be repository-relative/);
});

test("cargoDenyBans takes an optional repository-relative deny.toml and rejects unknown fields", () => {
  const withBans = (bans: unknown) => ({ ...config, cargoDenyBans: bans });
  assert.deepEqual(validateConfig(withBans({})).cargoDenyBans, {});
  assert.deepEqual(validateConfig(withBans({ path: "config/deny.toml" })).cargoDenyBans, { path: "config/deny.toml" });
  assert.equal(validateConfig(config).cargoDenyBans, undefined);
  assert.throws(() => validateConfig(withBans(true)), /cargoDenyBans must be an object/);
  assert.throws(() => validateConfig(withBans([])), /cargoDenyBans must be an object/);
  assert.throws(() => validateConfig(withBans({ file: "deny.toml" })), /cargoDenyBans has unknown fields: file/);
  assert.throws(() => validateConfig(withBans({ path: "/abs/deny.toml" })), /cargoDenyBans\.path must be repository-relative/);
  assert.throws(() => validateConfig(withBans({ path: "../deny.toml" })), /cargoDenyBans\.path must be repository-relative/);
});

test("codecovContract accepts only the locations Codecov reads a repository YAML from", () => {
  const withCodecov = (codecov: unknown) => ({ ...config, codecovContract: codecov });
  assert.deepEqual(validateConfig(withCodecov({})).codecovContract, {});
  for (const path of ["codecov.yml", ".codecov.yml", "dev/codecov.yml", ".github/codecov.yml"]) {
    assert.deepEqual(validateConfig(withCodecov({ path })).codecovContract, { path }, path);
  }
  assert.equal(validateConfig(config).codecovContract, undefined);
  assert.throws(() => validateConfig(withCodecov(true)), /codecovContract must be an object/);
  assert.throws(() => validateConfig(withCodecov([])), /codecovContract must be an object/);
  assert.throws(() => validateConfig(withCodecov({ file: "codecov.yml" })), /codecovContract has unknown fields: file/);
  assert.throws(() => validateConfig(withCodecov({ path: "/abs/codecov.yml" })), /codecovContract\.path must be repository-relative/);
  assert.throws(() => validateConfig(withCodecov({ path: "../codecov.yml" })), /codecovContract\.path must be repository-relative/);
  // Codecov never reads a YAML outside those locations: the gate would keep its defaults.
  assert.throws(
    () => validateConfig(withCodecov({ path: "config/codecov.yml" })),
    /codecovContract\.path must be one of codecov\.yml, \.codecov\.yml, dev\/codecov\.yml, dev\/\.codecov\.yml, \.github\/codecov\.yml, \.github\/\.codecov\.yml where Codecov reads a repository YAML/,
  );
});

test("testOnlyFeatureGuard takes an optional repository-relative manifest and unique exclusions", () => {
  const withGuard = (guard: unknown) => ({ ...config, testOnlyFeatureGuard: guard });
  assert.deepEqual(validateConfig(withGuard({})).testOnlyFeatureGuard, {});
  assert.deepEqual(validateConfig(withGuard({ manifestPath: "rust/Cargo.toml", exclude: ["helper"] })).testOnlyFeatureGuard, { manifestPath: "rust/Cargo.toml", exclude: ["helper"] });
  assert.throws(() => validateConfig(withGuard(true)), /testOnlyFeatureGuard must be an object/);
  assert.throws(() => validateConfig(withGuard({ manifestpath: "rust/Cargo.toml" })), /testOnlyFeatureGuard has unknown fields: manifestpath/);
  assert.throws(() => validateConfig(withGuard({ manifestPath: "/abs/Cargo.toml" })), /testOnlyFeatureGuard\.manifestPath must be repository-relative/);
  assert.throws(() => validateConfig(withGuard({ exclude: "helper" })), /testOnlyFeatureGuard\.exclude must be an array of non-empty strings/);
  assert.throws(() => validateConfig(withGuard({ exclude: ["a", "a"] })), /testOnlyFeatureGuard\.exclude must be unique/);
});

test("clockReadingGuard requires path patterns and reasoned allowances, and rejects unknown fields", () => {
  const withGuard = (guard: unknown) => ({ ...config, clockReadingGuard: guard });
  const allowance = { path: "src/claim.rs", function: "claim", rule: "G1", reason: "SKIP LOCKED: nothing waits behind the reading" };
  const full = {
    paths: ["src/**/*.rs"],
    transactionTypes: ["AuthTxn"],
    lockFunctions: ["lock_*", "*_locked"],
    nowParameters: ["at"],
    allow: [allowance],
  };
  assert.deepEqual(validateConfig(withGuard(full)).clockReadingGuard, full);
  assert.deepEqual(validateConfig(withGuard({ paths: ["src/**/*.rs"] })).clockReadingGuard, { paths: ["src/**/*.rs"] });
  assert.throws(() => validateConfig(withGuard([])), /clockReadingGuard must be an object/);
  assert.throws(() => validateConfig(withGuard({ paths: [] })), /clockReadingGuard\.paths must list at least one pattern/);
  assert.throws(() => validateConfig(withGuard({ paths: ["src/**/*.rs"], allowlist: [] })), /clockReadingGuard has unknown fields: allowlist/);
  assert.throws(() => validateConfig(withGuard({ paths: ["src/**/*.rs"], transactionTypes: ["Auth Txn"] })), /clockReadingGuard\.transactionTypes entry Auth Txn is not a type name/);
  assert.throws(() => validateConfig(withGuard({ paths: ["src/**/*.rs"], lockFunctions: ["*"] })), /clockReadingGuard\.lockFunctions entry \* is not a function name glob/);
  assert.throws(() => validateConfig(withGuard({ paths: ["src/**/*.rs"], lockFunctions: ["lock_*", "lock_*"] })), /clockReadingGuard\.lockFunctions must be unique/);
  assert.throws(() => validateConfig(withGuard({ paths: ["src/**/*.rs"], nowParameters: ["Now"] })), /clockReadingGuard\.nowParameters entry Now is not a parameter name/);
  const allow = (entry: unknown) => withGuard({ paths: ["src/**/*.rs"], allow: [entry] });
  assert.throws(() => validateConfig(allow({ ...allowance, reason: "  " })), /clockReadingGuard\.allow\[0\]\.reason must give the reason the reading is correct/);
  assert.throws(() => validateConfig(allow({ path: "src/claim.rs", function: "claim", rule: "G1" })), /clockReadingGuard\.allow\[0\]\.reason must give the reason/);
  assert.throws(() => validateConfig(allow({ ...allowance, rule: "G4" })), /clockReadingGuard\.allow\[0\]\.rule must be one of G1, G2, G3/);
  assert.throws(() => validateConfig(allow({ ...allowance, function: "Store::claim" })), /clockReadingGuard\.allow\[0\]\.function must be a function name/);
  assert.throws(() => validateConfig(allow({ ...allowance, path: "../claim.rs" })), /clockReadingGuard\.allow\[0\]\.path must be repository-relative/);
  assert.throws(() => validateConfig(allow({ ...allowance, line: 3 })), /clockReadingGuard\.allow\[0\] has unknown fields: line/);
  assert.throws(() => validateConfig(withGuard({ paths: ["src/**/*.rs"], allow: [allowance, { ...allowance, reason: "again" }] })), /clockReadingGuard\.allow lists src\/claim\.rs claim G1 twice/);
});

test("messageClassificationGuard requires repository-relative path patterns", () => {
  const withGuard = (guard: unknown) => ({ ...config, messageClassificationGuard: guard });
  assert.deepEqual(validateConfig(withGuard({ paths: ["src/**/*.rs"] })).messageClassificationGuard?.paths, ["src/**/*.rs"]);
  assert.throws(() => validateConfig(withGuard([])), /messageClassificationGuard must be an object/);
  assert.throws(() => validateConfig(withGuard({ paths: [] })), /messageClassificationGuard\.paths must list at least one pattern/);
  assert.throws(() => validateConfig(withGuard({ paths: ["../src/**/*.rs"] })), /messageClassificationGuard\.paths\[0\] must be repository-relative/);
  assert.throws(() => validateConfig(withGuard({ paths: [""] })), /must be a non-empty string/);
});

test("contributorNotice requires a repository-relative notice path and rejects unknown fields", () => {
  const withNotice = (notice: unknown) => ({ ...config, contributorNotice: notice });
  assert.deepEqual(validateConfig(withNotice({ noticePath: ".github/contributor-notice.md" })).contributorNotice, { noticePath: ".github/contributor-notice.md" });
  assert.equal(validateConfig({ ...config, contributorNotice: undefined }).contributorNotice, undefined);
  assert.throws(() => validateConfig(withNotice(true)), /contributorNotice must be an object/);
  assert.throws(() => validateConfig(withNotice([])), /contributorNotice must be an object/);
  assert.throws(() => validateConfig(withNotice({ noticepath: ".github/contributor-notice.md" })), /contributorNotice has unknown fields: noticepath/);
  assert.throws(() => validateConfig(withNotice({ noticePath: "" })), /contributorNotice\.noticePath must be a non-empty string/);
  assert.throws(() => validateConfig(withNotice({ noticePath: "/abs/notice.md" })), /contributorNotice\.noticePath must be repository-relative/);
  assert.throws(() => validateConfig(withNotice({ noticePath: "../notice.md" })), /contributorNotice\.noticePath must be repository-relative/);
});
