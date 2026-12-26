import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { errorMessage } from "../src/github-client.ts";
import {
  CARGO_DENY_BANS_RULE_URL,
  checkCargoDenyBans,
  denyBans,
  loadCargoDenyBansContract,
  validateCargoDenyBansContract,
} from "../src/cargo-deny-bans.ts";
import type { CargoDenyBansContract } from "../src/cargo-deny-bans.ts";

const contract = validateCargoDenyBansContract({
  version: 1,
  bans: [{ crate: "dotenvy", wrappers: ["sea-orm-migration", "sqlx-mysql"] }],
});

async function check(source: string | undefined, { path = "deny.toml", bans = contract }: { path?: string; bans?: CargoDenyBansContract } = {}) {
  const root = await mkdtemp(join(tmpdir(), "aster-automation-deny-"));
  try {
    if (source !== undefined) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), source);
    }
    return await checkCargoDenyBans({ workspace: root, path, contract: bans });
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

test("the bundled contract bans dotenvy for the SeaORM/sqlx toolchain parents", async () => {
  const bundled = await loadCargoDenyBansContract();
  assert.deepEqual(bundled.bans, [
    { crate: "dotenvy", wrappers: ["sea-orm-cli", "sea-orm-migration", "sqlx-macros-core", "sqlx-mysql", "sqlx-postgres"] },
  ]);
});

test("contract validation rejects malformed bans", () => {
  assert.throws(() => validateCargoDenyBansContract({ version: 2, bans: [] }), /version must be 1/);
  assert.throws(() => validateCargoDenyBansContract({ version: 1, bans: {} }), /must be an array/);
  assert.throws(() => validateCargoDenyBansContract({ version: 1, bans: [{ crate: "dotenvy" }] }), /bans\[0\]\.wrappers must be an array of crate names/);
  assert.throws(() => validateCargoDenyBansContract({ version: 1, bans: [{ crate: "dotenvy", wrappers: [] }] }), /bans\[0\]\.wrappers must be an array of crate names/);
  assert.throws(() => validateCargoDenyBansContract({ version: 1, bans: [{ crate: "dotenvy", wrappers: ["Bad Name"] }] }), /bans\[0\]\.wrappers\[0\] must be a crate name/);
  assert.throws(() => validateCargoDenyBansContract({ version: 1, bans: [{ crate: "Not A Crate", wrappers: ["x"] }] }), /bans\[0\]\.crate must be a crate name/);
  const ban = { crate: "dotenvy", wrappers: ["x"] };
  assert.throws(() => validateCargoDenyBansContract({ version: 1, bans: [ban, ban] }), /lists dotenvy twice/);
});

test("deny.toml bans are read in every form cargo-deny accepts", () => {
  const table = `
[bans]
multiple-versions = "warn"

[[bans.deny]]
name = "dotenvy"
wrappers = ["sea-orm-migration", "sqlx-mysql"]
`;
  assert.deepEqual(denyBans(table), [{ crate: "dotenvy", version: undefined, wrappers: ["sea-orm-migration", "sqlx-mysql"] }]);
  assert.deepEqual(denyBans('[bans]\ndeny = ["dotenvy"]\n'), [{ crate: "dotenvy", version: undefined, wrappers: undefined }]);
  assert.deepEqual(denyBans('[bans]\ndeny = [{ crate = "dotenvy", version = "<0.15" }]\n'), [{ crate: "dotenvy", version: "<0.15", wrappers: undefined }]);
  assert.deepEqual(denyBans("[package]\nname = 'x'\n"), []);
  assert.throws(() => denyBans("[bans]\ndeny = \"dotenvy\"\n"), /\[bans\]\.deny is not an array/);
  assert.throws(() => denyBans("[[bans.deny]]\nwrappers = [\"x\"]\n"), /must name the crate/);
  assert.throws(() => denyBans("[[bans.deny]]\nname = \"x\"\nversion = 1\n"), /version must be a version requirement string/);
  assert.throws(() => denyBans("[[bans.deny]]\nname = \"x\"\nwrappers = \"y\"\n"), /wrappers must be an array/);
  assert.throws(() => denyBans("[bans\n"), /is not valid TOML/);
});

test("a deny.toml carrying the contract ban passes, extra local bans included", async () => {
  const source = `[bans]
multiple-versions = "warn"

[[bans.deny]]
name = "dotenvy"
wrappers = ["sea-orm-migration", "sqlx-mysql"]

[[bans.deny]]
name = "another-crate"
`;
  assert.deepEqual(await check(source), { outcome: "validated_cargo_deny_bans", path: "deny.toml", checked: 1 });
  assert.deepEqual(await check(source, { path: "config/deny.toml" }), {
    outcome: "validated_cargo_deny_bans",
    path: "config/deny.toml",
    checked: 1,
  });
});

test("a missing ban or a missing wrapper fails, naming the entry to use", async () => {
  const missing = await checkError("[bans]\nmultiple-versions = \"warn\"\n");
  assert.ok(missing.startsWith(`deny.toml is below the AsterCommunity cargo-deny bans contract (${CARGO_DENY_BANS_RULE_URL}):`));
  assert.match(missing, /does not deny dotenvy; add:\n\[\[bans\.deny\]\]\nname = "dotenvy"\nwrappers = \["sea-orm-migration", "sqlx-mysql"\]/);
  // The string shorthand has no wrappers: every allowed parent is reported missing.
  const shorthand = await checkError('[bans]\ndeny = ["dotenvy"]\n');
  assert.match(shorthand, /entry for dotenvy does not allow parent crate\(s\) sea-orm-migration, sqlx-mysql in wrappers/);
  // A partial wrapper list names only the absent parents.
  const partial = await checkError('[[bans.deny]]\nname = "dotenvy"\nwrappers = ["sea-orm-migration"]\n');
  assert.match(partial, /does not allow parent crate\(s\) sqlx-mysql in wrappers/);
  assert.doesNotMatch(partial, /sea-orm-migration, sqlx-mysql/);
});

test("an extra wrapper or a version-limited entry does not satisfy the whole-crate ban", async () => {
  // An extra wrapper lets the repository's own crate depend on the banned crate directly.
  const extra = await checkError('[[bans.deny]]\nname = "dotenvy"\nwrappers = ["sea-orm-migration", "sqlx-mysql", "my_app"]\n');
  assert.match(extra, /allows parent crate\(s\) my_app beyond the contract's wrappers/);
  // A version requirement bans only matching versions, not the crate.
  const version = await checkError('[[bans.deny]]\nname = "dotenvy"\nversion = "<0.15"\nwrappers = ["sea-orm-migration", "sqlx-mysql"]\n');
  assert.match(version, /bans only versions matching <0\.15; the contract bans the crate at every version/);
  const both = await checkError('[[bans.deny]]\nname = "dotenvy"\nversion = "<0.15"\nwrappers = ["sea-orm-migration", "sqlx-mysql", "my_app"]\n');
  assert.match(both, /bans only versions matching <0\.15.*; allows parent crate\(s\) my_app beyond/);
  // A standard entry without a version limit keeps passing.
  assert.equal((await check('[[bans.deny]]\nname = "dotenvy"\nwrappers = ["sea-orm-migration", "sqlx-mysql"]\n')).checked, 1);
});

test("each entry for the banned crate is checked on its own", async () => {
  // cargo-deny applies every matching entry; a bare string next to a complete
  // entry still bans every dotenvy edge (verified: cargo-deny 0.22.3 rejects
  // the mixed array where the table alone passes).
  const mixed = await checkError('[bans]\ndeny = ["dotenvy", { name = "dotenvy", wrappers = ["sea-orm-migration", "sqlx-mysql"] }]\n');
  assert.match(mixed, /entry for dotenvy does not allow parent crate\(s\) sea-orm-migration, sqlx-mysql in wrappers/);
  // Two complete entries pass: each satisfies the contract on its own.
  assert.equal(
    (await check('[bans]\ndeny = [{ name = "dotenvy", wrappers = ["sea-orm-migration", "sqlx-mysql"] }, { name = "dotenvy", wrappers = ["sea-orm-migration", "sqlx-mysql"] }]\n')).checked,
    1,
  );
  // A second incomplete entry fails even when the first is complete.
  const partial = await checkError('[[bans.deny]]\nname = "dotenvy"\nwrappers = ["sea-orm-migration", "sqlx-mysql"]\n\n[[bans.deny]]\nname = "dotenvy"\nwrappers = ["sea-orm-migration"]\n');
  assert.match(partial, /does not allow parent crate\(s\) sqlx-mysql in wrappers/);
});

test("a missing deny.toml fails and a malformed one is reported, not skipped", async () => {
  assert.match(await checkError(undefined), /^cargo-deny bans: deny\.toml does not exist$/);
  assert.match(await checkError("[bans]\ndeny = 3\n"), /\[bans\]\.deny is not an array/);
  assert.match(await checkError("[bans\n"), /is not valid TOML/);
});
