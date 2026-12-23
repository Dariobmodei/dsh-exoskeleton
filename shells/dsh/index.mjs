/**
 * DSH L1 thin-shell bridge for the standalone Exoskeleton Core Daemon (`shells/dsh/index.mjs`).
 *
 * Thin host-specific wrapper over `shells/core-bridge.mjs` that declares DSH's 6 native
 * Cordis capabilities while preserving the full `createDshShellBridge` export contract.
 */
import { createExoskeletonShellBridge } from "../core-bridge.mjs";

export const DSH_HOST_ID = "dsh";
export const DSH_HOST_NAME = "DeepSeek Harness";

/**
 * Six native DSH L1 capabilities reported to the standalone Exoskeleton Core Daemon:
 * - ui.embedPane:       DSH native right sidebar tab (`sidebarRight` / `sidebarRightTabs`)
 * - ui.inputDock:       zero-pixel-when-idle composer dock handle (`conversation.input.dock`)
 * - hook.observeTurn:   Cordis turn/stream/job/tool hooks (`tools/*`, `agent/assistant-stream`, `jobs.events`)
 * - session.wake:       native session controller spawn/steer/wake (`sessionController`)
 * - guard.confineTools: physical tool confinement per role (`agent/created` + `tools.restrict`)
 * - guard.cuaGuard:     desktop CUA yield & conflict guard (`cua/operation-submit` + `cua-activity`)
 */
export const DSH_SHELL_CAPABILITIES = Object.freeze([
  "ui.embedPane",
  "ui.inputDock",
  "hook.observeTurn",
  "session.wake",
  "guard.confineTools",
  "guard.cuaGuard",
]);

function cleanString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

export function createDshShellBridge(options = {}) {
  return createExoskeletonShellBridge({
    ...options,
    hostId: cleanString(options.hostId) || DSH_HOST_ID,
    hostName: cleanString(options.hostName) || DSH_HOST_NAME,
    capabilities: Array.isArray(options.capabilities) ? options.capabilities : DSH_SHELL_CAPABILITIES,
  });
}
