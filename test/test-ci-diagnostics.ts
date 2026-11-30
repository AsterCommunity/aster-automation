/** `runCiDiagnostics` bound to the AsterDrive example configuration. */

import { runCiDiagnostics as run } from "../src/ci-diagnostics.ts";
import type { CiDiagnosticsResult } from "../src/ci-diagnostics.ts";
import { config } from "./fixture-config.ts";

export const runCiDiagnostics = (input: Omit<Parameters<typeof run>[0], "config">): Promise<CiDiagnosticsResult> => run({ ...input, config });
