/**
 * The one way this repository reads TOML: `Cargo.toml`, `Cargo.lock` and
 * `clippy.toml` all go through {@link parseToml}, backed by the vendored,
 * spec-compliant smol-toml parser (`src/vendor/smol-toml/`). Multi-line
 * strings, arrays of tables, dotted keys and inline tables are the parser's
 * job, and so is rejecting a table or key defined twice.
 */

import { parse, TomlError, type TomlTable, type TomlValue } from "./vendor/smol-toml/index.js";

export type { TomlTable, TomlValue };

/**
 * Parses a TOML document. Integers are read as `bigint` and floats as
 * `number`, so the two stay distinguishable.
 *
 * @param text - The document.
 * @param label - How errors name the file, such as `Cargo.toml`.
 * @returns The root table.
 * @throws Error naming `label`, the line and the column when the document is
 *   not valid TOML, including a table or key defined twice.
 */
export function parseToml(text: string, label: string): TomlTable {
  try {
    return parse(text, { integersAsBigInt: true });
  } catch (error) {
    if (error instanceof TomlError) {
      throw new Error(`${label} is not valid TOML at line ${error.line}, column ${error.column}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

/** True for a table (not an array, a date or a scalar). */
export function isTomlTable(value: TomlValue | undefined): value is TomlTable {
  return typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
}
