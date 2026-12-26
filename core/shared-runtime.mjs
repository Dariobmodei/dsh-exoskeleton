/**
 * Shared zero-dependency runtime & timer utilities (`core/shared-runtime.mjs`).
 * Ensures background polling timers call `.unref()` by default so they never pin Node shutdown.
 */

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function createUnrefInterval(fn, intervalMs) {
  if (typeof fn !== "function") {
    throw new TypeError("createUnrefInterval requires a callback function");
  }
  const delay = typeof intervalMs === "number" && Number.isFinite(intervalMs) && intervalMs >= 0
    ? intervalMs
    : 0;
  const timer = setInterval(fn, delay);
  if (typeof timer?.unref === "function") timer.unref();
  return timer;
}

export function sleep(ms, opts = {}) {
  const delay = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 0;
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delay);
    if (opts?.unref && typeof timer?.unref === "function") timer.unref();
  });
}
