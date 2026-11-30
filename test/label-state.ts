/**
 * Fake add/remove label endpoints over a known initial state, so tests can
 * assert the final labels after incremental writes.
 */

/** One recorded label write. */
export type LabelOp = { number: number; add: string[] } | { number: number; remove: string };

/**
 * Creates label state.
 *
 * @param initial - Labels per issue or pull request number.
 * @returns Label endpoints for a fake client, the recorded writes (`ops`) and
 *   the resulting labels of an item (`final`).
 */
export function labelState(initial: Readonly<Record<number, readonly string[]>> = {}) {
  const labels = new Map(Object.entries(initial).map(([number, names]) => [Number(number), new Set(names)]));
  const ops: LabelOp[] = [];
  return {
    ops,
    final: (number: number): string[] => [...(labels.get(number) || [])],
    addIssueLabels: async (number: number, names: string[]): Promise<void> => {
      ops.push({ number, add: names });
      const current = labels.get(number) || new Set<string>();
      for (const name of names) current.add(name);
      labels.set(number, current);
    },
    removeIssueLabel: async (number: number, name: string): Promise<void> => {
      ops.push({ number, remove: name });
      labels.get(number)?.delete(name);
    },
  };
}
