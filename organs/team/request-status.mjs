// Resolve lost responses from this session's append-only receipt records.
// A missing record is inconclusive. Looking up a receipt never calls a writer.
import { check, only, same } from "./common.mjs";

const kinds = new Map([
  ["exo.ticket-receipt.v1","ticket"], ["exo.plan-receipt.v1","blueprint"],
  ["exo.project-team.v1","coordination"], ["exo.project-finding.v1","finding"],
  ["exo.seat.v1","seat"],
]);
function receipt(event,api,latest) {
  const d = event.data, kind = kinds.get(d.protocol);
  const op = kind === "coordination" ? d.team?.action || null : kind === "finding" ? "finding" :
    kind === "seat" ? (d.action === "plan" ? "seat_plan" : d.action === "sent" ? "seat_send" : null) :
    d.operation || null;
  const details = d.result || d.team || d.finding || d;
  const fields = ["ticketId","column","deliveryVersion","ticketRef","nodeId","versionId","nodeRef",
    "currentVersionId","previewRef","questionId","planId","deliveryId","stage","testedVersion"];
  // A direction records the revision it replaced. For older receipts without
  // a basis, a later decision proves a change, but absence proves nothing.
  const directionCurrent = kind === "coordination" && op === "direction" ? event === latest :
    d.directionRef ? d.directionRef === api.directionRef :
    latest && latest.seq > event.seq ? false : undefined;
  const out = {kind,operation:op,receiptId:event.id,at:event.recordedAt,directionCurrent};
  for (const key of fields) if (typeof details[key] === "string") out[key] = details[key];
  if (typeof details.invitation?.deliveryId === "string") out.deliveryId = details.invitation.deliveryId;
  if (details.lastVerification) {
    const { id,verdict,testedVersion } = details.lastVerification;
    out.verification = {id,verdict,testedVersion};
  }
  return out;
}

export function receivedRequest(api,input) {
  only(input,["requestId","operation"]);
  const {requestId,operation} = input;
  check(["codex","antigravity","dsh"].includes(api.actor) && typeof api.sessionId === "string" &&
    !!api.sessionId.trim(),"请在原写入会话核对本人的请求号。");
  check(typeof requestId === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(requestId),"请用原请求号。");
  check(operation === undefined || typeof operation === "string" && /^[a-z_]{1,48}$/.test(operation),
    "如指定 operation 请填写原动作名。");
  const events = api.timeline.readAll();
  const latest = events.findLast(e => e.data?.protocol === "exo.project-team.v1" && e.data.team?.action === "direction");
  const matches = events.filter(e => {
    const d = e.data;
    if (e.actor !== api.actor || d?.participantSessionId !== api.sessionId ||
        !kinds.has(d.protocol) || d.requestId !== requestId) return false;
    // Seat receipts always carry the project, unlike historical plan records.
    if (d.protocol === "exo.seat.v1" || d.workspaceDir !== undefined)
      return typeof d.workspaceDir === "string" && same(api.ws,d.workspaceDir);
    return true;
  })
    .map(e=>receipt(e,api,latest))
    .filter(row=>!operation || !row.operation || row.operation === operation);
  const exact = matches.filter(row=>row.operation && (!operation || row.operation === operation));
  const confirmed = matches.length === 1 && exact.length === 1;
  const receiptState = confirmed ? "recorded" : matches.length > 1 ? "ambiguous" :
    matches.length ? "legacy" : "unknown";
  const next = confirmed ? "已找到同号操作的历史回执。请用 resume 查当前版本，不要重做。"
    : receiptState === "legacy" ? "旧回执缺少动作标记。按原工单或蓝图回读当前状态。"
    : receiptState === "ambiguous" ? "同号有多条记录，请指定 operation 并核对原工单。"
    : "尚未确认落盘。查询未发送或重复执行任何动作，请核对原工单与版本。";
  return {requestId,receiptState,confirmed,receipts:matches,historyOnly:true,next};
}
