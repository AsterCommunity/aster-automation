/**
 * Command-line access to the shared clippy contract for maintainers.
 *
 * Usage: node scripts/clippy-contract.ts <check|sync> <repository> [clippy.toml path]
 *
 * `check` prints the validation result and exits non-zero when the managed
 * block is out of sync; `sync` rewrites the block in place. Run it from the
 * aster-automation revision the repository pins, so the block matches what
 * `validate-repository` will require.
 */

import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { planClippyContract, validateClippyContractFile } from "../src/clippy-contract.ts";

const [command, repository, path = "clippy.toml"] = process.argv.slice(2);
if ((command !== "check" && command !== "sync") || !repository) {
  process.stderr.write("usage: node scripts/clippy-contract.ts <check|sync> <repository> [clippy.toml path]\n");
  // EX_USAGE from sysexits.h.
  process.exit(64);
}
const workspace = resolve(repository);
if (command === "check") {
  process.stdout.write(`${JSON.stringify(await validateClippyContractFile({ workspace, path }))}\n`);
} else {
  const plan = await planClippyContract({ workspace, path });
  if (!plan.inSync) await writeFile(join(workspace, path), plan.content ?? "");
  process.stdout.write(`${JSON.stringify({
    outcome: plan.inSync ? "clippy_contract_unchanged" : "clippy_contract_synced",
    crate: plan.crate,
    version: plan.contractVersion ?? null,
    required: plan.required,
  })}\n`);
}
