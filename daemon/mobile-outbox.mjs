/** Bounded, explicitly addressed progress reports. Drain only on a verified device event. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createMobileReporter, parseReport } from "./mobile-report.mjs";
import { createOfferReader, isApkDigest, releaseCard, withUpgradeNote } from "./mobile-release-offer.mjs";

const digest = x => createHash("sha256").update(x).digest("hex");
const fail = (status, error) => ({ status, body: { ok: false, received: false, readConfirmed: false, error } });
const maxAge = 48 * 3600 * 1000;
// Match the original literal spelling below. Never resolve, inspect or mount a
// workspace supplied in a progress report. Spaces inside a name are legitimate.
function validSourceDirectory(dir) {
  return isAbsolute(dir) && dir === dir.trim() && !/[\u0000-\u001f\u007f]/.test(dir) &&
    !dir.split(/[\\/]/).some(part => part === "." || part === ".." ||
      (process.platform === "win32" && /[. ]$/.test(part)));
}
export function supportsReport(version) {
  const match = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/.exec(version || "");
  return Boolean(match && (+match[1] > 4 || (+match[1] === 4 && (+match[2] > 2 || (+match[2] === 2 && +match[3] >= 1)))));
}
export function createReportOutbox(options) {
  const { exoHome, getE2eeStream, nowFn = Date.now } = options;
  const immediate = createMobileReporter(options);
  const currentOffer = createOfferReader(exoHome);
  const root = exoHome && isAbsolute(exoHome) ? join(exoHome, "tape", "outgoing-reports") : null;
  const live = new Map(), working = new Map(), seen = new Set();
  const clock = () => new Date(nowFn()).toISOString();
  const reserved = key => existsSync(join(exoHome, "tape", "mobile-reports", key + ".json"));
  const path = key => join(root, key + ".pending");
  const files = () => root && existsSync(root) ? readdirSync(root).filter(f => /^[0-9a-f]{64}\.pending$/.test(f)) : [];
  const storageError = () => fail(503, "无法核实待送汇报，未重复发送。请查询原编号。");
  function save(key, item, first = false) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!lstatSync(root).isDirectory()) throw Error("invalid outbox");
    const target = path(key), file = first ? target : target + "." + randomUUID();
    writeFileSync(file, JSON.stringify(item), { flag: "wx", mode: 0o600 });
    if (!first) renameSync(file, target);
  }
  function close(key, row, status) {
    const { payload, ...tombstone } = row;
    const updated = { ...tombstone, status, updatedAt: clock() };
    save(key, updated);
    return updated;
  }
  function read(key) {
    if (!existsSync(path(key))) return null;
    const st = lstatSync(path(key));
    if (!lstatSync(root).isDirectory() || !st.isFile() || st.nlink !== 1 || st.size > 65536) throw Error("invalid entry");
    const row = JSON.parse(readFileSync(path(key), "utf8"));
    if (typeof row?.owner !== "string" || !Number.isFinite(row.expires)) throw Error("invalid entry");
    if (row.status === "queued") {
      if (reserved(key)) return close(key, row, "dispatched");
      if (nowFn() >= row.expires) return close(key, row, "expired");
      // Validate before sorting the queue. One broken entry must not prevent
      // the remaining phone's reports from being delivered on reconnect.
      // Legacy records sampled the clock twice for this one creation event.
      const created = Date.parse(row.at);
      if (!Number.isFinite(created) || new Date(created).toISOString() !== row.at ||
          !Number.isSafeInteger(row.expires) || Math.abs(row.expires - created - maxAge) > 1000)
        throw Error("invalid pending report timestamps");
      if (digest(row.payload.reportId) !== key || digest(JSON.stringify(row.payload)) !== row.hash) throw Error("mismatch");
    }
    return row;
  }
  const paired = deviceId => getE2eeStream?.()?.isPairedDevice?.(deviceId) === true;
  function capability(deviceId) {
    const current = live.get(deviceId);
    if (!current || !current.expires) return current;
    if (nowFn() < current.expires) return current;
    live.delete(deviceId);
  }
  function ready(deviceId) {
    return supportsReport(capability(deviceId)?.version) && paired(deviceId);
  }
  function waiting(row, reportId, deviceId, replay) {
    const queued = row.status === "queued";
    const current = capability(deviceId);
    const reason = !queued ? row.status : current && !supportsReport(current.version)
      ? "needs_update" : ready(deviceId) ? "ready" : "waiting_for_paired_device";
    return { status: queued ? 202 : 200, body: {
      ok: queued || row.status === "cancelled", reportId, deviceId, status: row.status, queued, reason,
      at: row.at, expiresAt: new Date(row.expires).toISOString(), received: false, stored: false,
      notified: false, displayed: false, readConfirmed: false, replay,
    } };
  }
  async function dispatch(key, row, deviceId) {
    if (working.has(key)) return working.get(key);
    const job = immediate({ ...row.payload, action: "send", deviceId }).then(reply => {
      if (reserved(key)) close(key, row, "dispatched");
      return reply;
    });
    working.set(key, job);
    try { return await job; } finally { working.delete(key); }
  }
  // A pending report gives one explicit destination, never a new pairing.
  // Re-validate it after reading the release, immediately before reserving the child.
  async function followup(input) {
    const fields = ["action","deviceId","priorReportId","reportId","title","text","hostId","sessionId","workspaceDir","updateSha256"];
    if (!root || !input || Array.isArray(input) || Object.keys(input).some(k => !fields.includes(k)) ||
        fields.some(k => !Object.hasOwn(input,k) || typeof input[k] !== "string" || !input[k].trim()) ||
        !["codex","antigravity"].includes(input.hostId) || !validSourceDirectory(input.workspaceDir) ||
        !isApkDigest(input.updateSha256) || input.priorReportId === input.reportId)
      return fail(400, "请明确原待送汇报、本次新编号、同一台手机、原项目和正式版本摘要。");
    const { deviceId, priorReportId, reportId, title, text, hostId, sessionId, workspaceDir, updateSha256 } = input;
    const post = { action: "queue", deviceId, reportId, title, text, hostId, sessionId, workspaceDir };
    const parsed = parseReport(post);
    if (parsed.status || parseReport({ action: "status", deviceId, reportId: priorReportId }).status)
      return fail(400, "原编号、设备、来源或汇报内容无效。");
    const priorKey = digest(priorReportId), key = digest(reportId);
    const intent = digest(JSON.stringify([priorKey, parsed.owner, parsed.hash, updateSha256]));
    const conflict = () => fail(409, "此编号已用于其他汇报，未重发。请按原编号查状态。");
    const ineligible = () => fail(409, "请核对同一来源和设备的待送原件。原件过期、撤回、已开始发送或不匹配时，请从汇报台重新确认手机。");
    function matches() {
      const parent = read(priorKey);
      if (parent?.status !== "queued" || parent.owner !== parsed.owner || working.has(priorKey)) return false;
      if (Date.parse(parent.at) > nowFn()) return false;
      const p = parent.payload;
      return parseReport({ ...p, action: "queue", deviceId }).hash === parent.hash &&
        p?.reportId === priorReportId && p.hostId === hostId && p.sessionId === sessionId &&
        p.workspaceDir === workspaceDir && !reserved(priorKey);
    }
    function checkPriorAttempt() {
      const old = read(key);
      if (!old) return reserved(key) ? conflict() : null;
      if (old.owner !== parsed.owner || old.continuation !== intent) return conflict();
      return report({ action: "status", deviceId, reportId }).then(r => ({
        ...r, body: { ...r.body, replay: true, ...(releaseCard(old.offer) ? { update: releaseCard(old.offer) } : {}) }
      }));
    }
    const previous = checkPriorAttempt();
    if (previous) return previous;
    if (!matches()) return ineligible();
    // A large APK may still be hashing when the publisher replaces the
    // manifest. Re-read the current card; unchanged bytes reuse the verifier.
    const candidate = await currentOffer();
    const update = candidate?.sha256 === updateSha256 ? await currentOffer() : null;
    const concurrent = checkPriorAttempt();
    if (concurrent) return concurrent;
    if (!update || JSON.stringify(update) !== JSON.stringify(candidate))
      return fail(409, "无法核实当前版本。请重新查看正式发布清单。");
    const body = withUpgradeNote(text,update);
    if (!body) return fail(400, "附更新说明时请把进展缩短至 5750 字。");
    if (!matches()) return ineligible();
    const result = await processReport({ ...post, text: body, update },intent);
    return result.body?.reportId === reportId ? { ...result, body: { ...result.body, update } } : result;
  }
  async function report(input) {
    try {
      return input?.action === "followup" ? await followup(input) : await processReport(input);
    } catch { return storageError(); }
  }
  async function processReport(input, continuation = "") {
    try {
      const parsed = parseReport(input);
      if (parsed.status) return parsed;
      const { reportId, owner, deviceId, action, payload, send, hash } = parsed;
      if (!root) return storageError();
      const key = digest(reportId);
      let row = read(key);
      if (row && (row.owner !== owner || (send && row.hash !== hash)))
        return fail(409, "原编号绑定了另一台设备或其他正文，未投递。");
      if (action === "cancel") {
        if (!row) return fail(404, "未找到待送汇报。");
        if (row.status === "cancelled") return waiting(row, reportId, deviceId, true);
        if (working.has(key) || row.status !== "queued") return fail(409, "已开始投递或已结束，无法撤回。");
        return waiting(close(key, row, "cancelled"), reportId, deviceId, false);
      }
      if (row?.status === "dispatched" && !reserved(key))
        return fail(409, "汇报已发起但原回执缺失，未重复发送。");
      if (row?.status === "dispatched" || (!row && reserved(key)))
        return immediate({ ...input, action: send ? "send" : "status" });
      if (row) return waiting(row, reportId, deviceId, true);
      if (action !== "queue") return immediate(input);
      row = { owner, hash, payload, status: "queued", at: clock(), expires: nowFn() + maxAge };
      if (continuation) Object.assign(row, { continuation, offer: payload.update });
      save(key, row, true);
      if (ready(deviceId)) return await dispatch(key, row, deviceId);
      return waiting(row, reportId, deviceId, false);
    } catch { return storageError(); }
  }
  async function connected(deviceId, version, source = version === undefined ? "connected" : "stream") {
    if (!root || typeof deviceId !== "string" || !deviceId) return;
    if (source === "disconnected") { live.delete(deviceId); return; }
    if (!["poll", "stream", "connected"].includes(source)) return;
    const online = paired(deviceId);
    if (!online && source !== "poll") return;
    const previous = capability(deviceId);
    // A verified older phone may poll before its authenticated WebSocket opens.
    // Keep this hint for one minute and never override the live stream's own claim.
    if (source === "connected") {
      if (previous?.source === "poll") previous.expires = 0;
    } else if (source !== "poll" || !online || previous?.source !== "stream") {
      live.set(deviceId, { version: typeof version === "string" ? version : "", source,
        expires: online ? 0 : nowFn() + 60_000 });
      if (live.size > 128) live.delete(live.keys().next().value);
    }
    if (!ready(deviceId) || seen.has(deviceId)) return;
    const owner = digest(deviceId);
    seen.add(deviceId);
    try {
      const rows = [];
      for (const filename of files()) {
        try {
          const key = filename.slice(0, 64), row = read(key);
          if (row?.owner === owner && row.status === "queued") rows.push([key, row.at]);
        } catch { /* ignore damaged record, continue independently */ }
      }
      for (const [key] of rows.sort((a, b) => a[1].localeCompare(b[1]))) {
        if (!ready(deviceId)) break;
        const row = read(key);
        if (row?.owner === owner && row.status === "queued") await dispatch(key, row, deviceId);
      }
    } finally { seen.delete(deviceId); }
  }
  function wake(deviceId, version, source) { void connected(deviceId, version, source).catch(() => {}); }
  const currentVersion = id => paired(id) ? capability(id)?.version || "" : "";
  return { report, connected, wake, currentVersion, canReport: ready };
}
