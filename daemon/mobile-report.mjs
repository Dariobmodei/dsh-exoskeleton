/** Local-only progress reports to one connected, paired ShellMind device. */
import { createHash, randomUUID } from "node:crypto";
import { releaseCard } from "./mobile-release-offer.mjs";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
const digest = s => createHash("sha256").update(s).digest("hex");
const fail = (status, error) => ({ status, body: { ok: false, received: false, readConfirmed: false, error } });
const valid = (s, max) => typeof s === "string" && s.length <= max && s.trim() && !s.includes("\0");
const identifier = x => typeof x === "string" && /^[a-zA-Z0-9._:@-]{1,80}$/.test(x);
const keys = ["action", "reportId", "deviceId", "title", "text", "hostId", "sessionId", "workspaceDir", "timeoutMs", "update"];

export function parseReport(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => !keys.includes(k))) {
    return fail(400, "仅支持进度汇报字段。");
  }
  const { action = "send", reportId, deviceId, title, text } = input;
  if (!["status", "send", "queue", "cancel"].includes(action) || !identifier(deviceId) || /^auto$/i.test(deviceId) || !identifier(reportId)) {
    return fail(400, "请明确指定已配对手机及本次汇报编号。");
  }
  const payload = { reportId, title, text };
  const send = action === "send" || action === "queue";
  if (send && (!valid(title, 120) || !valid(text, 6000))) return fail(400, "请输入 1 至 120 字标题和 1 至 6000 字进展。");
  for (const [key, limit] of [["hostId", 80], ["sessionId", 120], ["workspaceDir", 400]]) {
    if (input[key] === undefined) continue;
    if (!valid(input[key], limit)) return fail(400, "汇报来源字段无效。");
    payload[key] = input[key];
  }
  if (Object.hasOwn(input, "update")) {
    const card = releaseCard(input.update);
    if (!send || !card) return fail(400, "汇报更新信息无效。");
    payload.update = card;
  }
  const owner = digest(deviceId), hash = digest(JSON.stringify(payload));
  return { action, reportId, deviceId, payload, send, owner, hash };
}

export function createMobileReporter({ exoHome, getE2eeStream }) {
  const active = new Map();
  return async function report(input) {
    if (!exoHome || !isAbsolute(exoHome)) return fail(503, "未配置本机汇报存储，未发送。");
    const parsed = parseReport(input);
    if (parsed.status) return parsed;
    const { action, reportId, deviceId, payload, send, owner, hash } = parsed;
    if (!["status", "send"].includes(action)) return fail(400, "此入口仅支持即时汇报和查询。");
    const dir = join(exoHome, "tape", "mobile-reports");
    const file = join(dir, digest(reportId) + ".json");
    const response = (record, replay = false) => {
      const { status, acked, commandId, received, stored, displayed, notified, at } = record;
      const ok = status === "received";
      return { status: ok ? 200 : 202, body: { ok, deviceId, reportId, commandId, status, at, replay,
        acked: !!acked, received: !!received, stored: !!stored, displayed: !!displayed, notified: !!notified, readConfirmed: false,
        ...(ok ? {} : { error: status === "rejected" ? "手机未接受本次进度汇报，请核对手机版本。" :
          "尚未确认手机接收，原编号不会自动重发。" }) } };
    };
    try {
      if (existsSync(file)) {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size > 8192 || stat.nlink !== 1) return fail(409, "汇报记录不可核实，未重发。");
        const record = JSON.parse(readFileSync(file, "utf8"));
        if (record.owner !== owner || (send && record.hash !== hash)) return fail(409, "该汇报编号已绑定其他目标或内容。");
        return response(active.has(file) ? await active.get(file) : record, true);
      }
      if (!send) return fail(404, "当前设备没有对应汇报记录。");
      const stream = getE2eeStream?.();
      if (stream?.isPairedDevice?.(deviceId) !== true ||
          !stream.getStatus?.()?.devices?.some(d => d.deviceId === deviceId && d.connected === true)) {
        return fail(409, "指定手机未连接加密实时通道，未发送。");
      }
      const commandId = "report_" + randomUUID();
      const record = { owner, hash, commandId, at: new Date().toISOString(), status: "unconfirmed" };
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      const timeoutMs = Math.min(60000, Math.max(500, Number(input.timeoutMs) || 15000));
      const job = (async () => {
        let receipt;
        try {
          receipt = await stream.sendRelayCommand(deviceId, { commandType: "progress_report", commandId, payload },
            { waitForResult: true, timeoutMs });
        } catch { return record; }
        const matches = receipt?.deviceId === deviceId && receipt?.commandId === commandId;
        if (matches) record.acked = receipt.acked === true;
        if (matches && receipt.completed && receipt.ok === false) record.status = "rejected";
        const result = receipt?.result;
        if (matches && receipt.completed === true && receipt.ok === true && result?.reportId === reportId) {
          for (const key of ["received", "stored", "displayed", "notified"]) record[key] = result[key] === true;
          if (record.received && record.stored) record.status = "received";
        }
        const tmp = file + "." + randomUUID() + ".tmp";
        writeFileSync(tmp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
        renameSync(tmp, file);
        return record;
      })();
      active.set(file, job);
      try { return response(await job); } finally { active.delete(file); }
    } catch {
      return fail(503, "无法核实汇报存储状态，请查询原编号，不要改号重发。");
    }
  };
}
