/**
 * Shared Codecov configuration contract: every repository that reports to
 * Codecov carries the same `codecov.yml`, the organization's thresholds and
 * flags declared in-repo.
 *
 * The canonical file lives in `contracts/codecov.yml`. Validation is
 * read-only and compares the repository's `codecov.yml` with the contract
 * byte for byte; `scripts/codecov-contract.ts sync` copies the contract in.
 * Codecov reads the YAML from the branch being tested, and only from the
 * repository root, `dev/` or `.github/`; the path option is restricted to
 * those locations.
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** README section describing the rule; included in every report. */
export const CODECOV_CONTRACT_RULE_URL = "https://github.com/AsterCommunity/aster-automation/blob/main/README.md#codecov-contract";

/** Repository-relative path of the repository's Codecov configuration. */
export const CODECOV_CONTRACT_PATH = "codecov.yml";

/**
 * The paths Codecov reads a repository YAML from: the repository root, `dev/`
 * or `.github/`, named `codecov.yml` or `.codecov.yml`.
 */
export const CODECOV_CONTRACT_PATHS = [
  "codecov.yml",
  ".codecov.yml",
  "dev/codecov.yml",
  "dev/.codecov.yml",
  ".github/codecov.yml",
  ".github/.codecov.yml",
] as const;

/**
 * Reads the contract shipped with this revision of the action.
 *
 * @throws Error when the bundled contract is missing or empty.
 */
export async function loadCodecovContract(): Promise<string> {
  const text = await readFile(new URL("../contracts/codecov.yml", import.meta.url), "utf8");
  if (text.trim() === "") throw new Error("the bundled codecov contract is empty");
  return text;
}

/** Options for {@link checkCodecovContract}. */
export interface CodecovContractOptions {
  /** Repository checkout. */
  workspace: string;
  /** Repository-relative codecov.yml path; defaults to `codecov.yml`. */
  path?: string | undefined;
  /** Contract text; defaults to the one bundled with this revision. */
  contract?: string | undefined;
}

/** Result of a passing check. */
export interface CodecovContractValidation {
  outcome: "validated_codecov_contract";
  path: string;
}

/**
 * Requires the repository's `codecov.yml` to be the shared contract, byte for
 * byte.
 *
 * @throws Error when the file is missing or differs from the contract.
 */
export async function checkCodecovContract({ workspace, path = CODECOV_CONTRACT_PATH, contract }: CodecovContractOptions): Promise<CodecovContractValidation> {
  const expected = contract ?? await loadCodecovContract();
  let actual: string;
  try {
    actual = await readFile(join(workspace, path), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new Error(`codecov contract: ${path} does not exist`);
    throw error;
  }
  if (actual !== expected) {
    throw new Error(
      `${path} differs from the shared AsterCommunity codecov contract (${CODECOV_CONTRACT_RULE_URL}); ` +
      "run `node scripts/codecov-contract.ts sync <repository>` with the pinned aster-automation revision",
    );
  }
  return { outcome: "validated_codecov_contract", path };
}

/** Result of {@link syncCodecovContract}. */
export interface CodecovContractSync {
  outcome: "codecov_contract_unchanged" | "codecov_contract_synced";
  path: string;
}

/**
 * Copies the contract to the repository's `codecov.yml` when it differs.
 *
 * @throws Error when the contract cannot be read or the file cannot be written.
 */
export async function syncCodecovContract({ workspace, path = CODECOV_CONTRACT_PATH, contract }: CodecovContractOptions): Promise<CodecovContractSync> {
  const expected = contract ?? await loadCodecovContract();
  let actual: string | undefined;
  try {
    actual = await readFile(join(workspace, path), "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  if (actual === expected) return { outcome: "codecov_contract_unchanged", path };
  await writeFile(join(workspace, path), expected);
  return { outcome: "codecov_contract_synced", path };
}
