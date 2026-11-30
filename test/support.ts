/** Assertion helpers that also narrow types for strict index access. */

import assert from "node:assert/strict";

/**
 * Returns `value`, failing the test when it is null or undefined.
 *
 * @param value - The value under test.
 * @param what - Name used in the failure message.
 */
export function defined<T>(value: T | null | undefined, what = "value"): T {
  if (value === null || value === undefined) throw new assert.AssertionError({ message: `${what} is missing`, actual: value });
  return value;
}

/**
 * The element at `index` (negative counts from the end), failing the test
 * when there is none.
 */
export function item<T>(items: readonly T[], index: number): T {
  return defined(items.at(index), `element ${index}`);
}
