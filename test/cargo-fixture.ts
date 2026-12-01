/**
 * Minimal Cargo workspaces for the test-only feature guard. Registry crates
 * come from a vendored directory source that replaces crates.io, so Cargo
 * resolves them offline and records them in Cargo.lock with a registry
 * source, exactly as a product locks AsterForge crates.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A crate published to the vendored registry. */
export interface RegistryCrate {
  name: string;
  version: string;
  /** `[features]` table, such as `{ "database-container-tests": ["test-support"], "test-support": [] }`. */
  features: Readonly<Record<string, readonly string[]>>;
}

/** A workspace member. */
export interface Member {
  /** Directory relative to the workspace root; also the package name. */
  name: string;
  /** Manifest text after `[package]`, such as `[dependencies]` tables. */
  manifest?: string;
}

/** The fake `aster_forge_db` with the features the contract lists. */
export function forgeDb(version: string): RegistryCrate {
  return { name: "aster_forge_db", version, features: { default: [], "database-container-tests": ["test-support"], "test-support": [], other: [] } };
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function featuresTable(features: RegistryCrate["features"]): string {
  return Object.entries(features).map(([name, implied]) => `${JSON.stringify(name)} = ${JSON.stringify(implied)}`).join("\n");
}

/**
 * Writes a workspace into a new temporary directory and locks it.
 *
 * @param options.members - Workspace members.
 * @param options.registry - Crates of the vendored registry.
 * @param options.workspace - Text of the `[workspace]` table after `members`;
 *   defaults to `resolver = "3"`.
 * @returns The workspace root.
 */
export async function cargoWorkspace({ members, registry = [], workspace = "resolver = \"3\"" }: {
  members: readonly Member[];
  registry?: readonly RegistryCrate[];
  workspace?: string;
}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "aster-automation-cargo-"));
  write(root, ".cargo/config.toml", "[source.crates-io]\nreplace-with = \"vendored\"\n\n[source.vendored]\ndirectory = \"vendor\"\n");
  mkdirSync(join(root, "vendor"), { recursive: true });
  for (const crate of registry) {
    const directory = `vendor/${crate.name}-${crate.version}`;
    write(root, `${directory}/Cargo.toml`, `[package]\nname = "${crate.name}"\nversion = "${crate.version}"\nedition = "2021"\n\n[features]\n${featuresTable(crate.features)}\n`);
    write(root, `${directory}/src/lib.rs`, "");
    // A directory source verifies no file checksums when `files` is empty;
    // `package` becomes the checksum in Cargo.lock.
    write(root, `${directory}/.cargo-checksum.json`, JSON.stringify({ files: {}, package: "0".repeat(64) }));
  }
  write(root, "Cargo.toml", `[workspace]\nmembers = ${JSON.stringify(members.map((member) => member.name))}\n${workspace}\n`);
  for (const member of members) {
    write(root, `${member.name}/Cargo.toml`, `[package]\nname = "${member.name}"\nversion = "0.1.0"\nedition = "2024"\n\n${member.manifest ?? ""}\n`);
    write(root, `${member.name}/src/lib.rs`, "");
  }
  execFileSync("cargo", ["generate-lockfile", "--offline", "--quiet"], { cwd: root, stdio: ["ignore", "ignore", "pipe"] });
  return root;
}
