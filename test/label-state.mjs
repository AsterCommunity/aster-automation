// Fake add/remove label endpoints over a known initial state, so tests can
// assert the final labels after incremental writes.
export function labelState(initial = {}) {
  const labels = new Map(Object.entries(initial).map(([number, names]) => [Number(number), new Set(names)]));
  const ops = [];
  return {
    ops,
    final: (number) => [...(labels.get(number) || [])],
    addIssueLabels: async (number, names) => {
      ops.push({ number, add: names });
      const current = labels.get(number) || new Set();
      for (const name of names) current.add(name);
      labels.set(number, current);
    },
    removeIssueLabel: async (number, name) => {
      ops.push({ number, remove: name });
      labels.get(number)?.delete(name);
    },
  };
}
