/**
 * Label writes that never replace the whole label list.
 *
 * Several entry points (PR automation, CI diagnostics, reconciliation) manage
 * different labels on the same issue or pull request and can run concurrently.
 * Writing a full list computed from an earlier read would drop a label another
 * entry point added in between, so only the labels that differ from the
 * caller's snapshot are added or removed. A label added concurrently is never
 * in the snapshot and therefore never removed.
 */

import type { IssueLabel } from "./github-types.ts";

/** The label endpoints {@link applyLabels} needs. */
export interface LabelWriter {
  /** Adds labels, keeping every other label on the item. */
  addIssueLabels(number: number, labels: string[]): Promise<unknown>;
  /** Removes one label; an already absent label is not an error. */
  removeIssueLabel(number: number, label: string): Promise<unknown>;
}

/** The writes {@link applyLabels} performed, each list sorted by name. */
export interface LabelChanges {
  add: string[];
  remove: string[];
}

/**
 * The names of issue labels, which the API returns either as label objects or
 * as plain names. A label object without a name cannot be added or removed by
 * name, so it is left out.
 */
export function labelNames(labels: readonly IssueLabel[] | undefined): string[] {
  return (labels ?? []).flatMap((label) => {
    if (typeof label === "string") return [label];
    return label.name === undefined ? [] : [label.name];
  });
}

/**
 * Moves an item's labels from `snapshot` to `desired` with incremental writes.
 *
 * @param client - Label endpoints.
 * @param number - Issue or pull request number.
 * @param snapshot - Labels as read by the caller before computing `desired`.
 * @param desired - Labels the caller wants; labels outside the snapshot that
 *   someone else added in the meantime are untouched either way.
 * @param options.removeLast - Labels that let a later run find the issue again
 *   (the linked-issue wait label); they are removed after every other label,
 *   so a failure part-way through leaves the issue discoverable for a retry.
 * @returns The labels added and removed.
 * @throws Error from the label endpoints; earlier writes are not rolled back.
 */
export async function applyLabels(
  client: LabelWriter,
  number: number,
  snapshot: Iterable<string>,
  desired: Iterable<string>,
  { removeLast = [] }: { removeLast?: readonly string[] } = {},
): Promise<LabelChanges> {
  const have = new Set(snapshot);
  const want = new Set(desired);
  const add = [...want].filter((label) => !have.has(label)).sort();
  const remove = [...have].filter((label) => !want.has(label))
    .sort((left, right) => Number(removeLast.includes(left)) - Number(removeLast.includes(right)) || left.localeCompare(right));
  if (add.length > 0) await client.addIssueLabels(number, add);
  for (const label of remove) await client.removeIssueLabel(number, label);
  return { add, remove };
}
