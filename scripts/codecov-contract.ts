/**
 * Command-line access to the shared Codecov configuration contract for
 * maintainers.
 *
 * Usage: node scripts/codecov-contract.ts <check|sync> <repository> [codecov.yml path]
 *
 * `check` prints the validation result and exits non-zero when the file is out
 * of sync; `sync` copies the shared contract in place. Run it from the
 * aster-automation revision the repository pins, so the file matches what
 * `validate-repository` will require.
 */

import { resolve } from "node:path";

import { checkCodecovContract, syncCodecovContract } from "../src/codecov-contract.ts";

const [command, repository, path] = process.argv.slice(2);
if ((command !== "check" && command !== "sync") || !repository) {
  process.stderr.write("usage: node scripts/codecov-contract.ts <check|sync> <repository> [codecov.yml path]\n");
  // EX_USAGE from sysexits.h.
  process.exit(64);
}
const workspace = resolve(repository);
if (command === "check") {
  process.stdout.write(`${JSON.stringify(await checkCodecovContract({ workspace, path }))}\n`);
} else {
  process.stdout.write(`${JSON.stringify(await syncCodecovContract({ workspace, path }))}\n`);
}
