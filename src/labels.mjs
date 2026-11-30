// Label writes that never replace the whole label list.
//
// Several entry points (PR automation, CI diagnostics, reconciliation) manage
// different labels on the same issue or pull request and can run concurrently.
// Writing a full list computed from an earlier read would drop a label another
// entry point added in between, so only the labels that differ from the
// caller's snapshot are added or removed. A label added concurrently is never
// in the snapshot and therefore never removed.

//
// `removeLast` names labels that let a later run find the issue again (the
// linked-issue wait label); they are removed after every other label, so a
// failure part-way through leaves the issue discoverable for a retry.
export async function applyLabels(client, number, snapshot, desired, { removeLast = [] } = {}) {
  const have = new Set(snapshot);
  const want = new Set(desired);
  const add = [...want].filter((label) => !have.has(label)).sort();
  const remove = [...have].filter((label) => !want.has(label))
    .sort((left, right) => Number(removeLast.includes(left)) - Number(removeLast.includes(right)) || left.localeCompare(right));
  if (add.length > 0) await client.addIssueLabels(number, add);
  for (const label of remove) await client.removeIssueLabel(number, label);
  return { add, remove };
}
