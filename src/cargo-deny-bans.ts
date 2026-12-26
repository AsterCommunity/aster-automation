/**
 * Shared `cargo-deny` bans contract: crates a repository's `deny.toml` must
 * refuse at the dependency level.
 *
 * The canonical list lives in `contracts/cargo-deny-bans.json`. Each ban names
 * the crate and the parent crates allowed to depend on it transitively
 * (`wrappers`): the toolchain crates that bring it in regardless, so the ban
 * refuses a direct edge from the repository's own code while leaving the
 * transitive one alone. `validate-repository` requires the repository's
 * `deny.toml` `[bans]` table to carry each ban with those wrappers; the
 * repository may ban more crates, which the check does not touch.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { isTomlTable, parseToml, type TomlTable, type TomlValue } from "./cargo-manifest.ts";
import { field, isUnknownArray } from "./decode.ts";

/** README section describing the rule; included in every report. */
export const CARGO_DENY_BANS_RULE_URL = "https://github.com/AsterCommunity/aster-automation/blob/main/README.md#cargo-deny-bans";

const CRATE_NAME = /^[a-z0-9][a-z0-9_-]*$/;

function crateName(value: unknown, path: string): string {
  if (typeof value !== "string" || !CRATE_NAME.test(value)) throw new Error(`${path} must be a crate name`);
  return value;
}

function banEntry(value: unknown, path: string) {
  field(value, "crate", `${path}.crate`, crateName);
  field(value, "wrappers", `${path}.wrappers`, (wrappers: unknown, wrappersPath: string): string[] => {
    if (!isUnknownArray(wrappers) || wrappers.length === 0) throw new Error(`${wrappersPath} must be an array of crate names`);
    return wrappers.map((wrapper, index) => crateName(wrapper, `${wrappersPath}[${index}]`));
  });
  return { crate: value.crate, wrappers: value.wrappers };
}

/**
 * Validates a cargo-deny bans contract.
 *
 * @param contract - Parsed JSON.
 * @throws Error naming the first invalid field, or a crate banned twice.
 */
export function validateCargoDenyBansContract(contract: unknown) {
  field(contract, "version", "version", (value: unknown): 1 => {
    if (value !== 1) throw new Error("cargo-deny bans contract version must be 1");
    return value;
  });
  field(contract, "bans", "bans", (value: unknown) => {
    if (!isUnknownArray(value)) throw new Error("cargo-deny bans must be an array");
    const seen = new Set<string>();
    return value.map((item, index) => {
      const ban = banEntry(item, `bans[${index}]`);
      if (seen.has(ban.crate)) throw new Error(`cargo-deny bans lists ${ban.crate} twice`);
      seen.add(ban.crate);
      return ban;
    });
  });
  return contract;
}

/** The bans contract: each ban's `crate` and allowed `wrappers`. */
export type CargoDenyBansContract = ReturnType<typeof validateCargoDenyBansContract>;

/**
 * Reads and validates the contract shipped with this revision of the action.
 *
 * @throws Error when the bundled contract is invalid.
 */
export async function loadCargoDenyBansContract(): Promise<CargoDenyBansContract> {
  const source = await readFile(new URL("../contracts/cargo-deny-bans.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(source);
  return validateCargoDenyBansContract(parsed);
}

/** One `[[bans.deny]]` entry as cargo-deny reads it. */
export interface DenyBan {
  crate: string;
  /** The `version` requirement, when the entry bans only matching versions. */
  version: string | undefined;
  wrappers: string[] | undefined;
}

/**
 * The `[[bans.deny]]` entries of a `deny.toml`. cargo-deny accepts a bare
 * string (`deny = ["crate"]`) and a table naming the crate `name` or `crate`;
 * all forms are read.
 *
 * @param source - deny.toml text.
 * @param label - How parse errors name the file; defaults to `deny.toml`.
 * @throws Error from {@link parseToml} when the file is not valid TOML, or
 *   when the `[bans]` table or its `deny` list has an unreadable shape.
 */
export function denyBans(source: string, label = "deny.toml"): DenyBan[] {
  const bans = parseToml(source, label)["bans"];
  if (bans === undefined) return [];
  if (!isTomlTable(bans)) throw new Error(`${label} [bans] is not a table`);
  return banList(bans["deny"], `${label} [bans].deny`);
}

function banList(value: TomlValue | undefined, path: string): DenyBan[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${path} is not an array`);
  return value.map((item, index) => {
    if (typeof item === "string") return { crate: item, version: undefined, wrappers: undefined };
    if (!isTomlTable(item)) throw new Error(`${path}[${index}] must be a crate name or a table`);
    return readBan(item, `${path}[${index}]`);
  });
}

function readBan(entry: TomlTable, path: string): DenyBan {
  const name = entry["name"] ?? entry["crate"];
  if (typeof name !== "string") throw new Error(`${path} must name the crate with name = "..." or crate = "..."`);
  const version = entry["version"];
  if (version !== undefined && typeof version !== "string") throw new Error(`${path}.version must be a version requirement string`);
  const wrappers = entry["wrappers"];
  if (wrappers === undefined) return { crate: name, version, wrappers: undefined };
  if (!Array.isArray(wrappers) || wrappers.some((wrapper) => typeof wrapper !== "string")) {
    throw new Error(`${path}.wrappers must be an array of crate names`);
  }
  return { crate: name, version, wrappers: wrappers as string[] };
}

/** Options for {@link checkCargoDenyBans}. */
export interface CargoDenyBanOptions {
  /** Repository checkout. */
  workspace: string;
  /** Repository-relative deny.toml path; defaults to `deny.toml`. */
  path?: string | undefined;
  /** Contract to apply; defaults to the one bundled with this revision. */
  contract?: CargoDenyBansContract | undefined;
}

/** Result of a passing check. */
export interface CargoDenyBanValidation {
  outcome: "validated_cargo_deny_bans";
  path: string;
  /** Number of contract bans found in deny.toml. */
  checked: number;
}

/**
 * Requires the repository's `deny.toml` to carry every ban of the contract,
 * with the contract's wrappers and no others: an extra wrapper lets the
 * repository's own crate depend on the banned crate directly. An entry with
 * a `version` requirement bans only matching versions, which does not satisfy
 * the whole-crate contract.
 *
 * @throws Error listing every missing or weaker ban, or when deny.toml is
 *   missing or cannot be read.
 */
export async function checkCargoDenyBans({ workspace, path = "deny.toml", contract }: CargoDenyBanOptions): Promise<CargoDenyBanValidation> {
  contract ??= await loadCargoDenyBansContract();
  let source: string;
  try {
    source = await readFile(join(workspace, path), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new Error(`cargo-deny bans: ${path} does not exist`);
    throw error;
  }
  const entries = denyBans(source, path);
  const violations: string[] = [];
  let checked = 0;
  for (const ban of contract.bans) {
    checked += 1;
    const present = entries.filter((entry) => entry.crate === ban.crate);
    const wrapperTable = `[[bans.deny]]\nname = "${ban.crate}"\nwrappers = [${ban.wrappers.map((wrapper) => `"${wrapper}"`).join(", ")}]`;
    if (present.length === 0) {
      violations.push(`deny.toml [bans] does not deny ${ban.crate}; add:\n${wrapperTable}`);
      continue;
    }
    // Each matching entry stands alone: cargo-deny applies all of them, so a
    // second entry cannot fill in a first one's wrappers.
    for (const entry of present) {
      const problems: string[] = [];
      if (entry.version !== undefined) {
        problems.push(`bans only versions matching ${entry.version}; the contract bans the crate at every version`);
      }
      const missing = ban.wrappers.filter((wrapper) => !entry.wrappers?.includes(wrapper));
      if (missing.length > 0) {
        // A string shorthand (`deny = ["x"]`) has no wrappers at all.
        problems.push(`does not allow parent crate(s) ${missing.join(", ")} in wrappers`);
      }
      const extra = (entry.wrappers ?? []).filter((wrapper) => !ban.wrappers.includes(wrapper));
      if (extra.length > 0) {
        problems.push(`allows parent crate(s) ${extra.join(", ")} beyond the contract's wrappers`);
      }
      if (problems.length > 0) {
        violations.push(`deny.toml [bans] entry for ${ban.crate} ${problems.join("; ")}; use:\n${wrapperTable}`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `${path} is below the AsterCommunity cargo-deny bans contract (${CARGO_DENY_BANS_RULE_URL}):\n` +
      violations.join("\n\n"),
    );
  }
  return { outcome: "validated_cargo_deny_bans", path, checked };
}
