// The mobile caller verifies pairing before invoking this helper. Only the
// selected host, exact session and mounted workspace can contribute messages.
// No host enumeration, raw events, tool details or general project timeline.
import { createHash } from "node:crypto";
import { extractMobileAttachmentsFromText } from "./ag-visible-message.mjs";
import { sessionActivity } from "./session-activity.mjs";
import { nativeHistoryPage } from "./native-history.mjs";
import { historyTracker, historyAvailability } from "./history-availability.mjs";
import { sameWorkspace } from "../core/shared-text-ws.mjs";
import { isAbsolute } from "node:path";

const hash = seed => createHash("sha256").update(JSON.stringify(seed)).digest("hex").slice(0, 28);
const validId = s => typeof s === "string" && s.length > 0 && s.length <= 120 &&
  s.trim() === s && !/[\u0000-\u001f]|^(?:ws:|strm_)/.test(s);
const absolute = s => typeof s === "string" && isAbsolute(s) && !s.includes("\0") &&
  !s.split(/[\\/]/).includes("..") && s.trim() === s;
const same = (a, b) => absolute(a) && absolute(b) && sameWorkspace(a, b);
const nonempty = s => typeof s === "string" && !!s.trim();
const fail = (reason, error, status = 409) => ({ ok: false, status, reason, error, messages: [] });
const conflicts = new Set(["source_changed","workspace_mismatch","transcript_mismatch","workspace_uncertain",
  "invalid_reference","unknown_workspace","session_workspace_mismatch","session_host_mismatch"]);

function side(d, host, sid) {
  const received = d?.targetHostId === host && (d.targetSessionId || d.deliveredToSessionId) === sid &&
    (!d.deliveredToSessionId || d.deliveredToSessionId === sid) && (!d.ackedSessionId || d.ackedSessionId === sid);
  if (received) return "received";
  if (d?.fromHost === host && d.fromSessionId === sid) return "sent";
}

const signedByRecipient = d => d.ackedAt && nonempty(d.ackEvidence) && d.ackedBy === d.targetHostId &&
  d.targetSessionId && (d.ackedSessionId || d.deliveredToSessionId) === d.targetSessionId &&
  (!d.deliveredToSessionId || d.deliveredToSessionId === d.targetSessionId);

function relayMessages(records, host, sid, add, registerMedia) {
  for (const d of records) {
    if (!validId(d.deliveryId)) continue;
    const inbound = side(d, host, sid) === "received";
    const signed = signedByRecipient(d);
    const ack = signed ? d.ackStatus === "done" ? "已报告完成" : d.ackStatus === "in_progress" ? "处理中" : "已签收" :
      d.reply ? "有返回记录" :
      d.deliveredAt ? "已送达" : "尚未确认签收";
    const from = inbound ? "外骨骼来信" : "本会话发出";
    if (nonempty(d.message)) {
      const parsed = extractMobileAttachmentsFromText(d.message);
      let bodyText = d.message;
      let publicAttachments;
      if (parsed.hadAttachmentBlock && parsed.attachments.length > 0) {
        bodyText = parsed.text || "请查看这次附上的文件";
        const mapped = [];
        for (const att of parsed.attachments) {
          if (typeof registerMedia === "function") {
            const registered = registerMedia({ sessionId: sid, ...att });
            if (registered) mapped.push(registered);
          } else {
            mapped.push({
              name: att.name,
              kind: att.kind,
              ...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
            });
          }
        }
        if (mapped.length > 0) publicAttachments = mapped;
      }
      add(d.deliveryId, "message", d.createdAt, inbound ? "user" : "assistant",
        inbound ? "user" : "final_answer", "【" + from + " · " + ack + "】\n" + bodyText, publicAttachments);
    }
    const time = d.ackUpdatedAt || d.ackedAt || d.deliveredAt || d.createdAt;
    if (nonempty(d.reply)) {
      const summary = host === "antigravity" && d.deliveryStatus === "created_live";
      add(d.deliveryId, "reply", time, inbound ? "assistant" : "user",
        !inbound ? "user" : summary ? "commentary" : "final_answer",
        (summary ? "【反重力返回的回复或摘要】\n" : "【外骨骼回信】\n") + d.reply);
    } else if (signed) {
      add(d.deliveryId, "ack", time, inbound ? "assistant" : "user", inbound ? "commentary" : "user",
        "【签收记录 · " + ack + "】\n" + d.ackEvidence);
    }
  }
}

export async function getSessionHistory(input = {}, deps = {}) {
  const { sessionId: sid, hostId: host, workspaceDir, cursor } = input;
  if (!validId(sid) || !["antigravity", "dsh"].includes(host)) {
    return fail("invalid_target", "请明确选择反重力或 DSH 的原会话。", 400);
  }
  if (cursor != null && cursor !== "" && !(typeof cursor === "string" && (/^[a-f0-9]{28}$/.test(cursor) || /^native\.\d{1,16}\.\d{1,7}\.[a-f0-9]{28}$/.test(cursor)))) {
    return fail("invalid_cursor", "页码无效，请刷新所选会话。", 400);
  }
  const dirs = Array.isArray(deps.dirs) ? deps.dirs.filter(absolute) : [];
  const matches = dirs.filter(d => same(d, workspaceDir));
  let ws = matches.length === 1 ? matches[0] : undefined;
  let unmountedDsh = false;
  let directAntigravityUnmounted = false;
  if (ws === undefined) {
    const emptyWs = workspaceDir === "" || workspaceDir == null;
    if (host === "antigravity" && (emptyWs || absolute(workspaceDir)) &&
        (deps.allowStandaloneAntigravity === true || typeof deps.isKnownAntigravitySession === "function")) {
      let known = deps.allowStandaloneAntigravity === true;
      if (!known && typeof deps.isKnownAntigravitySession === "function") {
        try { known = Boolean(await deps.isKnownAntigravitySession(sid)); } catch { known = false; }
      }
      if (known) {
        ws = emptyWs ? "" : workspaceDir;
        if (!emptyWs) directAntigravityUnmounted = true;
      }
    } else if (host === "dsh" && absolute(workspaceDir) && typeof deps.sessionRelay?.readDshHistory === "function") {
      unmountedDsh = true;
      ws = workspaceDir;
    }
  }
  if (ws === undefined) return {...fail("unknown_workspace", "无法确认该会话的挂载项目，请重新选择。"),
    historyAccess:historyAvailability("unknown_workspace")};
  const reader = host === "dsh" ? deps.sessionRelay?.readDshHistory : deps.readAgHistory;
  const selected = {hostId:host,sessionId:sid,workspaceDir:ws};
  const tracker = historyTracker(reader,selected,deps.describeHistory);
  const access=tracker.current();
  if(conflicts.has(access.state))
    return {...fail("session_mismatch",access.detail),...selected,scope:"relay",historyAccess:access};
  // A relay cursor cannot attest that the host still belongs to this project.
  // Re-check the original provider. Changing sources needs a fresh first page.
  const relayCursor=cursor && !cursor.startsWith("native.");
  const page = await nativeHistoryPage({...selected,cursor:relayCursor?undefined:cursor},async query=>{
    const packet=await tracker.read(query);
    return packet?.ok===false && conflicts.has(packet.reason)?{ok:false,reason:"session_mismatch"}:packet;
  });
  if (page) {
    if(relayCursor && page.ok)return {...fail("cursor_mismatch","原生记录现已可用，请刷新所选会话。"),
      historyAccess:historyAvailability("native",Date.now())};
    if ((unmountedDsh || directAntigravityUnmounted) && !page.ok && page.reason === "session_mismatch") {
      return {...fail("unknown_workspace", "无法确认该会话的挂载项目，请重新选择。"),
        historyAccess:historyAvailability("unknown_workspace")};
    }
    const state=page.ok ? (page.messages?.length ? "native":"no_public_text") :
      (["cursor_mismatch","session_mismatch","stale_source","invalid_target"].includes(page.reason) ? "source_changed":"unverified");
    return {...page,historyAccess:historyAvailability(state,Date.now())};
  }
  if (unmountedDsh || directAntigravityUnmounted) {
    return {...fail("unknown_workspace", "无法确认该会话的挂载项目，请重新选择。"),
      historyAccess:historyAvailability("unknown_workspace")};
  }
  const historyAccess = tracker.current();
  if (ws === "") {
    if (cursor) return fail("cursor_mismatch", "页码与该会话不符或已失效，请刷新。");
    return {
      ok: true, hostId: host, sessionId: sid, workspaceDir: "", scope: "relay", historyAccess,
      notice: "该独立会话暂未读取到公开对话记录。" + historyAccess.detail,
      messages: [],
    };
  }
  const rows = [], seen = new Set(), target = [host, sid, ws];
  let verified = new Set();
  const add = (key, part, at, role, phase, text, attachments) => {
    const id = hash([...target, key, part]);
    if (seen.has(id)) return;
    seen.add(id);
    rows.push({ id, role, phase, text, time: Date.parse(at) || 0,
      ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
      ...(part==="message" && role==="user" && verified.has(key) ? {deliveryId:key} : {}) });
  };
  let records = [];
  try {
    const all = await deps.sessionRelay?.roomLetters?.(ws);
    if (Array.isArray(all)) records = all.filter(d => same(d?.workspaceDir, ws) && side(d, host, sid));
  } catch { return fail("relay_unavailable", "暂时无法读取本项目的会话往来。", 503); }
  if (typeof input.verifiedMobileDeliveries==="function" && records.some(d=>d.mobileTurn)) {
    try {
      const confirmed=await input.verifiedMobileDeliveries();
      if (confirmed instanceof Set) verified=new Set(records.filter(d=>d.mobileTurn && d.fromHost==="shellmind" &&
        side(d,host,sid)==="received" && confirmed.has(d.deliveryId)).map(d=>d.deliveryId));
    } catch { /* History remains usable without an asserted delivery link. */ }
  }
  let conversation;
  if (host === "antigravity") {
    try { conversation = await deps.getAntigravityApi?.()?.getConversation?.(sid); } catch {}
    if (conversation && (conversation.id !== sid || (conversation.hostId && conversation.hostId !== host) ||
        (conversation.sessionId && conversation.sessionId !== sid) ||
        (conversation.workspaceDir && !same(conversation.workspaceDir, ws)))) {
      return fail("session_mismatch", "反重力返回的会话或项目与所选目标不一致，请刷新。");
    }
    // Older summaries can lack a workspace. A single letter, even addressed
    // to this session, cannot establish that the unscoped summary belongs here.
    const reciprocal=records.some(d=>validId(d.deliveryId) && side(d,host,sid)==="sent") &&
      records.some(d=>validId(d.deliveryId) && side(d,host,sid)==="received" && signedByRecipient(d));
    if ((!conversation?.workspaceDir && !reciprocal) || conversation?.hidden || conversation?.internal ||
        conversation?.private || conversation?.visible===false ||
        (conversation?.visibility!=null && !["public","visible","user"].includes(conversation.visibility)))
      conversation = undefined;
  }
  const notice = ["仅显示该原会话在所选项目的外骨骼往来，宿主未提供完整对话记录。"];
  notice.push(historyAccess.detail);
  relayMessages(records, host, sid, add, deps.registerMedia);
  // Only the relay fallback includes attributed, shared project activity.
  // Missing data never grants access to a different project's timeline.
  if (typeof deps.projectActivity==="function") {
    try {
      const events=sessionActivity(await deps.projectActivity(ws),selected);
      for(const event of events)add(event.key,"project",event.at,"assistant","commentary",event.text);
      if(events.length)notice.push("含本会话实名登记的项目工作，验收仅代表当时对应的版本。");
    } catch { notice.push("暂时无法核对本会话的项目工作记录。"); }
  }
  if (nonempty(conversation?.summary)) {
    add(sid, "summary", conversation.updateTime || conversation.updatedAt || new Date().toISOString(),
      "assistant", "commentary", "【反重力当前会话摘要，供参考】\n" + conversation.summary);
    notice.push("另附宿主摘要，摘要不能证明本次任务完成。");
  }
  if (!rows.length) notice.push("尚未找到本项目中可核对的会话往来。");
  rows.sort((a, b) => a.time - b.time);
  const end = cursor ? rows.findIndex(m => m.id === cursor) : rows.length;
  if (end < 0) return fail("cursor_mismatch", "页码与该会话不符或已失效，请刷新。");
  const messages = [];
  let bytes = 0;
  for (let i = end - 1; i >= 0 && messages.length < 24; i--) {
    const { time, ...item } = rows[i];
    const n = Buffer.byteLength(JSON.stringify(item));
    if (n + bytes > 384 * 1024) {
      if (!messages.length) return fail("message_too_large", "该条记录超过手机单页容量，请在原会话查看。", 413);
      break;
    }
    messages.unshift(item);
    bytes += n;
  }
  return { ok: true, hostId: host, sessionId: sid, workspaceDir: ws, scope: "relay", historyAccess, notice: notice.join(""), messages,
    ...(messages.length < end && messages.length ? { nextCursor: messages[0].id } : {}) };
}
