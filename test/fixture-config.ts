/** The AsterDrive example configuration, validated once for all tests. */

import { readFileSync } from "node:fs";

import { validateConfig } from "../src/config.ts";

const source: unknown = JSON.parse(readFileSync(new URL("../examples/asterdrive.json", import.meta.url), "utf8"));

export const config = validateConfig(source);
