/** `runPrAutomation` bound to the AsterDrive example configuration. */

import { runPrAutomation as run } from "../src/pr-automation.ts";
import type { PrAutomationResult } from "../src/pr-automation.ts";
import { config } from "./fixture-config.ts";

export const runPrAutomation = (input: Omit<Parameters<typeof run>[0], "config">): Promise<PrAutomationResult> => run({ ...input, config });
