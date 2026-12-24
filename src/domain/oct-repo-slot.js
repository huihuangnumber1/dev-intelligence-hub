// The pool owns reservations. A plan must be rechecked under its lock before use.
export function selectOctRepoSlot(slots, workspaceSlot, workItemId) {
  const bound = slots.filter(row => (row.sameTask && row.registered !== "released") || row.slot === workspaceSlot);
  const waiting = { action: "wait", slot: null };
  const clean = row => row.directory === "repository" && row.sameRepository &&
    row.changed === false && row.processesObserved === false;
  if (bound.length) {
    const [row] = bound;
    if (bound.length !== 1 || !clean(row) || (row.registered === "occupied" && !row.sameTask)) return waiting;
    return { action: row.matchingHead ? "reuse" : "verify_revision", slot: row.slot };
  }
  const free = slots.filter(row => row.registered === "released" && clean(row));
  const ready = free.find(row => row.sameTask && row.matchingHead) ?? free.find(row => row.matchingHead);
  if (ready) return { action: "reuse", slot: ready.slot };
  const empty = slots.filter(row => row.registered === "unregistered" &&
    row.directory === "empty_directory" && row.processesObserved === false);
  if (!empty.length) return free.length ? { action: "verify_revision", slot: free[0].slot } : waiting;
  // Spread simultaneous tasks across empty slots without creating a second registry.
  const key = /^work-item-([a-f0-9]{8})[a-f0-9]{56}$/.exec(workItemId)?.[1];
  return { action: "initialize", slot: empty[parseInt(key ?? "0", 16) % empty.length].slot };
}
