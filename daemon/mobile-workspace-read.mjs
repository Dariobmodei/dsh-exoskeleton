// Scope sharing to simultaneous reads only. A later request never inherits
// an earlier result, an error, or an authorization decision.
export function duringRead(read) {
  let pending;
  return () => pending ??= Promise.resolve().then(read).finally(() => { pending = undefined; });
}

// Only for display queries. Callers supply all of the scope arguments,
// never an authorization result or a previously selected session.
export function duringCatalogRead(read) {
  const pending = new Map();
  return (hostId = "", workspaceDir = "") => {
    const key = JSON.stringify([hostId, workspaceDir]);
    if (!pending.has(key)) {
      pending.set(key, Promise.resolve().then(() => read(hostId, workspaceDir)).finally(() => pending.delete(key)));
    }
    return pending.get(key);
  };
}

// A mobile status query has no need for every plugin, panel, tool schema and
// running session. Use the same board contributions as kernel.getState and
// fall back to its full snapshot on older kernels.
export function mobileWorkspaceState(kernel, workspaceDir, view = "overview") {
  if (!kernel) return null;
  const chassis = kernel.getChassis?.();
  const getters = chassis?.getStateContributions?.();
  const ticketsOnly = view === "tickets";
  const full = !ticketsOnly && view !== "status";
  if (!getters?.tickets || (!ticketsOnly && (!getters.questions || !kernel.listPendingMobileApprovals)) ||
      (full && (!getters.blueprint || !getters.previews || !chassis.timeline))) return kernel.getState?.() ?? null;
  const state = { workspaceDir };
  const keys = ticketsOnly ? ["tickets"] : full ? ["tickets","questions","blueprint","previews"] : ["tickets","questions"];
  for (const key of keys) {
    try { state[key] = getters[key](); } catch { /* Same per-contribution isolation as the kernel. */ }
  }
  if (!ticketsOnly) state.pendingApprovals = kernel.listPendingMobileApprovals(workspaceDir);
  if (full) state.timelineTail = (chassis.timeline.readView?.() ?? chassis.timeline.readAll()).slice(-40);
  return state;
}
