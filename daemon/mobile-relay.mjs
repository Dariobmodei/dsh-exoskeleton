/**
 * Bidirectional public-network command relay for PC -> Mobile control over `exo-e2ee-v1`
 * (`daemon/mobile-relay.mjs`).
 * Reliable state machine: queued -> dispatched -> acked -> completed | failed | blocked | expired | late_completed | late_failed | unknown_interrupted.
 * Pure Node ESM, zero external dependencies, strictly <= 320 LOC.
 */
import { randomUUID } from "node:crypto";
import { createReportEvents } from "./mobile-report-events.mjs";
import { createReportDesk, registerReportDesk } from "./mobile-report-desk.mjs";
import { headerValue } from "./e2ee-codec.mjs";
import { cleanStr as cleanStrShared } from "../core/shared-text-ws.mjs";

const MAX_WAIT_MS = 25_000, DEFAULT_WAIT_MS = 20_000, DEFAULT_CMD_TIMEOUT_MS = 15_000, MAX_CMD_TIMEOUT_MS = 60_000, MIN_CMD_TIMEOUT_MS = 500;
const ONLINE_TTL_MS = 90_000, MAX_PENDING_PER_DEVICE = 32, MAX_HISTORY = 80, MAX_DEVICES = 32;
const SAFE_ID_RE = /^[a-zA-Z0-9._:@-]{1,80}$/, SAFE_CMD_TYPE_RE = /^[a-zA-Z0-9._-]{1,48}$/;
const FINAL_RECEIPT_STATES = new Set(["completed", "failed", "blocked", "late_completed", "late_failed", "unknown_interrupted"]);

const cleanStr = (v, max = 160) => cleanStrShared(v, max);
const clampInt = (v, min, max, fb) => { const n = Number(v); return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fb; };
const hasRemoteProxyHdr = (req) => Boolean(headerValue(req, "x-forwarded-for") || headerValue(req, "x-real-ip") || headerValue(req, "cf-connecting-ip") || headerValue(req, "forwarded") || headerValue(req, "x-exo-via"));

export function mountMobileRelayRoutes(webServer, opts = {}) {
  if (!webServer || typeof webServer.register !== "function") throw new TypeError("mountMobileRelayRoutes requires WebServer.register()");
  const checkLocalAccess = typeof opts.checkLocalAccess === "function" ? opts.checkLocalAccess : () => ({ ok: true, status: 200, error: "" });
  const checkMobileAccess = typeof opts.checkMobileAccess === "function" ? opts.checkMobileAccess : (typeof opts.checkAccess === "function" ? opts.checkAccess : checkLocalAccess);
  const emitEvent = typeof opts.emitEvent === "function" ? opts.emitEvent : () => {};
  const touchActivity = typeof opts.touchActivity === "function" ? opts.touchActivity : () => {};
  const getE2eeStream = typeof opts.getE2eeStream === "function" ? opts.getE2eeStream : () => null;
  const nowFn = typeof opts.nowFn === "function" ? opts.nowFn : () => Date.now();
  const maxQueuePerDevice = clampInt(opts.maxQueuePerDevice, 1, 256, MAX_PENDING_PER_DEVICE);
  const { readJsonBody, sendJson } = opts;

  let disposed = false;
  const devices = new Map(), pullWaiters = new Map(), commandsById = new Map(), resultWaiters = new Map(), completedHistory = [];
  const getLiveStreamDevices = () => {
    const st = getE2eeStream?.()?.getStatus?.();
    return Array.isArray(st?.devices) ? st.devices.filter((d) => d && d.connected === true) : [];
  };
  const isDeviceOnline = (dev, now = nowFn()) => Boolean(dev && (pullWaiters.has(dev.deviceId) || (dev.lastSeenMs > 0 && (now - dev.lastSeenMs) <= ONLINE_TTL_MS)));

  function ensureDevice(deviceId, meta = {}) {
    const id = cleanStr(deviceId, 80), now = nowFn(), touched = meta.touch !== false;
    let rec = devices.get(id);
    if (!rec) {
      if (devices.size >= MAX_DEVICES) {
        const victim = [...devices.values()].filter((d) => !pullWaiters.has(d.deviceId) && d.queue.length === 0).sort((a, b) => a.lastSeenMs - b.lastSeenMs)[0];
        if (victim) devices.delete(victim.deviceId);
        else { const oldestKey = devices.keys().next().value; if (oldestKey) devices.delete(oldestKey); }
      }
      rec = { deviceId: id, deviceName: cleanStr(meta.deviceName, 80) || id, appVersion: cleanStr(meta.appVersion, 32), transport: cleanStr(meta.transport, 32) || "remote_e2ee", lastSeenMs: touched ? now : 0, lastSeenAt: touched ? new Date(now).toISOString() : "", queue: [] };
      devices.set(id, rec);
    } else if (touched) {
      rec.lastSeenMs = now; rec.lastSeenAt = new Date(now).toISOString();
      if (meta.deviceName) rec.deviceName = cleanStr(meta.deviceName, 80);
      if (meta.appVersion) rec.appVersion = cleanStr(meta.appVersion, 32);
      if (meta.transport) rec.transport = cleanStr(meta.transport, 32);
    }
    return rec;
  }

  function settleResultWaiter(commandId, receipt) { const w = resultWaiters.get(commandId); if (!w) return; resultWaiters.delete(commandId); clearTimeout(w.timer); w.resolve(receipt); }
  function removeFromQueue(dev, commandId) { if (!dev || !dev.queue.length) return; const idx = dev.queue.findIndex((c) => c.commandId === commandId); if (idx >= 0) dev.queue.splice(idx, 1); }

  const snapshotCommand = (cmd) => ({
    commandId: cmd.commandId, deviceId: cmd.deviceId, commandType: cmd.commandType, status: cmd.status,
    ok: Boolean(cmd.ok), blockedBySafetyGuard: Boolean(cmd.blockedBySafetyGuard),
    ...(cmd.result !== undefined ? { result: cmd.result } : {}), ...(cmd.error ? { error: cmd.error } : {}),
    createdAt: cmd.createdAt, ...(cmd.dispatchedAt ? { dispatchedAt: cmd.dispatchedAt } : {}), ...(cmd.ackedAt ? { ackedAt: cmd.ackedAt } : {}),
    ...(cmd.expiredAt ? { expiredAt: cmd.expiredAt } : {}), ...(cmd.lateReceivedAt ? { lateReceivedAt: cmd.lateReceivedAt, late: true } : {}),
    ...(cmd.completedAt ? { completedAt: cmd.completedAt } : {}),
  });

  function upsertHistory(cmd) {
    const entry = snapshotCommand(cmd), idx = completedHistory.findIndex((h) => h.commandId === cmd.commandId);
    if (idx >= 0) completedHistory[idx] = entry; else completedHistory.unshift(entry);
    if (completedHistory.length > MAX_HISTORY) completedHistory.length = MAX_HISTORY;
    if (commandsById.size > MAX_HISTORY * 4) {
      for (const [id, rec] of commandsById) { if (FINAL_RECEIPT_STATES.has(rec.status)) commandsById.delete(id); if (commandsById.size <= MAX_HISTORY * 2) break; }
    }
  }

  function markExpired(cmd, now = nowFn()) {
    if (cmd.status !== "queued" && cmd.status !== "dispatched" && cmd.status !== "acked") return;
    const nowIso = new Date(now).toISOString();
    removeFromQueue(devices.get(cmd.deviceId), cmd.commandId);
    cmd.status = "expired"; cmd.expiredAt = nowIso; cmd.completedAt = nowIso;
    cmd.error = cmd.dispatchedAt || cmd.ackedAt ? "等待手机执行回执超时" : "指令在等待手机拉取前已过期";
    upsertHistory(cmd);
    settleResultWaiter(cmd.commandId, { ok: false, status: "expired", delivered: Boolean(cmd.dispatchedAt || cmd.ackedAt), completed: false, timedOut: true, commandId: cmd.commandId, deviceId: cmd.deviceId, commandType: cmd.commandType, expiredAt: nowIso, error: cmd.error });
  }

  function pruneAllExpired() {
    const now = nowFn();
    for (const cmd of commandsById.values()) if ((cmd.status === "queued" || cmd.status === "dispatched" || cmd.status === "acked") && cmd.expiresAtMs <= now) markExpired(cmd, now);
    for (const dev of devices.values()) dev.queue = dev.queue.filter((c) => c.status === "queued" && c.expiresAtMs > now);
  }

  function drainPendingForDevice(dev, maxCount = 8) {
    pruneAllExpired();
    if (dev.queue.length === 0) return [];
    const batch = dev.queue.splice(0, maxCount), nowIso = new Date(nowFn()).toISOString();
    for (const cmd of batch) { cmd.status = "dispatched"; cmd.dispatchedAt = nowIso; }
    return batch.map((c) => ({ commandId: c.commandId, commandType: c.commandType, payload: c.payload, createdAt: c.createdAt }));
  }

  function resolveTargetDeviceId(rawDeviceId) {
    const clean = cleanStr(rawDeviceId, 80);
    if (clean && clean.toLowerCase() !== "auto") { if (!SAFE_ID_RE.test(clean)) throw new Error("deviceId 格式无效"); return clean; }
    const streamOnline = getLiveStreamDevices().sort((a, b) => String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || "")));
    if (streamOnline.length > 0) return streamOnline[0].deviceId;
    const now = nowFn();
    const active = [...devices.values()].filter((d) => isDeviceOnline(d, now)).sort((a, b) => Number(pullWaiters.has(b.deviceId)) - Number(pullWaiters.has(a.deviceId)) || b.lastSeenMs - a.lastSeenMs);
    if (active.length > 0) return active[0].deviceId;
    throw new Error("当前没有通过公网中转在线的手机设备，请先指定 deviceId 或确认手机已连上");
  }

  async function dispatchCommandToMobile(deviceId, command = {}, callOpts = {}) {
    if (disposed) return { ok: false, delivered: false, completed: false, error: "中转通道已关闭" };
    const targetId = resolveTargetDeviceId(deviceId);
    const commandType = cleanStr(command.commandType || command.type, 48);
    if (!commandType || !SAFE_CMD_TYPE_RE.test(commandType)) throw new Error("请提供合法的 commandType（如 status / background_task / ocr / decision_push / ping）");
    const payload = command.payload && typeof command.payload === "object" && !Array.isArray(command.payload) ? command.payload : {};
    if (commandType.toLowerCase() === "progress_report" &&
        (Object.hasOwn(payload, "update") || Object.hasOwn(payload, "updateSha256")))
      throw new Error("更新卡只能从汇报面板或原项目会话选择已核验的发布版本。");
    const timeoutMs = clampInt(callOpts.timeoutMs ?? command.timeoutMs, MIN_CMD_TIMEOUT_MS, MAX_CMD_TIMEOUT_MS, DEFAULT_CMD_TIMEOUT_MS);
    const waitForResult = Boolean(callOpts.waitForResult ?? command.waitForResult);
    pruneAllExpired();

    const stream = getE2eeStream?.();
    const liveStreamDev = stream && typeof stream.sendRelayCommand === "function" ? getLiveStreamDevices().find((d) => d.deviceId === targetId) : null;
    if (liveStreamDev) {
      const now = nowFn(), createdAt = new Date(now).toISOString(), commandId = `cmd_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      ensureDevice(targetId, { transport: "e2ee_stream", touch: true });
      const rec = { commandId, deviceId: targetId, commandType, payload, status: "dispatched", createdAt, createdMs: now, expiresAtMs: now + timeoutMs, dispatchedAt: createdAt, ackedAt: "", expiredAt: "", lateReceivedAt: "", completedAt: "", ok: false, result: undefined, error: "", blockedBySafetyGuard: false };
      commandsById.set(commandId, rec);
      emitEvent("mobile.relay.dispatched", { deviceId: targetId, commandId, commandType, status: "dispatched", transport: "e2ee_stream", deliveredImmediately: true, createdAt });
      try {
        const res = await stream.sendRelayCommand(targetId, { commandId, commandType, payload, timeoutMs }, { waitForResult, waitForAck: !waitForResult, timeoutMs, ackTimeoutMs: Math.min(timeoutMs, 3000) });
        if (res && res.delivered !== false) {
          if (res.ackedAt && !rec.ackedAt) rec.ackedAt = res.ackedAt;
          if (!waitForResult && res.acked && rec.status === "dispatched") { rec.status = "acked"; rec.ackedAt = rec.ackedAt || new Date(nowFn()).toISOString(); }
          else if (waitForResult && !FINAL_RECEIPT_STATES.has(rec.status)) {
            if (res.timedOut) { markExpired(rec, nowFn()); }
            else { rec.ok = Boolean(res.ok); rec.blockedBySafetyGuard = Boolean(res.blockedBySafetyGuard); rec.result = res.result; rec.error = cleanStr(res.error, 400); rec.status = cleanStr(res.status, 40) || (rec.ok ? "completed" : "failed"); rec.completedAt = res.completedAt || new Date(nowFn()).toISOString(); upsertHistory(rec); }
          }
          return { ...res, commandId, deviceId: targetId, commandType, status: rec.status, transport: "e2ee_stream", deliveredImmediately: true, createdAt };
        }
      } catch { /* fall through seamlessly to HTTP long-poll queue */ }
      commandsById.delete(commandId);
    }

    const dev = ensureDevice(targetId, { touch: false });
    if (dev.queue.length >= maxQueuePerDevice) {
      return { ok: false, httpStatus: 429, status: "queue_full", deviceId: targetId, queueSize: dev.queue.length, maxQueuePerDevice, error: `该设备待派发队列已满（上限 ${maxQueuePerDevice} 条），请稍后重试` };
    }
    const now = nowFn(), createdAt = new Date(now).toISOString(), commandId = `cmd_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const rec = { commandId, deviceId: targetId, commandType, payload, status: "queued", createdAt, createdMs: now, expiresAtMs: now + timeoutMs, dispatchedAt: "", ackedAt: "", expiredAt: "", lateReceivedAt: "", completedAt: "", ok: false, result: undefined, error: "", blockedBySafetyGuard: false };
    commandsById.set(commandId, rec); dev.queue.push(rec);

    let deliveredImmediately = false;
    const waiter = pullWaiters.get(targetId);
    if (waiter) { pullWaiters.delete(targetId); const batch = drainPendingForDevice(dev, 8); if (batch.length > 0) { deliveredImmediately = true; waiter.resolve(batch); } }
    emitEvent("mobile.relay.dispatched", { deviceId: targetId, commandId, commandType, status: rec.status, deliveredImmediately, createdAt });
    if (!waitForResult) return { ok: true, commandId, deviceId: targetId, commandType, status: rec.status, deliveredImmediately, createdAt };

    return new Promise((resolveWait) => {
      const timer = setTimeout(() => {
        resultWaiters.delete(commandId); markExpired(rec, nowFn());
        resolveWait({ ok: false, status: rec.status, commandId, deviceId: targetId, commandType, delivered: deliveredImmediately || Boolean(rec.dispatchedAt || rec.ackedAt), completed: false, timedOut: true, expiredAt: rec.expiredAt, elapsedMs: Math.max(0, nowFn() - now), error: rec.error || "等待手机执行回执超时" });
      }, timeoutMs);
      timer.unref?.();
      resultWaiters.set(commandId, { timer, resolve: (receipt) => resolveWait({ ...receipt, elapsedMs: Math.max(0, nowFn() - now) }) });
    });
  }

  function acknowledgeCommand(body = {}) {
    const commandId = cleanStr(body.commandId, 80);
    if (!commandId) return { status: 400, body: { ok: false, error: "缺少 commandId" } };
    const rec = commandsById.get(commandId);
    if (!rec) return { status: 404, body: { ok: false, error: `未找到对应的指令记录：${commandId}` } };
    const deviceId = cleanStr(body.deviceId, 80);
    if (deviceId && deviceId !== rec.deviceId) return { status: 403, body: { ok: false, error: "deviceId 与该指令归属设备不匹配" } };
    ensureDevice(rec.deviceId, { transport: "remote_e2ee", touch: true });
    if (rec.status === "acked" || rec.status === "expired" || FINAL_RECEIPT_STATES.has(rec.status)) {
      return { status: 200, body: { ok: true, commandId, deviceId: rec.deviceId, status: rec.status, ackedAt: rec.ackedAt || "", idempotent: true } };
    }
    removeFromQueue(devices.get(rec.deviceId), commandId);
    const ackedAt = cleanStr(body.receivedAt, 60) || new Date(nowFn()).toISOString();
    rec.status = "acked"; rec.ackedAt = ackedAt; if (!rec.dispatchedAt) rec.dispatchedAt = ackedAt;
    emitEvent("mobile.relay.acked", { deviceId: rec.deviceId, commandId, commandType: rec.commandType, ackedAt });
    return { status: 200, body: { ok: true, commandId, deviceId: rec.deviceId, status: "acked", ackedAt } };
  }

  function submitCommandResult(body = {}) {
    const commandId = cleanStr(body.commandId, 80);
    if (!commandId) return { status: 400, body: { ok: false, error: "缺少 commandId" } };
    const rec = commandsById.get(commandId);
    if (!rec) return { status: 404, body: { ok: false, error: `未找到对应的指令记录：${commandId}` } };
    const deviceId = cleanStr(body.deviceId, 80);
    if (deviceId && deviceId !== rec.deviceId) return { status: 403, body: { ok: false, error: "deviceId 与该指令归属设备不匹配" } };
    ensureDevice(rec.deviceId, { transport: "remote_e2ee", touch: true });
    if (FINAL_RECEIPT_STATES.has(rec.status)) return { status: 200, body: { ok: true, commandId, deviceId: rec.deviceId, status: rec.status, idempotent: true } };
    removeFromQueue(devices.get(rec.deviceId), commandId);
    const wasExpired = rec.status === "expired", reportedStatus = cleanStr(body.status, 40).toLowerCase();
    const blockedBySafetyGuard = body.blockedBySafetyGuard === true, isUnknownInterrupted = reportedStatus === "unknown_interrupted";
    const ok = !blockedBySafetyGuard && !isUnknownInterrupted && body.ok === true, nowIso = new Date(nowFn()).toISOString();

    rec.ok = ok; rec.blockedBySafetyGuard = blockedBySafetyGuard; rec.result = body.result;
    rec.error = cleanStr(body.error, 400) || (blockedBySafetyGuard ? "触发手机端安全/支付红线守卫，已拦截执行" : (isUnknownInterrupted ? "手机执行途中进程中断，结局未知，请人工确认" : ""));
    rec.status = isUnknownInterrupted ? "unknown_interrupted" : (blockedBySafetyGuard ? "blocked" : (wasExpired ? (ok ? "late_completed" : "late_failed") : (ok ? "completed" : "failed")));
    if (wasExpired) rec.lateReceivedAt = nowIso;
    rec.completedAt = nowIso;
    upsertHistory(rec);

    const receipt = { ok, commandId, deviceId: rec.deviceId, commandType: rec.commandType, delivered: true, completed: !isUnknownInterrupted, status: rec.status, ...(wasExpired ? { late: true, expiredAt: rec.expiredAt, lateReceivedAt: nowIso } : {}), ...(rec.result !== undefined ? { result: rec.result } : {}), ...(rec.error ? { error: rec.error } : {}), blockedBySafetyGuard, completedAt: nowIso };
    settleResultWaiter(commandId, receipt); emitEvent("mobile.relay.result", receipt);
    return { status: 200, body: { ok: true, commandId, deviceId: rec.deviceId, status: rec.status, ...(wasExpired ? { late: true, expiredAt: rec.expiredAt, lateReceivedAt: nowIso } : {}), recorded: true } };
  }

  function getStatus() {
    pruneAllExpired();
    const now = nowFn(), list = [], streamById = new Map(getLiveStreamDevices().map((d) => [d.deviceId, d]));
    let pending = 0, dispatched = 0, acked = 0, completed = 0, lateCompleted = 0, failed = 0, expired = 0, blocked = 0, unknownInterrupted = 0;
    for (const dev of devices.values()) {
      const sDev = streamById.get(dev.deviceId); streamById.delete(dev.deviceId);
      const polling = pullWaiters.has(dev.deviceId), streaming = Boolean(sDev), online = streaming || isDeviceOnline(dev, now);
      list.push({ deviceId: dev.deviceId, deviceName: dev.deviceName, ...(dev.appVersion ? { appVersion: dev.appVersion } : {}), transport: streaming ? "e2ee_stream" : dev.transport, online, polling, streaming, lastSeenAt: sDev?.lastSeenAt || dev.lastSeenAt, pendingCommands: dev.queue.length });
    }
    for (const sDev of streamById.values()) {
      list.push({ deviceId: sDev.deviceId, deviceName: sDev.deviceId, transport: "e2ee_stream", online: true, polling: false, streaming: true, lastSeenAt: sDev.lastSeenAt || "", pendingCommands: 0 });
    }
    list.sort((a, b) => Number(b.online) - Number(a.online) || String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
    for (const cmd of commandsById.values()) {
      if (cmd.status === "queued") pending += 1;
      else if (cmd.status === "dispatched") dispatched += 1;
      else if (cmd.status === "acked") acked += 1;
      else if (cmd.status === "completed") completed += 1;
      else if (cmd.status === "late_completed") { completed += 1; lateCompleted += 1; }
      else if (cmd.status === "blocked") blocked += 1;
      else if (cmd.status === "expired") { expired += 1; failed += 1; }
      else if (cmd.status === "unknown_interrupted") { unknownInterrupted += 1; failed += 1; }
      else if (cmd.status === "failed" || cmd.status === "late_failed") failed += 1;
    }
    return { ok: true, onlineCount: list.filter((d) => d.online).length, devices: list, counts: { pending, queued: pending, dispatched, acked, completed, lateCompleted, failed, expired, blocked, unknownInterrupted }, recentCompleted: completedHistory.slice(0, 20), serverTime: new Date(now).toISOString() };
  }

  const regMobilePost = (path, handlerFn) => webServer.register({
    kind: "exact", path, auth: "anonymous",
    handler: async (req, res) => {
      const g = checkMobileAccess(req); if (!g.ok) { sendJson(res, g.status, { ok: false, error: g.error }); return; }
      if ((req.method || "GET").toUpperCase() !== "POST") { res.setHeader?.("allow", "POST"); sendJson(res, 405, { ok: false, error: "仅支持 POST" }); return; }
      touchActivity();
      let body; try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
      const out = handlerFn(body); sendJson(res, out.status, out.body);
    },
  });

  const reports = createReportEvents({ exoHome: opts.exoHome, getE2eeStream, nowFn });
  const desk = createReportDesk({ exoHome: opts.exoHome, getE2eeStream, reports, nowFn, getUpgrade: opts.getFirstUpgrade });
  const reportConnected = (id, version, source) => {
    reports.wake(id, version, source);
    // A verified legacy pull may precede the authenticated stream. Surface its
    // version hint only after the same device pairs. Never infer report support.
    if (source !== "disconnected") try { desk.remember(id, reports.currentVersion?.(id) || version); } catch {}
  };
  const disposers = [
    registerReportDesk(webServer, { checkLocalAccess: opts.checkLocalAccess, sendJson, readJsonBody, run: desk.run }),
    webServer.register({
      kind: "exact", path: "/api/exoskeleton/mobile/report", auth: "anonymous",
      handler: async (req, res) => {
        if (!opts.checkLocalAccess || hasRemoteProxyHdr(req)) { sendJson(res, 403, { ok: false, error: "仅本机可发起进度汇报。" }); return; }
        const g = checkLocalAccess(req); if (!g.ok) { sendJson(res, g.status, { ok: false, error: g.error }); return; }
        if (req.method !== "POST") { res.setHeader?.("allow", "POST"); sendJson(res, 405, { ok: false, error: "仅支持 POST" }); return; }
        let body; try { body = await readJsonBody(req); } catch { sendJson(res, 400, { ok: false, error: "请输入有效汇报。" }); return; }
        if (body && Object.hasOwn(body, "update")) {
          sendJson(res, 400, { ok: false, error: "请通过汇报面板选择已核验的发布版本。" }); return;
        }
        const result = await reports.report(body);
        try { desk.note(body?.action === "followup" && result.body?.update ? { ...body, update: result.body.update } : body, result); } catch { /* index failure must not cause redelivery */ }
        sendJson(res, result.status, result.body);
      },
    }),
    webServer.register({
      kind: "exact", path: "/api/exoskeleton/mobile/relay/dispatch", auth: "anonymous",
      handler: async (req, res) => {
        if (hasRemoteProxyHdr(req)) { sendJson(res, 403, { ok: false, error: "指令下发仅限本机电脑端调用" }); return; }
        const g = checkLocalAccess(req); if (!g.ok) { sendJson(res, g.status, { ok: false, error: g.error }); return; }
        if ((req.method || "GET").toUpperCase() !== "POST") { res.setHeader?.("allow", "POST"); sendJson(res, 405, { ok: false, error: "仅支持 POST" }); return; }
        let body; try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
        try { const out = await dispatchCommandToMobile(body.deviceId, { commandType: body.commandType || body.type, payload: body.payload, timeoutMs: body.timeoutMs, waitForResult: body.waitForResult === true }); sendJson(res, out.httpStatus || 200, out); }
        catch (e) { sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) }); }
      },
    }),
    webServer.register({
      kind: "exact", path: "/api/exoskeleton/mobile/relay/pull", auth: "anonymous",
      handler: async (req, res) => {
        const g = checkMobileAccess(req); if (!g.ok) { sendJson(res, g.status, { ok: false, error: g.error }); return; }
        if ((req.method || "GET").toUpperCase() !== "GET") { res.setHeader?.("allow", "GET"); sendJson(res, 405, { ok: false, error: "仅支持 GET" }); return; }
        touchActivity();
        const u = new URL(req.url || "/", "http://127.0.0.1"), deviceId = cleanStr(u.searchParams.get("deviceId") || "", 80);
        if (!deviceId || !SAFE_ID_RE.test(deviceId)) { sendJson(res, 400, { ok: false, error: "缺少合法的 deviceId 参数" }); return; }
        const waitMs = clampInt(u.searchParams.get("waitMs"), 0, MAX_WAIT_MS, DEFAULT_WAIT_MS);
        const dev = ensureDevice(deviceId, { deviceName: u.searchParams.get("deviceName") || "", appVersion: u.searchParams.get("appVersion") || "", transport: "remote_e2ee", touch: true });
        if (req.exoAuthenticatedEnvelope === true && u.searchParams.has("appVersion"))
          reportConnected(deviceId, u.searchParams.get("appVersion"), "poll");
        const prev = pullWaiters.get(deviceId); if (prev) { pullWaiters.delete(deviceId); prev.resolve([], { replaced: true }); }
        const immediate = drainPendingForDevice(dev, 8);
        if (immediate.length > 0 || waitMs === 0 || disposed) { sendJson(res, 200, { ok: true, deviceId, commands: immediate, serverTime: new Date(nowFn()).toISOString() }); return; }
        await new Promise((done) => {
          let settled = false;
          const finish = (commands, extra = {}) => {
            if (settled) return; settled = true; clearTimeout(timer);
            if (typeof res.off === "function") res.off("close", onResClose); else if (typeof res.removeListener === "function") res.removeListener("close", onResClose);
            if (pullWaiters.get(deviceId) === waiterObj) pullWaiters.delete(deviceId);
            if (!res.writableEnded) sendJson(res, 200, { ok: true, deviceId, commands, ...extra, serverTime: new Date(nowFn()).toISOString() });
            done();
          };
          const onResClose = () => { if (settled || res.writableEnded) return; settled = true; clearTimeout(timer); if (pullWaiters.get(deviceId) === waiterObj) pullWaiters.delete(deviceId); done(); };
          const timer = setTimeout(() => finish([]), waitMs); timer.unref?.();
          const waiterObj = { resolve: finish, timer }; pullWaiters.set(deviceId, waiterObj);
          if (typeof res.on === "function") res.on("close", onResClose);
        });
      },
    }),
    regMobilePost("/api/exoskeleton/mobile/relay/ack", acknowledgeCommand),
    regMobilePost("/api/exoskeleton/mobile/relay/result", submitCommandResult),
    webServer.register({
      kind: "exact", path: "/api/exoskeleton/mobile/relay/status", auth: "anonymous",
      handler: (req, res) => {
        const g = checkMobileAccess(req); if (!g.ok) { sendJson(res, g.status, { ok: false, error: g.error }); return; }
        if ((req.method || "GET").toUpperCase() !== "GET") { res.setHeader?.("allow", "GET"); sendJson(res, 405, { ok: false, error: "仅支持 GET" }); return; }
        sendJson(res, 200, getStatus());
      },
    }),
    webServer.register({
      kind: "exact", path: "/api/exoskeleton/mobile/devices", auth: "anonymous",
      handler: (req, res) => {
        const g = checkMobileAccess(req); if (!g.ok) { sendJson(res, g.status, { ok: false, error: g.error }); return; }
        if ((req.method || "GET").toUpperCase() !== "GET") { res.setHeader?.("allow", "GET"); sendJson(res, 405, { ok: false, error: "仅支持 GET" }); return; }
        sendJson(res, 200, getStatus());
      },
    }),
  ];

  return {
    dispatchCommandToMobile, acknowledgeCommand, submitCommandResult,
    reportConnected, reportOpened: reports.opened, reportDesk: desk.run,
    recordInstallation: desk.recordInstallation,
    getCommand: (id) => { pruneAllExpired(); const rec = commandsById.get(cleanStr(id, 80)); return rec ? snapshotCommand(rec) : null; },
    getStatus,
    dispose() {
      disposed = true;
      for (const [id, w] of [...pullWaiters.entries()]) { pullWaiters.delete(id); w.resolve([], { closed: true }); }
      for (const [cmdId, w] of [...resultWaiters.entries()]) { resultWaiters.delete(cmdId); clearTimeout(w.timer); w.resolve({ ok: false, commandId: cmdId, delivered: false, completed: false, error: "中转通道已关闭" }); }
      while (disposers.length) { try { disposers.pop()?.(); } catch {} }
    },
  };
}
