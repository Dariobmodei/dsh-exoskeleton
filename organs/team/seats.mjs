// Seat selection is a preview. Its only external effect goes through the
// ordinary project delivery path, which also owns wake, policy and receipts.
import { check, digest, only, same, text } from "./common.mjs";
import { checkInvite, checkRecipient, sendProjectMessage } from "./participation.mjs";
import { readTicket, ticketDetail } from "./resume.mjs";

const protocol = "exo.seat.v1";
const sign = value => digest(JSON.stringify(value));
const fields = ["targetHostId","targetSessionId","requestId","allowReply"];
const keyOf = (api,id) => "project-" + sign([api.ws,api.actor,api.sessionId,"seat-"+id]);
const lookup = (api,requestId) => api.relay.projectOriginal?.({
  workspaceDir:api.ws,actor:api.actor,sessionId:api.sessionId,idempotencyKey:keyOf(api,requestId),
});
const mine = api => api.timeline.readAll().filter(e => e.data?.protocol === protocol && e.actor === api.actor &&
  api.sessionId && e.data.participantSessionId === api.sessionId && same(api.ws,e.data.workspaceDir));

function save(api,values,label) {
  const {planId,requestId,ticketId} = values;
  const event = api.timeline.append({actor:api.actor,kind:"sync",topic:ticketId || "project-team",summary:label,
    data:{protocol,workspaceDir:api.ws,participantSessionId:api.sessionId,...values}});
  check(mine(api).some(e => e.id === event.id && e.data.planId === planId && e.data.requestId === requestId),
    "请按原计划编号查接手记录，勿重复投递。");
  api.emit?.("project-team.updated",{workspaceDir:api.ws,actor:api.actor,action:values.action,id:event.id,
    directionRef:api.directionRef});
}

function parsePlan(a) {
  only(a,[...fields,"roomId","seatId","message","ticketId","channel","threadId","requestedScope"]);
  checkInvite({targetHostId:a.targetHostId,targetSessionId:a.targetSessionId,requestId:a.requestId,
    allowReply:a.allowReply,message:a.message});
  check(a.requestId.length <= 95,"席位请求编号不能超过 95 个字符。");
  check(!a.allowReply || a.targetHostId === "antigravity","仅支持原 Codex 会话授权另一端回复一次。");
  const scope = a.requestedScope ?? [];
  check(Array.isArray(scope) && scope.length <= 40 && scope.every(s => typeof s === "string" && s.trim() &&
    s.length <= 320 && !/^([\\/]|[A-Za-z]:)/.test(s) && !s.split(/[\\/]/).some(k => !k || k === "." || k === "..")),
    "请用项目内相对路径明确分工范围。");
  return {roomId:text(a.roomId,"roomId",80),seatId:text(a.seatId,"seatId",80),
    threadId:text(a.threadId ?? "main","threadId",100),channel:text(a.channel ?? "default","channel",48).toLowerCase(),
    targetHostId:a.targetHostId,targetSessionId:a.targetSessionId,
    allowReply:a.allowReply === true,requestId:a.requestId,message:text(a.message,"message",4000),
    requestedScope:scope,...(a.ticketId ? {ticketId:text(a.ticketId,"ticketId",100)} : {})};
}

const aligned = api => api.team.confirmedSessions?.has(JSON.stringify([api.actor,api.sessionId])) === true;
const needDirection = "本项目尚未登记分工依据。已获机主授权时，本端可用 direction 记录已有决定，再按最新方向和新编号拟定。";
const needAlignment = "请先用 resume 核对当前方向，由原发起会话用 align 记录对齐后再确认投递。";
function preview(p, replay, api) {
  const {plan,planId} = p;
  const {targetHostId,targetSessionId,allowReply,requestId} = plan;
  const note = !api.team.latest ? needDirection : p.directionRef !== api.directionRef ?
    "本计划依据的方向已更新。请核对当前方向并用新编号重新拟定。" : !aligned(api) ? needAlignment :
    "核对本次席位、目标和正文。仅在授权范围内发出时另加 confirmed=true。";
  return {planId,plan,execution:"preview",dispatched:false,previewOnly:true,replay,
    directionCurrent:p.directionRef === api.directionRef,hasDirection:!!api.team.latest,aligned:aligned(api),
    next:{action:"seat_send",args:{planId,requestId,targetHostId,targetSessionId,allowReply,directionRef:p.directionRef},
      note}};
}

function verifyPlan(api,p) {
  check(p?.plan && p.planId === "seat-" + sign([api.ws,api.actor,api.sessionId,p.directionRef,p.binding,p.plan]),
    "未找到本会话可核对的完整席位预览。");
}

async function prepare(api,a,war) {
  const input = parsePlan(a);
  checkRecipient(api,input);
  const previous = mine(api).find(e=>e.data.action === "plan" && e.data.requestId === input.requestId)?.data;
  if (previous) {
    verifyPlan(api,previous);
    check(previous.inputHash === sign(input) && previous.directionRef === api.directionRef,
      "原计划编号对应另一份分工或旧方向。请先按原计划编号查收件状态。");
    const state = await seats(api,"seat_receipt",{planId:previous.planId},war);
    if (!state.dispatched) return state;
    return {...state,plan:previous.plan,previewOnly:false,
      next:{action:"seat_receipt",args:{planId:previous.planId,deliveryId:state.deliveryId},
        note:"已有投递。请按原号核对签收与工单进度。"}};
  }
  check(!lookup(api,input.requestId),"该请求编号已有投递，请先查原投递号。");
  const plan = {...input};
  if (input.ticketId) {
    const t = await ticketDetail(api,api.kernel.getState(),input.ticketId);
    Object.assign(plan,{ticketRef:t.ticketRef,ticketCreatedAt:t.meta.createdAt,deliveryVersion:t.meta.deliveryVersion || null});
  }
  api.assertCurrent();
  const binding = war.prepareSeat({...plan,workspaceDir:api.ws});
  const planId = "seat-" + sign([api.ws,api.actor,api.sessionId,api.directionRef,binding,plan]);
  const record = {action:"plan",planId,binding,plan,inputHash:sign(input),requestId:plan.requestId,
    ticketId:plan.ticketId,directionRef:api.directionRef};
  save(api,record,"席位分工预览 · " + plan.seatId + " · 未发信");
  return preview(record,false,api);
}

function checkOriginal(api,p,d) {
  const a = p.plan;
  // Only grandfather a pre-marker original if the sender's durable sent
  // record explicitly ties that exact delivery to this plan.
  const linked = d?.seatPlanId ? d.seatPlanId === p.planId :
    d?.deliveryId && mine(api).some(({data:r}) => r.action === "sent" && r.planId === p.planId &&
      r.requestId === a.requestId && r.deliveryId === d.deliveryId);
  check(linked,"该编号已有其他来信，未确认本次席位投递。请核对原件，勿重复发信。");
  check(d && d.deliveryId && d.fromHost === api.actor && d.fromSessionId === api.sessionId &&
    d.targetHostId === a.targetHostId && d.targetSessionId === a.targetSessionId && same(api.ws,d.workspaceDir) &&
    d.message === a.message && d.messageSha256 === digest(a.message) &&
    (d.allowReply === true) === a.allowReply && d.idempotencyKey === keyOf(api,a.requestId),
    "投递原件与本项目、双方会话或正文不一致，未认定已发送。");
}

async function describe(api,p,d,replay) {
  checkOriginal(api,p,d);
  const a = p.plan;
  const readConfirmed = !!(d.ackEvidence?.trim() && ["acknowledged","in_progress","done"].includes(d.ackStatus) &&
    d.ackedBy === a.targetHostId && d.ackedSessionId === a.targetSessionId &&
    (!d.deliveredToSessionId || d.deliveredToSessionId === a.targetSessionId) &&
    Number.isFinite(Date.parse(d.createdAt)) && Date.parse(d.ackedAt) >= Date.parse(d.createdAt));
  const result = {planId:p.planId,seatId:a.seatId,roomId:a.roomId,requestId:a.requestId,
    targetHostId:a.targetHostId,targetSessionId:a.targetSessionId,execution:"project_delivery",
    transport:"project_delivery",dispatched:true,deliveryId:d.deliveryId,deliveryStatus:d.deliveryStatus,
    createdAt:d.createdAt,wake:d.wake,readConfirmed,receiptConfirmed:readConfirmed,
    ackedAt:readConfirmed ? d.ackedAt : null,
    workStatus:!readConfirmed ? "awaiting_read" : d.ackStatus === "done" ? "reported_done" :
      d.ackStatus === "in_progress" ? "in_progress" : "read",
    directionCurrent:api.directionRef === p.directionRef,replay,
    ...(d.replyDeliveryId ? {replyDeliveryId:d.replyDeliveryId} : {})};
  if (a.ticketId) {
    result.ticket = {ticketId:a.ticketId,verified:false,currentPass:false};
    try {
      const t = await readTicket(api,api.kernel.getState(),a.ticketId);
      if (t.meta.createdAt === a.ticketCreatedAt) {
        const version = t.meta.deliveryVersion || null;
        result.ticket = {ticketId:t.ticketId,verified:true,column:t.column,version,currentPass:t.currentPass,
          sameVersion:!!a.deliveryVersion && version === a.deliveryVersion,integrity:t.integrity,
          directionCurrent:t.directionCurrent};
      }
    } catch { /* An unavailable ticket never changes the delivery evidence. */ }
  }
  return result;
}

export function seatPointers(api) {
  if (!api.sessionId) return [];
  const rows = mine(api);
  return rows.filter(e=>e.data.action === "plan").slice(-6).reverse().map(e=>{
    const {planId,requestId,plan,ticketId,directionRef} = e.data;
    const sent = rows.find(r=>r.data.planId === planId && r.data.action === "sent");
    const saved = !sent && api.relay?.projectOriginal ? lookup(api,requestId) : null;
    return {planId,requestId,seatId:plan.seatId,roomId:plan.roomId,targetHostId:plan.targetHostId,ticketId,
      directionCurrent:api.directionRef === directionRef,
      deliveryId:sent?.data.deliveryId || (saved?.seatPlanId === planId ? saved.deliveryId : undefined),check:"seat_receipt"};
  });
}

export async function seats(api,action,args,war) {
  check(api.sessionId && ["codex","antigravity"].includes(api.actor) && war?.prepareSeat && api.relay?.projectOriginal,
    "请从双端原会话使用已接通的作战室。");
  if (action === "seat_plan") return prepare(api,args,war);
  const sending = action === "seat_send";
  only(args,sending ? ["planId","confirmed",...fields] : ["planId","deliveryId"]);
  const rows = mine(api);
  const requested = args.deliveryId === undefined ? null : text(args.deliveryId,"deliveryId",100);
  const byId = requested && rows.find(e=>e.data.action === "sent" && e.data.deliveryId === requested)?.data;
  const recovered = requested && !byId && api.relay.projectOriginal({
    workspaceDir:api.ws,actor:api.actor,sessionId:api.sessionId,deliveryId:requested,
  });
  const planId = text(args.planId ?? byId?.planId ?? recovered?.seatPlanId,"planId",80);
  const p = rows.find(e=>e.data.action === "plan" && e.data.planId === planId)?.data;
  verifyPlan(api,p);
  const a = p.plan;
  const prior = rows.find(e=>e.data.action === "sent" && e.data.planId === planId)?.data;
  if (sending) {
    check(args.confirmed === true && args.requestId === a.requestId && args.targetSessionId === a.targetSessionId &&
      args.targetHostId === a.targetHostId && (args.allowReply ?? false) === a.allowReply,
      "仅可由拟定端明确确认原计划、原请求号与原收件人。普通事件不发送。");
    check(p.directionRef === api.directionRef,"方向已改变，请先核对席位及分工。");
  }
  const original = lookup(api,a.requestId);
  if (prior || requested) {
    check(original?.deliveryId && (!prior || prior.deliveryId === original.deliveryId) &&
      (!requested || (requested === original.deliveryId && (byId?.planId ?? recovered?.seatPlanId) === planId)),
      "原投递号缺失或不一致，请按原始编号查收。禁止再次发送。");
  }
  if (!sending && !original) return preview(p,true,api);
  if (!sending) return describe(api,p,original,true);
  api.assertCurrent();
  if (!original) {
    check(api.team.latest,needDirection);
    check(aligned(api),needAlignment);
    const dispatch = {requestId:"seat-"+a.requestId,targetHostId:a.targetHostId,targetSessionId:a.targetSessionId,
      message:a.message,allowReply:a.allowReply};
    if (a.ticketId) {
      const current = await ticketDetail(api,api.kernel.getState(),a.ticketId);
      check(current.ticketRef === a.ticketRef,"工单已更新。请按现状重新核对席位与分工。");
    }
    api.assertCurrent();
    const scoped = {...api,relay:{sendProject:body=>api.relay.sendProject(body,null,planId)}};
    await war.deliverSeat({...a,workspaceDir:api.ws,senderId:api.actor + "-" + api.sessionId,planId},p.binding,
      () => sendProjectMessage(scoped,dispatch));
  }
  const saved = original || lookup(api,a.requestId);
  checkOriginal(api,p,saved);
  if (!prior) save(api,{action:"sent",planId,requestId:a.requestId,ticketId:a.ticketId,deliveryId:saved.deliveryId,
    directionRef:p.directionRef},"席位已投递 · " + a.seatId + " · " + saved.deliveryId + " · 签收另查");
  return describe(api,p,saved,!!original);
}
