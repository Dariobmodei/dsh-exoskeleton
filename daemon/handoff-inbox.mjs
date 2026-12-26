/**
 * Non-invasive cross-session handoff inbox (`daemon/handoff-inbox.mjs`).
 * Delivers discussion notes between workspaces/sessions without touching files in progress,
 * reports honest 4-state delivery receipts (delivered_live | queued_in_inbox | read | acked),
 * and guarantees idempotency so the same handoff is never delivered twice.
 * Pure Node ESM, zero external dependencies.
 */
import { createHash } from "node:crypto";
import { listedImages, readHandoffImage } from "./handoff-images.mjs";
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { atomicWriteJson } from "../core/shared-fs.mjs";
import { normalizeWorkspaceKey } from "../core/shared-text-ws.mjs";

const MAX_NOTES = 200;
const MAX_FULL_MESSAGE_CHARS = 100_000;
const sha256Hex = (s) => createHash("sha256").update(String(s || ""), "utf8").digest("hex");
const clean = (v, max = 300) => {
  const s = typeof v === "string" ? v.trim() : "";
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const normWs = (p) => {
  const s = typeof p === "string" ? p.trim() : "";
  return s ? normalizeWorkspaceKey(resolve(s)) : "";
};

function readNotesSafe(filePath) {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return Array.isArray(parsed?.notes) ? parsed.notes.filter((x) => x && typeof x === "object") : [];
  } catch {
    return [];
  }
}

export function mountHandoffInboxRoutes(webServer, opts = {}) {
  if (!webServer || typeof webServer.register !== "function") {
    throw new TypeError("mountHandoffInboxRoutes requires WebServer.register()");
  }
  const exoHome = typeof opts.exoHome === "string" && opts.exoHome.trim() ? resolve(opts.exoHome.trim()) : process.cwd();
  const inboxPath = join(exoHome, "tape", "handoff-inbox.json");
  const checkAccess = typeof opts.checkAccess === "function" ? opts.checkAccess : () => ({ ok: true, status: 200, error: "" });
  const resolveWorkspace = typeof opts.resolveWorkspace === "function" ? opts.resolveWorkspace : null;
  const tryLiveDeliver = typeof opts.tryLiveDeliver === "function" ? opts.tryLiveDeliver : null;
  const emitEvent = typeof opts.emitEvent === "function" ? opts.emitEvent : () => {};
  const { readJsonBody, sendJson } = opts;

  let notes = readNotesSafe(inboxPath);
  const save = () => {
    if (notes.length > MAX_NOTES) notes = notes.slice(-MAX_NOTES);
    atomicWriteJson(inboxPath, { schemaVersion: 1, updatedAt: new Date().toISOString(), notes });
  };

  async function sendHandoff(body = {}) {
    const rawTargetWs = clean(body.targetWorkspaceDir || body.workspaceDir, 400);
    const rawMsg = typeof body.message === "string" && body.message.trim()
      ? body.message.trim()
      : (typeof body.summary === "string" ? body.summary.trim() : "");
    if (!rawTargetWs) return { ok: false, status: 400, reason: "missing_workspace", error: "请提供目标项目目录 targetWorkspaceDir（或 workspaceDir）" };
    if (!rawMsg) return { ok: false, status: 400, reason: "missing_message", error: "请提供需要转达的交接内容 message" };
    if (rawMsg.length > MAX_FULL_MESSAGE_CHARS) {
      return {
        ok: false,
        status: 413,
        reason: "message_too_large",
        error: `交接正文长度（${rawMsg.length} 字）超出单条上限 ${MAX_FULL_MESSAGE_CHARS} 字，已拒绝而非静默截断。`,
      };
    }
    const message = rawMsg;
    const messageSha256 = sha256Hex(message);

    let targetWorkspaceDir = resolve(rawTargetWs);
    if (resolveWorkspace) {
      const wsRes = await resolveWorkspace({ workspaceDir: rawTargetWs });
      if (wsRes && wsRes.ok === false) {
        return { ok: false, status: wsRes.status || 400, reason: wsRes.reason || "invalid_workspace", error: wsRes.error || "目标工作区无效" };
      }
      if (wsRes?.workspaceDir) targetWorkspaceDir = String(wsRes.workspaceDir);
    }

    const fromHost = clean(body.fromHost || body.actor || "agent", 80) || "agent";
    const fromSessionId = clean(body.fromSessionId, 120);
    const targetSessionId = clean(body.targetSessionId, 120);
    const targetRole = clean(body.targetRole, 60);
    const artifactVersion = clean(body.artifactVersion, 80);
    const title = clean(body.title, 140) || `来自 ${fromHost} 的交接便笺`;
    const attachments = Array.isArray(body.attachments)
      ? body.attachments.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim().slice(0, 400)).slice(0, 12)
      : [];
    const intentFingerprint = sha256Hex(
      `${normWs(targetWorkspaceDir)}|${targetSessionId}|${targetRole}|${artifactVersion}|${messageSha256}`,
    );
    const idemKey = clean(body.idempotencyKey, 120)
      || (body.dedupe === true
        ? intentFingerprint.slice(0, 16)
        : "");

    if (idemKey) {
      const existing = notes.find((n) => n.idempotencyKey === idemKey);
      if (existing) {
        const existingFp = existing.intentFingerprint || sha256Hex(
          `${normWs(existing.targetWorkspaceDir)}|${clean(existing.targetSessionId, 120)}|${clean(existing.targetRole, 60)}|${clean(existing.artifactVersion, 80)}|${sha256Hex(existing.message || "")}`,
        );
        if (existingFp !== intentFingerprint) {
          return {
            ok: false,
            status: 409,
            conflict: true,
            idempotent: false,
            reason: "idempotency_key_conflict",
            idempotencyKey: idemKey,
            existingNoteId: existing.noteId,
            existingTargetSessionId: existing.targetSessionId || "",
            existingWorkspaceDir: existing.targetWorkspaceDir || "",
            note: existing,
            error: `请求编号 ${idemKey} 已绑定给其他收件目标或不同正文，拒绝复用旧回执；请更换新的请求编号再发送。`,
          };
        }
        return {
          ok: true,
          idempotent: true,
          note: existing,
          noteId: existing.noteId,
          deliveryStatus: existing.deliveryStatus,
          touchedTargetFiles: false,
          message: `该交接便笺已存在（当前状态：${existing.deliveryStatus}），返回同一回执，未重复投递。`,
        };
      }
    }

    const nowIso = new Date().toISOString();
    const noteId = `H-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const targetProject = basename(targetWorkspaceDir) || targetWorkspaceDir;
    const copyableSummary = [
      `【交接便笺 · ${title}】`,
      `发件方：${fromHost}${fromSessionId ? ` (${fromSessionId})` : ""} → 目标项目：${targetProject}`,
      message,
      ...(attachments.length > 0 ? [`参考资料（只读）：${attachments.join(" ; ")}`] : []),
    ].join("\n");

    let deliveryStatus = "queued_in_inbox";
    let liveDeliveryReason = "未启用实时直唤，已放入目标工作区交接邮筒（未改动对方任何文件）。";
    let liveDeliveryTarget = "";

    if (body.tryLiveWake !== false && tryLiveDeliver) {
      try {
        const live = await tryLiveDeliver({
          noteId,
          title,
          message,
          copyableSummary,
          targetWorkspaceDir,
          targetSessionId,
          targetRole,
          fromHost,
        });
        if (live?.delivered === true) {
          deliveryStatus = "delivered_live";
          liveDeliveryReason = clean(live.reason, 200) || "已实时送达目标在线会话。";
          liveDeliveryTarget = clean(live.hostId || live.target, 120);
        } else if (live?.reason) {
          liveDeliveryReason = clean(live.reason, 240);
        }
      } catch (err) {
        liveDeliveryReason = err instanceof Error ? err.message : "实时直唤不可用，已安全存入交接邮筒。";
      }
    }

    const note = {
      noteId,
      title,
      message,
      messageLength: message.length,
      messageSha256,
      contentVersion: 1,
      intentFingerprint,
      ...(artifactVersion ? { artifactVersion } : {}),
      copyableSummary,
      fromHost,
      ...(fromSessionId ? { fromSessionId } : {}),
      targetWorkspaceDir,
      targetProject,
      ...(targetSessionId ? { targetSessionId } : {}),
      ...(targetRole ? { targetRole } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(idemKey ? { idempotencyKey: idemKey } : {}),
      deliveryStatus,
      liveDeliveryReason,
      ...(liveDeliveryTarget ? { liveDeliveryTarget } : {}),
      touchedTargetFiles: false,
      createdAt: nowIso,
      readAt: null,
      ackedAt: null,
      ackedBy: null,
      ackedSessionId: null,
      ackReply: null,
    };
    notes.push(note);
    save();
    emitEvent(deliveryStatus === "delivered_live" ? "handoff.delivered" : "handoff.queued", {
      noteId,
      title,
      fromHost,
      targetWorkspaceDir,
      targetProject,
      deliveryStatus,
      at: nowIso,
    });
    return {
      ok: true,
      idempotent: false,
      note,
      noteId,
      deliveryStatus,
      liveDeliveryReason,
      touchedTargetFiles: false,
      copyableSummary,
      message: deliveryStatus === "delivered_live"
        ? `已实时送达 ${targetProject}（${liveDeliveryTarget || "目标会话"}），未改动对方文件。`
        : `已将交接便笺安全存入 ${targetProject} 邮筒（未改动对方文件）。${liveDeliveryReason} 收件会话下次接入读取状态时会自动呈递；如需立刻转发可使用 copyableSummary。`,
    };
  }

  function listInbox(query = {}) {
    const wsNorm = normWs(query.workspaceDir);
    const sid = clean(query.sessionId, 120);
    const includeAcked = query.includeAcked === true || query.includeAcked === "true" || query.includeAcked === "1";
    const markRead = query.markRead !== false && query.markRead !== "false";
    const nowIso = new Date().toISOString();
    let changed = false;

    const matched = notes.filter((n) => {
      if (wsNorm && normWs(n.targetWorkspaceDir) !== wsNorm) return false;
      if (n.targetSessionId && n.targetSessionId !== sid) return false;
      if (!includeAcked && n.deliveryStatus === "acked") return false;
      return true;
    });

    if (markRead) {
      for (const n of matched) {
        if (!n.readAt && n.deliveryStatus === "queued_in_inbox") {
          n.readAt = nowIso;
          n.deliveryStatus = "read";
          changed = true;
        }
      }
      if (changed) save();
    }

    const ordered = [...matched].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    return {
      ok: true,
      count: ordered.length,
      unreadCount: ordered.filter((n) => n.deliveryStatus !== "acked").length,
      notes: ordered,
    };
  }

  function ackHandoff(body = {}) {
    const noteId = clean(body.noteId || body.id, 100);
    if (!noteId) return { ok: false, status: 400, reason: "missing_note_id", error: "请提供需要签收的 noteId" };
    const target = notes.find((n) => n.noteId === noteId);
    if (!target) return { ok: false, status: 404, reason: "note_not_found", error: `未找到交接便笺：${noteId}` };
    if ((body.workspaceDir && normWs(body.workspaceDir) !== normWs(target.targetWorkspaceDir)) ||
        (target.targetSessionId && clean(body.sessionId, 120) !== target.targetSessionId)) {
      return { ok: false, status: 409, reason: "recipient_mismatch", error: "请在原收件项目和指定会话内签收便笺。" };
    }
    if (target.deliveryStatus === "acked") {
      return {
        ok: true,
        idempotent: true,
        alreadyAcked: true,
        note: target,
        message: `该便笺已于 ${target.ackedAt} 签收（${target.ackedBy || "recipient"}），无需重复处理。`,
      };
    }
    const nowIso = new Date().toISOString();
    target.deliveryStatus = "acked";
    target.readAt = target.readAt || nowIso;
    target.ackedAt = nowIso;
    target.ackedBy = clean(body.actor || body.ackedBy || "recipient", 80) || "recipient";
    target.ackedSessionId = clean(body.sessionId, 120) || null;
    target.ackReply = clean(body.reply || body.note, 500) || null;
    save();
    emitEvent("handoff.acked", {
      noteId: target.noteId,
      targetWorkspaceDir: target.targetWorkspaceDir,
      ackedBy: target.ackedBy,
      at: nowIso,
    });
    return {
      ok: true,
      idempotent: false,
      note: target,
      message: `已签收交接便笺「${target.title}」。`,
    };
  }

  const reg = (path, method, fn) => webServer.register({
    kind: "exact",
    path,
    auth: "anonymous",
    handler: async (req, res) => {
      const gate = checkAccess(req);
      if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.error }); return; }
      if ((req.method || "GET").toUpperCase() !== method) {
        res.setHeader?.("allow", method);
        sendJson(res, 405, { ok: false, error: `仅支持 ${method}` });
        return;
      }
      await fn(req, res);
    },
  });

  const disposers = [
    reg("/api/exoskeleton/bus/handoff", "POST", async (req, res) => {
      let body;
      try { body = await readJsonBody(req); } catch (err) { sendJson(res, 400, { ok: false, error: err.message }); return; }
      const r = await sendHandoff(body);
      sendJson(res, r.ok ? 200 : (r.status || 400), r);
    }),
    reg("/api/exoskeleton/bus/inbox", "GET", (req, res) => {
      const sp = new URL(req.url || "/", "http://127.0.0.1").searchParams;
      const r = listInbox({
        workspaceDir: sp.get("workspaceDir") || "",
        sessionId: sp.get("sessionId") || "",
        includeAcked: sp.get("includeAcked") || "",
        markRead: sp.get("markRead") || "false",
      });
      sendJson(res, 200, { ...r, notes: r.notes.map((note) => {
        const images = listedImages(note, exoHome);
        return images.length ? { ...note, images } : note;
      }) });
    }),
    reg("/api/exoskeleton/bus/handoff/image", "POST", async (req, res) => {
      let body;
      try { body = await readJsonBody(req); } catch { sendJson(res, 400, { ok: false, error: "图片请求格式有误" }); return; }
      const image = readHandoffImage(notes, exoHome, body);
      res.setHeader?.("cache-control", "no-store");
      sendJson(res, image.ok ? 200 : image.status, image);
    }),
    reg("/api/exoskeleton/bus/handoff/ack", "POST", async (req, res) => {
      let body;
      try { body = await readJsonBody(req); } catch (err) { sendJson(res, 400, { ok: false, error: err.message }); return; }
      const r = ackHandoff(body);
      sendJson(res, r.ok ? 200 : (r.status || 400), r);
    }),
  ];

  return {
    sendHandoff,
    listInbox,
    ackHandoff,
    getUnreadForWorkspace: (workspaceDir, sessionId = "") =>
      listInbox({ workspaceDir, sessionId, includeAcked: false, markRead: false }).notes,
    dispose() { while (disposers.length) { try { disposers.pop()?.(); } catch {} } },
  };
}
