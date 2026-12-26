/**
 * Shared interface for the local desktop and project participants. A device
 * reference is not a credential. Never return transport IDs or queued text.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { supportsReport } from "./mobile-outbox.mjs";
import { createOfferReader, isApkDigest, releaseCard, withUpgradeNote } from "./mobile-release-offer.mjs";
import { readInstallation, describeInstallation } from "./installed-release.mjs";

const digest = s => createHash("sha256").update(s).digest("hex");
const ref = s => "phone-" + digest(s).slice(0, 20);
const valid = s => typeof s === "string" && /^[a-zA-Z0-9._:@-]{1,80}$/.test(s);
const fail = (error, status = 400) => ({ ok: false, error, status });
const scope = source => source ? digest(JSON.stringify([source.workspaceDir, source.hostId, source.sessionId])) : "desktop";
const allowed = {
  devices: ["action"], queue: ["action", "deviceId", "reportId", "title", "text", "updateSha256"],
  status: ["action", "deviceId", "reportId"], cancel: ["action", "deviceId", "reportId"],
};
const safe = (r, deviceId, reportId, owner) => ({
  deviceId, reportId, status: r.status, at: r.at, expiresAt: r.expiresAt, reason: r.reason,
  queued: !!r.queued, received: !!r.received, stored: !!r.stored, notified: !!r.notified,
  displayed: !!r.displayed, opened: !!r.opened, openedAt: r.openedAt, readConfirmed: false,
  own: owner, canCancel: owner && r.status === "queued", replay: !!r.replay,
});
export function createReportDesk({ exoHome, getE2eeStream, reports, getUpgrade, nowFn = Date.now }) {
  const currentOffer = createOfferReader(exoHome);
  const attached = entry => {
    const update = releaseCard(entry?.update);
    return update ? { update } : {};
  };
  const dir = exoHome && isAbsolute(exoHome) ? join(exoHome, "tape") : "";
  const path = join(dir, "report-index.json");
  const devices = new Map(), entries = new Map();
  let unavailable = !dir;
  try {
    if (dir && existsSync(path)) {
      const st = lstatSync(path);
      if (!lstatSync(dir).isDirectory() || !st.isFile() || st.nlink !== 1 || st.size > 1024 * 1024) throw Error("not a local index");
      const data = JSON.parse(readFileSync(path, "utf8"));
      for (const d of data.devices) if (valid(d.id) && d.deviceId === ref(d.id)) devices.set(d.deviceId, d);
      for (const r of data.entries) if (valid(r.reportId) && valid(r.key) && devices.has(r.deviceId)) entries.set(r.key, r);
    }
  } catch { unavailable = true; }
  function persist() {
    if (unavailable) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw Error("invalid data folder");
    const temp = path + "." + randomUUID();
    const records = [...entries.values()].slice(-500);
    const json = JSON.stringify({ devices: [...devices.values()], entries: records });
    const fd = openSync(temp, "wx", 0o600);
    try {
      try { writeFileSync(fd, json); } finally { closeSync(fd); }
      renameSync(temp, path);
    } catch (error) {
      // Only remove the temporary file this call exclusively created.
      try { unlinkSync(temp); } catch {}
      throw error;
    }
    while (entries.size > 500) entries.delete(entries.keys().next().value);
  }
  function remember(id, version) {
    const stream = getE2eeStream?.();
    if (!valid(id) || !stream?.isPairedDevice?.(id) || unavailable) return;
    const d = stream.getStatus().devices.find(d => d.deviceId === id);
    if (!d) return;
    const deviceId = ref(id), previous = devices.get(deviceId);
    const versionName=[d.appVersion,version,previous?.appVersion].find(v=>typeof v==="string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(v));
    const row = { id, deviceId, appVersion:versionName || "", entry: d.entry || "", lastVerifiedAt: d.lastVerifiedAt || new Date(nowFn()).toISOString(),
      ...(previous?.installation?{installation:previous.installation}:{}) };
    const appVersion=row.appVersion;
    if (previous && previous.entry === row.entry && previous.appVersion === appVersion &&
        Math.abs(Date.parse(row.lastVerifiedAt) - Date.parse(previous.lastVerifiedAt)) < 30000) return;
    if (!previous && devices.size >= 128) return;
    devices.set(deviceId, row);
    try { persist(); }
    catch (error) {
      if (previous) devices.set(deviceId, previous);
      else devices.delete(deviceId);
      throw error;
    }
  }
  function recordInstallation(id,data) {
    if (unavailable || !valid(id)) return false;
    const stream=getE2eeStream?.();
    if(!stream?.isPairedDevice?.(id)) return false;
    const active=stream.getStatus().devices.find(d=>d.deviceId===id && d.connected);
    const value=readInstallation({type:"mobile.installed_package",package:data},active?.appVersion);
    if (!active || !value) return false;
    try { remember(id,active.appVersion); } catch { return false; }
    const key=ref(id), previous=devices.get(key);
    if (!previous?.lastVerifiedAt) return false;
    const observedAt=new Date(nowFn()).toISOString();
    devices.set(key,{...previous,installation:{package:value,observedAt}});
    try { persist(); return observedAt; }
    catch { devices.set(key,previous);return false; }
  }
  function note(input, result, originalId, sender = "local") {
    const r = result?.body;
    if (unavailable || !valid(input?.deviceId) || !valid(r?.reportId) || !r.status || !r.at ||
        r.reportId !== input.reportId || r.deviceId !== input.deviceId || entries.has(r.reportId)) return;
    const deviceId = ref(input.deviceId);
    if (!devices.has(deviceId)) {
      if (devices.size >= 128) return;
      devices.set(deviceId, { id: input.deviceId, deviceId, appVersion: "", entry: "", lastVerifiedAt: "" });
    }
    entries.set(r.reportId, { key: r.reportId, reportId: originalId || r.reportId, deviceId, sender, at: r.at, ...attached(input) });
    persist();
  }
  async function run(input, source = null) {
    try {
      const action = input?.action;
      if (!input || typeof input !== "object" || Array.isArray(input) || typeof action !== "string" || !Object.hasOwn(allowed, action) ||
          Object.keys(input).some(k => !allowed[action].includes(k))) return fail("请使用汇报面板指定的字段。");
      if (unavailable) return fail("本机汇报索引暂不可用。", 503);
      const [firstUpgrade,release]=action==="devices"
        ? await Promise.all([Promise.resolve(getUpgrade?.()).catch(()=>null),currentOffer()])
        : [null,null];
      const stream = getE2eeStream?.();
      const connected = stream?.getStatus?.().devices || [];
      for (const row of connected) if (row.connected) remember(row.deviceId, row.appVersion);
      const sender = scope(source);
      if (action === "devices") {
        const list = [...devices.values()].filter(d => d.lastVerifiedAt || (!source &&
          [...entries.values()].some(e => e.deviceId === d.deviceId))).map(d => {
          const active = connected.find(a => a.deviceId === d.id && a.connected && stream?.isPairedDevice?.(d.id));
          const appVersion = active ? reports.currentVersion?.(d.id) || active.appVersion || "" : d.appVersion;
          const installation=describeInstallation({stored:d.installation,
            live:active?stream?.currentInstallation?.(d.id):undefined,appVersion,connected:!!active,universal:release,first:firstUpgrade});
          return { deviceId: d.deviceId, deviceName: "ShellMind · " + d.deviceId.slice(-6),
            appVersion, installation, connected: !!active, online: !!active, entry: active?.entry || d.entry,
            lastVerifiedAt: active?.lastVerifiedAt || d.lastVerifiedAt, verified: !!d.lastVerifiedAt,
            canReport: !!active && (reports.canReport ? reports.canReport(d.id) : supportsReport(appVersion)) };
        }).sort((a,b) => Number(b.online) - Number(a.online) || b.lastVerifiedAt.localeCompare(a.lastVerifiedAt));
        const rows = [...entries.values()].reverse().filter(e => !source || e.sender === sender).slice(0, 50);
        const results = [];
        for (const e of rows) {
          const d = devices.get(e.deviceId);
          if (!d) continue;
          const status = await reports.report({ action: "status", deviceId: d.id, reportId: e.key });
          const origin = ["desktop", "local"].includes(e.sender) ? e.sender : "project";
          if (status.body.reportId === e.key) results.push({ ...safe(status.body, e.deviceId, e.reportId, e.sender === sender), ...attached(e), source: origin });
          else results.push({ deviceId: e.deviceId, reportId: e.reportId, at: e.at, status: "unconfirmed",
            own: e.sender === sender, ...attached(e), source: origin, canCancel: false });
        }
        return { ok: true, devices: list, reports: results, release, firstUpgrade: firstUpgrade || { available: false } };
      }
      const d = devices.get(input.deviceId);
      if (!d || !valid(input.reportId)) return fail("请选择已核对的手机和有效的汇报编号。");
      const key = "p-" + digest(JSON.stringify([sender, input.reportId]));
      const bound = entries.get(key);
      if (action === "queue" && !d.lastVerifiedAt) return fail("该记录只有过往投递，需等待原手机再次完成配对连接。", 409);
      if (bound && bound.deviceId !== d.deviceId) return fail("此汇报已绑定另一台设备。", 409);
      if (action !== "queue" && (!bound || bound.sender !== sender)) return fail("未找到当前来源的这条汇报。", 404);
      const args = { ...input, deviceId: d.id, reportId: key, ...(action === "queue" && source ? source : {}) };
      if (action === "queue" && Object.hasOwn(input, "updateSha256")) {
        if (!isApkDigest(input.updateSha256)) return fail("请从正式清单选取完整的更新摘要。");
        // A retry belongs to the original card, including after the release has advanced.
        // Passing a card directly is never allowed on either public input path.
        const update = bound ? releaseCard(bound.update) : await currentOffer();
        if (!update || update.sha256 !== input.updateSha256)
          return fail("更新包已变化或无法核对。请查看原编号，刷新并重新选择版本。", 409);
        const text = withUpgradeNote(input.text, update);
        if (!text) return fail("正文不能为空，带更新卡时请缩短至 5750 字内。");
        delete args.updateSha256;
        Object.assign(args, { update, text });
      } else if (action === "queue" && bound?.update) {
        return fail("原汇报带有更新卡。请按原编号查询回执。", 409);
      }
      const r = await reports.report(args);
      if (!r.body.reportId) return fail(r.body.error || "汇报状态未核实。", r.status);
      if (action === "queue") note(args, r, input.reportId, sender);
      return { ok: true, ...safe(r.body, d.deviceId, input.reportId, true), ...attached(entries.get(key)), source: source ? "project" : "desktop" };
    } catch { return fail("请先刷新汇报面板核对原编号，未确认时不要重复发信。", 503); }
  }
  return { run, remember, note, recordInstallation };
}

export function registerReportDesk(webServer, { checkLocalAccess, sendJson, readJsonBody, run }) {
  return webServer.register({ kind: "exact", path: "/api/exoskeleton/mobile/report-desk", auth: "anonymous",
    async handler(req, res) {
      const gate = checkLocalAccess?.(req);
      res.setHeader("Cache-Control", "no-store");
      if (!gate?.ok) return sendJson(res, 403, fail("仅支持电脑上的本机汇报面板。"));
      if (req.method !== "POST") return sendJson(res, 405, fail("请通过汇报面板操作。"));
      const headers = req.headers || {};
      if (!/^application\/json(?:;|\s|$)/i.test(headers["content-type"] || "")) return sendJson(res, 415, fail("需要 JSON 请求。"));
      let body;
      try {
        const protocol = req.socket?.encrypted ? "https:" : "http:";
        if ((headers.origin && headers.origin !== new URL(protocol + "//" + headers.host).origin) ||
          (headers["sec-fetch-site"] && headers["sec-fetch-site"] !== "same-origin")) return sendJson(res, 403, fail("请从本机打开。"));
        body = await readJsonBody(req);
      } catch { return sendJson(res, 400, fail("无法读取请求。")); }
      const result = await run(body);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    },
  });
}
