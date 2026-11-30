// Usage: node scripts/clippy-contract.mjs <check|sync> <repository> [clippy.toml path]
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { planClippyContract, validateClippyContractFile } from "../src/clippy-contract.mjs";

const [command, repository, path = "clippy.toml"] = process.argv.slice(2);
if (!["check", "sync"].includes(command) || !repository) {
  process.stderr.write("usage: node scripts/clippy-contract.mjs <check|sync> <repository> [clippy.toml path]\n");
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
