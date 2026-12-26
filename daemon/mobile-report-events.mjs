import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createReportOutbox } from "./mobile-outbox.mjs";

const sha = v => createHash("sha256").update(v).digest("hex");
const id = value => typeof value === "string" && /^[a-zA-Z0-9._:@-]{1,80}$/.test(value);
const directory = home => join(home, "tape", "opened-reports");

export function createReportEvents(options) {
  const { exoHome, getE2eeStream, nowFn = Date.now } = options;
  const queue = createReportOutbox(options);
  const path = (deviceId, reportId) => join(directory(exoHome), sha(deviceId + "\n" + reportId) + ".json");
  function openedAt(deviceId, reportId, receipt) {
    if (!receipt?.stored || !receipt.received || !receipt.commandId) return null;
    try {
      const file = path(deviceId, reportId);
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512) return null;
      const r = JSON.parse(readFileSync(file, "utf8"));
      return r.bound === sha(receipt.commandId) && Number.isFinite(Date.parse(r.openedAt)) ? r.openedAt : null;
    } catch { return null; }
  }
  async function report(input) {
    const r = await queue.report(input);
    if (!r.body?.stored || !id(input?.reportId) || !id(input?.deviceId)) return r;
    const at = openedAt(input.deviceId, input.reportId, r.body);
    // Opening a detail view is observable. Inferring reading or agreement is not.
    return { ...r, body: { ...r.body, opened: Boolean(at), ...(at ? { openedAt: at } : {}), readConfirmed: false } };
  }
  async function opened(deviceId, reportId) {
    if (!id(deviceId) || !id(reportId) || !getE2eeStream?.()?.isPairedDevice?.(deviceId)) return false;
    const r = await queue.report({ action: "status", deviceId, reportId });
    if (!r.body?.received || !r.body.stored || !r.body.commandId) return false;
    if (openedAt(deviceId, reportId, r.body)) return true;
    try {
      mkdirSync(directory(exoHome), { recursive: true, mode: 0o700 });
      if (!lstatSync(directory(exoHome)).isDirectory()) return false;
      const data = { bound: sha(r.body.commandId), openedAt: new Date(nowFn()).toISOString() };
      writeFileSync(path(deviceId, reportId), JSON.stringify(data), { flag: "wx", mode: 0o600 });
    } catch { /* concurrent replay is OK only when it matches */ }
    return Boolean(openedAt(deviceId, reportId, r.body));
  }
  return { report, opened, wake: queue.wake, canReport: queue.canReport, currentVersion: queue.currentVersion };
}
