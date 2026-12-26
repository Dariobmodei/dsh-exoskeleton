/**
 * Minimal-privilege preload bridge for the Always-on-Top Non-Focusing Decision/Handoff Island
 * (`apps/desktop/src/decision-island-preload.mjs`).
 * Strictly enforces contextIsolation with zero Node exposure to renderer code.
 */
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("__EXO_DECISION_ISLAND__", Object.freeze({
  onState: (cb) => {
    if (typeof cb !== "function") return () => {};
    const listener = (_event, state) => {
      try {
        cb(state);
      } catch {
        // isolate renderer callback errors
      }
    };
    ipcRenderer.on("exo:island:state", listener);
    return () => {
      ipcRenderer.removeListener("exo:island:state", listener);
    };
  },
  requestState: () => ipcRenderer.invoke("exo:island:get-state"),
  chooseOption: (payload) => ipcRenderer.invoke("exo:island:choose", payload || {}),
  copyHandoffPack: (payload) => ipcRenderer.invoke("exo:island:copy-pack", payload || {}),
  openWorkspace: (payload) => ipcRenderer.invoke("exo:island:open", payload || {}),
  pushAway: (payload) => ipcRenderer.invoke("exo:island:push-away", payload || {}),
  expandFromPill: () => ipcRenderer.invoke("exo:island:expand"),
  selectIndex: (index) => ipcRenderer.invoke("exo:island:select", Number(index)),
  reportHeight: (heightPx) => ipcRenderer.send("exo:island:resize", Number(heightPx)),
}));
