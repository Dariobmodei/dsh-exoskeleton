/** One authenticated USB project link. Never proxy a raw daemon response back to the phone. */
import http from "node:http";
import { randomUUID } from "node:crypto";

const rootPath = "/api/exoskeleton/mobile/project";
const actions = new Map([["GET " + rootPath, "info"], ["POST " + rootPath + "/send", "send"],
  ["POST " + rootPath + "/receipt", "receipt"]]);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const string = (v, max) => typeof v === "string" && v.length <= max ? v.trim() : "";
const message = raw => {
  const value = string(raw, 220);
  return value && !/(?:[\\/]|https?:|bearer|credential|token|[\r\n])/i.test(value)
    ? value : "项目请求未获确认，请在电脑上核对当前工单。";
};

async function readJson(stream, limit) {
  const parts = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    if (size > limit) throw new Error("size");
    parts.push(part);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)));
}

/** The core validates its own bearer on every call, even if the phone already saw info. */
async function pairedIdentity(root, authorization, track) {
  const response = await new Promise((resolve, reject) => {
    const request = http.request({ host: root.hostname, port: root.port, method: "GET", agent: false,
      path: "/api/exoskeleton/mobile/status", headers: { authorization, accept: "application/json" } }, resolve);
    request.on("socket", track);
    request.once("error", reject);
    request.setTimeout(4500, () => request.destroy(new Error("timeout")));
    request.end();
  });
  if (response.statusCode !== 200) {
    response.resume();
    return "";
  }
  const status = await readJson(response, 2 * 1024 * 1024);
  return status?.ok === true ? string(status.hostId, 256) : "";
}

function receipt(data) {
  const confirmed = data.readConfirmed === true;
  const completed = confirmed && data.completed === true;
  return {
    ok: true, requestId: string(data.requestId, 80), deliveryId: string(data.deliveryId, 160),
    deliveryStatus: string(data.deliveryStatus, 80), wakeState: string(data.wakeState, 60),
    readConfirmed: confirmed, ackStatus: string(data.ackStatus, 60), completed,
    ...(completed && typeof data.result === "string" && data.result.trim() ? { result: data.result.trim().slice(0, 6400) } : {}),
  };
}

function info(data, sendOnce) {
  const view = {
    ok: true, projectName: string(data.projectName, 180), ticketId: string(data.ticketId, 40),
    deliveryVersion: string(data.deliveryVersion, 180), hostName: string(data.hostName, 100),
    sessionHint: string(data.sessionHint, 80), canSend: sendOnce && data.canSend === true,
  };
  if (data.deliveryId) view.deliveryId = string(data.deliveryId, 160);
  if (data.requestId) view.requestId = string(data.requestId, 80);
  if (data.receipt?.ok === true) view.receipt = receipt(data.receipt);
  return view;
}

export function createProjectProxy({ root, project, sendOnce, stats, track, isConnected }) {
  const linkId = randomUUID();
  let first = null, pending = false;
  return async (req, res, authorization) => {
    const reply = (status, data) => {
      if (res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", connection: "close" });
      res.end(JSON.stringify(data));
    };
    const fail = (status, error) => reply(status, { ok: false, error });
    const action = actions.get(req.method + " " + req.url);
    if (!action || req.headers.origin || req.headers["transfer-encoding"]) return fail(403, "仅限当前 USB 项目。");
    const size = Number(req.headers["content-length"] || 0);
    if (action === "info" ? size !== 0 : !(size > 0 && size <= 16384)
        || !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) {
      return fail(400, "项目请求格式有误。");
    }
    let expected = "";
    try { expected = decodeURIComponent(String(req.headers["x-shellmind-computer"] || "").replace(/\+/g, " ")); } catch {}
    const hostId = await pairedIdentity(root, authorization, track).catch(() => "");
    if (!hostId || hostId !== expected) {
      stats.rejected++;
      return fail(401, "未通过所选电脑的配对校验。");
    }
    stats.verified++;
    let body = {};
    if (action !== "info") {
      if (req.headers["x-shellmind-link"] !== linkId) return fail(409, "本次连接已变更，请重新打开项目。");
      try { body = await readJson(req, 16384); }
      catch { return fail(400, "项目请求格式有误。"); }
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 2
          || typeof body.requestId !== "string" || !uuid.test(body.requestId)) return fail(400, "请求编号无效。");
      if (action === "send") {
        if (!sendOnce) return fail(403, "电脑只允许查看这项工单。");
        if (!string(body.text, 1600)) return fail(400, "请输入 1 到 1600 个字符。");
      } else if (!string(body.deliveryId, 160)) return fail(400, "缺少投递号。");
    }
    if (res.destroyed || !await isConnected() || res.destroyed) return fail(409, "USB 项目已断开。");
    if (action === "send") {
      if (pending || (first && (first.requestId !== body.requestId || first.text !== body.text))) {
        return fail(409, "一条连接只能发一封，请刷新进度或重试同一封。");
      }
      first ??= { requestId: body.requestId, text: body.text };
      pending = true;
    }
    try {
      const { status, data } = await project(action, body);
      if (status !== 200 || data?.ok !== true) {
        return fail(status >= 400 && status < 600 ? status : 502, message(data?.error));
      }
      const output = action === "info" ? info(data, sendOnce) : receipt(data);
      if (action !== "info" && (output.requestId !== body.requestId || !output.deliveryId
          || (action === "receipt" && output.deliveryId !== body.deliveryId))) {
        return fail(409, "投递回执与这封信不一致，请重新核对。");
      }
      return reply(200, { ...output, hostId, linkId });
    } catch {
      return fail(502, "暂时无法核对结果，请保留原请求号。");
    } finally {
      if (action === "send") pending = false;
    }
  };
}
