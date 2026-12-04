/**
 * Dependency-free reader for the parts of a Cargo manifest the contracts
 * check: the `key = value` pairs of each `[table]`.
 *
 * It reads one line at a time. A pair is a bare or dotted key followed by a
 * single-line value whose trailing comment is removed (the values the checks
 * read never contain `#`). Every other non-blank, non-comment line, such as
 * the continuation of a multi-line array or string, is recorded as
 * unreadable, so a check that needs every line of a table can reject what it
 * cannot interpret instead of guessing. `[[array]]` tables are skipped.
 */

/** One `key = value` pair. */
export interface ManifestEntry {
  /** The value text, trailing comment removed. */
  value: string;
  /** 1-based line number. */
  line: number;
}

/** One `[table]` of a manifest. */
export interface ManifestTable {
  /** 1-based line of the header; 0 for the root table before the first header. */
  line: number;
  /** Pairs by key, dotted keys as written (`edition.workspace`). */
  entries: Map<string, ManifestEntry>;
  /** 1-based lines inside the table that are neither a pair, blank nor a comment. */
  unreadable: number[];
}

/**
 * Reads every `[table]` of a manifest. The root table, before the first
 * header, is named `""`. Header names are normalized by trimming the space
 * around each dot (`[ workspace . lints ]` is `workspace.lints`); quoted
 * segments are kept as written.
 *
 * @param manifest - Cargo.toml text.
 * @param label - How errors name the manifest; defaults to `Cargo.toml`.
 * @returns Tables by name, in file order.
 * @throws Error naming the lines when a table or a key of a table is defined
 *   twice, which TOML forbids.
 */
export function readManifestTables(manifest: string, label = "Cargo.toml"): Map<string, ManifestTable> {
  const tables = new Map<string, ManifestTable>([["", { line: 0, entries: new Map(), unreadable: [] }]]);
  let current: ManifestTable | undefined = tables.get("");
  let currentName = "";
  for (const [index, raw] of manifest.split(/\r?\n/).entries()) {
    const line = raw.trim();
    const number = index + 1;
    if (line === "" || line.startsWith("#")) continue;
    // `[[bin]]` and other arrays of tables are not read.
    if (line.startsWith("[[")) {
      current = undefined;
      continue;
    }
    const header = /^\[\s*([^[\]]+?)\s*\]\s*(#.*)?$/.exec(line);
    if (header) {
      currentName = (header[1] ?? "").split(".").map((segment) => segment.trim()).join(".");
      const known = tables.get(currentName);
      if (known) throw new Error(`${label} defines [${currentName}] twice (lines ${known.line} and ${number})`);
      current = { line: number, entries: new Map(), unreadable: [] };
      tables.set(currentName, current);
      continue;
    }
    if (!current) continue;
    const pair = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
    if (!pair) {
      current.unreadable.push(number);
      continue;
    }
    const key = pair[1] ?? "";
    const known = current.entries.get(key);
    const where = currentName === "" ? "the root table" : `[${currentName}]`;
    if (known) throw new Error(`${label} ${where} defines ${key} twice (lines ${known.line} and ${number})`);
    current.entries.set(key, { value: (pair[2] ?? "").replace(/\s*#.*$/, ""), line: number });
  }
  return tables;
}

/**
 * The content of a single-line basic or literal string value without
 * escapes, such as `"2"` or `'deny'`.
 *
 * @returns The string, or undefined for any other value.
 */
export function manifestString(value: string | undefined): string | undefined {
  return /^(["'])([^"'\\]*)\1$/.exec(value ?? "")?.[2];
}
