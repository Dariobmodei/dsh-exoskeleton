// Project-only USB session. The transport authenticates each request with
// the existing pairing and checks the live link ID before calling this code.
// This module never accepts a route, user identity, target or path from a phone.
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute, relative } from "node:path";
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const letter = /^SD-[a-z0-9]+-[a-z0-9]+$/i;
const digest = value => createHash("sha256").update(value).digest("hex");
const check = (v, reason) => { if (!v) throw new Error(reason); };
const error = (status, error) => ({ status, data: { ok: false, error } });
const ok = fields => ({ status: 200, data: { ok: true, ...fields } });
const projectHost = "shellmind:usb";
const target = "antigravity";
const allowed = (body, keys) => body && typeof body === "object" && !Array.isArray(body) &&
  Object.keys(body).every(k => keys.includes(k)) && keys.every(k => typeof body[k] === "string");
const visible = s => typeof s === "string" && s.length <= 600 && !/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(s)
  && !/(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|root|data|storage|mnt|var|tmp)\/|file:\/\/|https?:\/\/|bearer\s|(?:password|api[_ -]?key|token)\s*[:=]|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})/i.test(s);
function signed(d, sid) {
  return d.targetHostId === target && d.targetSessionId === sid && d.ackedBy === target && d.ackedSessionId === sid &&
    (!d.deliveredToSessionId || d.deliveredToSessionId === sid) && !!d.ackedAt && !!d.ackEvidence?.trim() &&
    ["acknowledged", "in_progress", "done"].includes(d.ackStatus);
}

export async function createUsbProject({ origin, workspaceDir, ticketId, sendOnce = false }) {
  const addr = new URL(origin);
  check(addr.protocol === "http:" && addr.origin === origin && addr.hostname === "127.0.0.1" && addr.port,
    "USB 项目模式只使用本机中枢。");
  check(typeof workspaceDir === "string" && isAbsolute(workspaceDir) && !/^[\\/]{2}/.test(workspaceDir) &&
    !relative(await realpath(workspaceDir), workspaceDir) && visible(basename(workspaceDir)) &&
    /^T-\d{4,12}$/.test(ticketId) && typeof sendOnce === "boolean", "请指定实际项目目录和工单号。");
  const get = async (path, body) => {
    const res = await fetch(origin + "/api/exoskeleton/" + path, { method: body ? "POST" : "GET", redirect: "error",
      signal: AbortSignal.timeout(16000), ...(body && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    check(res.ok, "中枢未确认本次操作。");
    const data = await res.json();
    check(data?.ok === true, "没有有效回执。");
    return data;
  };
  const read = async id => {
    check(letter.test(id), "缺少原投递号。");
    const { delivery } = await get("sessions/delivery?deliveryId=" + encodeURIComponent(id));
    check(delivery?.deliveryId === id && delivery.workspaceDir === workspaceDir && delivery.targetHostId === target,
      "投递与项目不一致。");
    return delivery;
  };
  async function capture() {
    const raw = await get("organ/call", { op: "call", organId: "project-team", action: "resume",
      actor: projectHost, workspaceDir, args: { ticketId } });
    const r = raw.data;
    const t = r?.ticket, m = t?.meta, h = r?.handover;
    check(raw.action === "resume" && raw.organId === "project-team" && raw.workspaceDir === workspaceDir &&
      r?.workspaceDir === workspaceDir && t?.ticketId === ticketId && h?.ticketId === ticketId &&
      m?.executionMode === "participants" && t.integrity === "matched" && t.directionCurrent &&
      (t.column === "in-review" || (t.column === "done" && t.currentPass)) &&
      /^[a-z0-9_.-]{1,80}$/i.test(m.deliveryVersion) && m.deliveryVersion === h.deliveryVersion,
      "请选择当前材料和方向匹配、已送验的参与者工单。");
    const invitations = (h.deliveries || []).filter(d => d.ticketId === ticketId &&
      d.deliveryVersion === m.deliveryVersion && d.deliverySha256 === t.sha256 && d.readConfirmed &&
      d.targetHostId === target && d.ticketCreatedAt === m.createdAt && d.basisRef === t.basisRef);
    check(invitations.length === 1, "该版需有唯一一封由反重力原会话本人签收的邀请。");
    const d = await read(invitations[0].deliveryId);
    const sid = d.targetSessionId, link = d.ticketLink;
    check(d.fromHost === m.deliveredBy && uuid.test(sid) && signed(d, sid) && link?.ticketId === ticketId &&
      link.ticketCreatedAt === m.createdAt && link.deliverySha256 === t.sha256 && link.deliveryVersion === m.deliveryVersion &&
      link.basisRef === t.basisRef, "未确认双方与当前工单的签收关系。");
    return { sid, invitation: d.deliveryId, version: m.deliveryVersion, sha: t.sha256, basis: t.basisRef, direction: r.directionRef };
  }
  const binding = await capture();
  const info = { projectName: basename(workspaceDir), ticketId, hostName: "Antigravity", deliveryVersion: binding.version,
    sessionHint: binding.sid.slice(0, 8) + "…" + binding.sid.slice(-4) };
  let intent, sending = false;
  async function receipt() {
    const d = await read(intent.id);
    check(d.fromHost === projectHost && d.targetSessionId === binding.sid && d.artifactVersion === binding.version &&
      d.idempotencyKey === intent.key && d.messageSha256 === intent.sha && digest(d.message) === intent.sha,
      "未核实同一投递。");
    const confirmed = signed(d, binding.sid);
    const marked = confirmed && d.ackStatus === "done" && /^给手机[：: ]/.test(d.ackEvidence);
    const result = marked ? d.ackEvidence.slice(4).trim() : "";
    const share = !!result && visible(result);
    const wakeState = ["attempting","accepted","rejected","unavailable","unknown","skipped","not_requested"].includes(d.wake?.state)
      ? d.wake.state : "unknown";
    const ackStatus = confirmed ? d.ackStatus : "unacked";
    return { requestId: intent.requestId, deliveryId: d.deliveryId, wakeState, ackStatus, readConfirmed: confirmed,
      deliveryStatus: confirmed ? ackStatus : (d.pulledAt ? "injected_via_hook" : "queued_for_hook_inject"),
      completed: share, ...(share ? { result } : {}) };
  }

  return async function handle(action, body = {}) {
    if (!["info", "send", "receipt"].includes(action)) return error(403, "该操作不在本次 USB 授权内。");
    if (action === "info" && !allowed(body, [])) return error(400, "只读信息不接收参数。");
    if (action === "receipt" && !(allowed(body, ["deliveryId","requestId"]) && intent?.id &&
      body.deliveryId === intent.id && body.requestId === intent.requestId)) return error(404, "请核对本次连接的投递号。");
    if (action === "send") {
      if (!sendOnce) return error(403, "当前 USB 连接只读。");
      if (!allowed(body, ["text","requestId"]) || !uuid.test(body.requestId) ||
        !body.text.trim() || body.text.length > 1600 || body.text.includes("\0")) return error(400, "请输入 1 到 1600 字并保留请求号。");
      if (sending) return error(409, "投递中，请稍后查看回执。");
      if (intent && (intent.requestId !== body.requestId || intent.text !== body.text))
        return error(409, "该次发信额度已占用，请查原投递。");
      sending = true;
    }
    try {
      const current = await capture();
      if (JSON.stringify(current) !== JSON.stringify(binding)) return error(409, "目标或依据有变化，已停止本次连接的操作。");
      if (action === "info") return ok({ ...info, canSend: sendOnce && !intent && !sending,
        ...(intent ? { requestId: intent.requestId } : {}),
        ...(intent?.id ? { deliveryId: intent.id, receipt: await receipt() } : {}) });
      if (action === "send" && !intent?.id) {
        const message = "来自机主已配对的 ShellMind · " + ticketId + " · " + binding.version +
          "\n请只处理本项目内以下请求，勿联系其他端或操作前台。核对原件后按本信编号用 project-team.ack 签收。" +
          "完成后请用本机 exo_bus 的 ack_delivery，原 deliveryId、workspaceDir 和 messageSha256，" +
          "status=done，evidence 以“给手机 ”开头，后附 500 字以内的可分享结果。不含路径、凭据和会话号。该回复不代表工单验收。\n\n" +
          body.text.trim();
        const key = "usb-" + digest(JSON.stringify([binding.invitation, ticketId, body.requestId]));
        intent ||= { requestId: body.requestId, text: body.text, key, sha: digest(message) };
        const r = await get("sessions/send", { fromHost: projectHost, targetHostId: target, targetSessionId: binding.sid,
          workspaceDir, mode: "existing", wake: "existing", idempotencyKey: key, message, artifactVersion: binding.version });
        check(letter.test(r.deliveryId) && r.targetSessionId === binding.sid && r.targetHostId === target, "未确认投递。");
        intent.id = r.deliveryId;
      }
      return ok(await receipt());
    } catch {
      return error(409, intent ? "尚未核实原投递或工单已有变化，请查原号，不要另发。" : "项目、签收或版本未确认，未发出新任务。");
    } finally {
      if (action === "send") sending = false;
    }
  };
}
