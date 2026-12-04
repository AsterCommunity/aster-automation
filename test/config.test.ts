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

test("messageClassificationGuard requires repository-relative path patterns", () => {
  const withGuard = (guard: unknown) => ({ ...config, messageClassificationGuard: guard });
  assert.deepEqual(validateConfig(withGuard({ paths: ["src/**/*.rs"] })).messageClassificationGuard?.paths, ["src/**/*.rs"]);
  assert.throws(() => validateConfig(withGuard([])), /messageClassificationGuard must be an object/);
  assert.throws(() => validateConfig(withGuard({ paths: [] })), /messageClassificationGuard\.paths must list at least one pattern/);
  assert.throws(() => validateConfig(withGuard({ paths: ["../src/**/*.rs"] })), /messageClassificationGuard\.paths\[0\] must be repository-relative/);
  assert.throws(() => validateConfig(withGuard({ paths: [""] })), /must be a non-empty string/);
});
