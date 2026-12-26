import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  CODECOV_CONTRACT_PATH,
  CODECOV_CONTRACT_RULE_URL,
  checkCodecovContract,
  loadCodecovContract,
  syncCodecovContract,
} from "../src/codecov-contract.ts";
import { errorMessage } from "../src/github-client.ts";

const contract = "codecov:\n  require_ci_to_pass: true\n";

async function check(files: Record<string, string>, path = "codecov.yml") {
  const root = await mkdtemp(join(tmpdir(), "aster-automation-codecov-"));
  try {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), content);
    }
    return await checkCodecovContract({ workspace: root, path, contract });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function checkError(...args: Parameters<typeof check>): Promise<string> {
  let message = "";
  await assert.rejects(check(...args), (error: unknown) => {
    message = errorMessage(error);
    return true;
  });
  return message;
}

test("the bundled codecov contract declares the patch gate thresholds and flags", async () => {
  const bundled = await loadCodecovContract();
  // Comment lines are documentation; the settings are the non-comment lines in order.
  const settings = bundled.split("\n").filter((line) => !line.trim().startsWith("#") && line.trim() !== "").join("\n");
  assert.equal(settings, [
    "codecov:",
    "  require_ci_to_pass: true",
    "coverage:",
    "  status:",
    "    patch:",
    "      default:",
    "        target: auto",
    "    project:",
    "      default:",
    "        target: auto",
    "flags:",
    "  rust:",
    "    carryforward: true",
    "  frontend:",
    "    carryforward: true",
    "ignore:",
    "  - \"**/*.generated.ts\"",
    "  - \"**/generated/**\"",
    "  - \"**/fixtures/**\"",
  ].join("\n"));
});

test("a repository carrying the contract passes, with its own path", async () => {
  assert.deepEqual(await check({ "codecov.yml": contract }), { outcome: "validated_codecov_contract", path: "codecov.yml" });
  assert.deepEqual(await check({ "config/codecov.yml": contract }, "config/codecov.yml"), { outcome: "validated_codecov_contract", path: "config/codecov.yml" });
  assert.equal(CODECOV_CONTRACT_PATH, "codecov.yml");
});

test("a missing or differing codecov.yml fails, naming the sync command", async () => {
  assert.match(await checkError({}), /^codecov contract: codecov\.yml does not exist$/);
  const message = await checkError({ "codecov.yml": contract.replace("true\n", "false\n") });
  assert.match(message, /^codecov\.yml differs from the shared AsterCommunity codecov contract \(/);
  assert.ok(message.includes(CODECOV_CONTRACT_RULE_URL));
  assert.match(message, /run `node scripts\/codecov-contract\.ts sync <repository>`/);
  // The comparison is byte for byte: a comment or trailing newline difference fails.
  assert.match(await checkError({ "codecov.yml": `# note\n${contract}` }), /differs from the shared/);
  assert.match(await checkError({ "codecov.yml": contract.trimEnd() }), /differs from the shared/);
  // The configured path is the one read.
  assert.match(await checkError({}, "other.yml"), /codecov contract: other\.yml does not exist/);
});

test("sync copies the contract in and is idempotent", async () => {
  const root = await mkdtemp(join(tmpdir(), "aster-automation-codecov-"));
  try {
    assert.deepEqual(await syncCodecovContract({ workspace: root, contract }), { outcome: "codecov_contract_synced", path: "codecov.yml" });
    assert.equal(await readFile(join(root, "codecov.yml"), "utf8"), contract);
    assert.deepEqual(await syncCodecovContract({ workspace: root, contract }), { outcome: "codecov_contract_unchanged", path: "codecov.yml" });
    await writeFile(join(root, "codecov.yml"), "stale\n");
    assert.deepEqual(await syncCodecovContract({ workspace: root, contract }), { outcome: "codecov_contract_synced", path: "codecov.yml" });
    assert.equal(await readFile(join(root, "codecov.yml"), "utf8"), contract);
    // The synced file then passes the check.
    assert.deepEqual(await checkCodecovContract({ workspace: root, contract }), { outcome: "validated_codecov_contract", path: "codecov.yml" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the CLI checks and syncs a repository", async () => {
  const root = await mkdtemp(join(tmpdir(), "aster-automation-codecov-"));
  try {
    const script = new URL("../scripts/codecov-contract.ts", import.meta.url).pathname;
    const run = (command: string): unknown => JSON.parse(execFileSync(process.execPath, [script, command, root]).toString());
    assert.equal((run("sync") as { outcome: string }).outcome, "codecov_contract_synced");
    assert.deepEqual(run("check"), { outcome: "validated_codecov_contract", path: "codecov.yml" });
    assert.equal((run("sync") as { outcome: string }).outcome, "codecov_contract_unchanged");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
