// A returned chat receipt belongs to this exact prompt. DSH wait() can also
// include the following human turn, so its transcript is history, not proof.
import { randomUUID } from "node:crypto";
import { dshPublicRecord } from "./dsh-visible-history.js";
import { sameDshWorkspace as same, validDshId, dshRows, dshTarget, dshRejected,
  wantsDshSelection, checkDshFields, exactDshModel } from "./dsh-selection.js";

const mismatch = () => ({ok:false,reason:"session_mismatch",error:"原会话、项目或本条答复不匹配，请核对历史。"});
const unknown = () => ({ok:false,reason:"unconfirmed",error:"未能确认本条答复，请回读原会话，勿重复发送。"});

function directAnswer(result, sid, ws) {
  const value = typeof result === "string" ? { reply:result } : result;
  if (!value || value.event || (value.type != null && !["text","message","assistant/message"].includes(value.type))) return "";
  const original = value.message && typeof value.message === "object" ? value.message : {};
  if ([value, original].some(x => x.pending || x.queued || x.error || x.ok===false || x.accepted===false || x.partial || x.completed === false || x.summaryOnly || x.ackStatus==="in_progress" ||
      x.status != null && !["replied","completed","final"].includes(x.status) ||
      x.state != null && !["replied","completed"].includes(x.state))) return "";
  const content = value.reply ?? value.answer ?? original.content ?? original.text ?? value.content ??
    (value.completed ? value.text ?? value.output : null);
  if (!Array.isArray(content) && typeof content !== "string") return "";
  const message = { ...original, role:original.role ?? "assistant", content };
  const row = dshPublicRecord({ ...value, seq:0, type:"assistant/message", data:{message}, sessionId:sid },sid,ws,true);
  return row?.role === "assistant" && row.phase === "final_answer" ? row.text : "";
}

// Two create calls can overlap before either ID is listed. A claimed ID also
// counts as pre-existing for all concurrent callers on this same controller.
const activeCreations = new WeakMap();
function beginCreation(source,known) {
  const peers = activeCreations.get(source) || new Set();
  for (const peer of peers) if (peer.id) known.add(peer.id);
  const job = {known,id:""};
  peers.add(job);
  activeCreations.set(source,peers);
  return {
    claim(id) {
      if (!validDshId(id) || known.has(id)) return false;
      if (job.id) return job.id===id;
      job.id=id;
      for (const peer of peers) if (peer!==job) peer.known.add(id);
      return true;
    },
    close() {
      peers.delete(job);
      if (!peers.size) activeCreations.delete(source);
    },
  };
}

// The ordinary desktop route uses the same prompt-bound answer as mobile.
export async function sendDshRelayTurn(body,{controller,agents,spawn,getConfig,defaultWorkspace}) {
  const fields=checkDshFields(body);
  if (fields) return fields;
  const requested=body.sessionId || "";
  const isNew=!requested;
  const mode=body.mode || (isNew?"new":"existing");
  if (body.queueOnly || !["new","existing","auto"].includes(mode) ||
      [body.sessionId,body.mode,body.workspaceDir].some(v=>v!=null && typeof v!=="string") ||
      (mode==="new" && requested) || (mode==="existing" && isNew) ||
      requested && !validDshId(requested) || [body.targetSessionId,body.conversationId].some(s=>s!=null && s!==requested) ||
      body.workspaceDir && !same(body.workspaceDir,body.workspaceDir) ||
      !body.message?.trim?.() || typeof body.deliveryId!=="string" || !/^SD-[\w-]{1,97}$/.test(body.deliveryId))
    return dshRejected("invalid_target","请核对本次消息的编号、会话与工作区。");
  const strict=wantsDshSelection(body);
  let sid=requested, ws=body.workspaceDir, choice=body, creation, createdIdentity;
  try {
    const sc=controller();
    if (typeof sc?.prompt!=="function") return dshRejected("session_controller_unavailable","DSH 原会话入口尚未就绪。");
    if (isNew) {
      ws=ws || defaultWorkspace?.();
      if (!same(ws,ws)) return dshRejected("workspace_required","请先指定本次新建所用的项目目录。");
      const rows=dshRows(agents());
      if (!rows || typeof spawn!=="function") return dshRejected("sessions_unavailable","无法核对现有会话，未新建。");
      const known=new Set(rows.map(x=>x?.session?.id).filter(Boolean));
      creation=beginCreation(sc,known);
      let spec;
      if (strict) {
        const cfg=await getConfig?.();
        const found=exactDshModel(cfg?.availableModelGroups,body);
        if (!found.ok) return found;
        spec=choice=found.spec;
      }
      if (controller()!==sc) return dshRejected("controller_changed","当前宿主已更换，未新建。");
      const current=dshRows(agents());
      if (!current) return dshRejected("sessions_unavailable","无法核对现有会话，未新建。");
      for (const row of current) if (row?.session?.id) known.add(row.session.id);
      const guardNewSession = id => {
        if (sc!==controller() || !creation.claim(id)) return false;
        const now=dshRows(agents());
        if (!now) return false;
        if (!now.some(x=>x?.session?.id===id)) return !createdIdentity;
        const target=dshTarget({list:()=>now},id,ws,{});
        if (!target.ok || createdIdentity && createdIdentity!==target.session) return false;
        createdIdentity=target.session;
        return true;
      };
      const spawned=await spawn({roleId:"coordinator",cwd:ws,
        title:typeof body.title==="string" && body.title.trim()?body.title.trim():"跨软件来信",
        ...(strict?{model:spec,strictSelection:true,guardNewSession}:{})},sc);
      if (!creation.claim(spawned?.sessionId)) return unknown();
      sid=spawned.sessionId;
    }
    const before=dshTarget(agents(),sid,ws,choice);
    if (!before.ok || controller()!==sc || createdIdentity && createdIdentity!==before.session)
      return isNew ? dshRejected("selection_unconfirmed","已创建新会话，尚无法核实项目和选型，未投递正文。",sid) :
        !before.ok ? before : dshRejected("controller_changed","当前宿主已更换，未发送。");
    return await promptOriginal({...body,sessionId:sid,workspaceDir:before.project},sc,before,
      controller,agents,isNew,false,body.deliveryMode==="steer"?"steer":"queue");
  } catch(err) {
    if (err?.selectionFailure && err.reason!=="creation_unconfirmed")
      return dshRejected(err.reason,err.message,err.sessionId);
    return unknown();
  } finally {
    creation?.close();
  }
}

export const sendDshMobileTurn = (body, deps) => runDshTurn(body, deps, "shellmind");
export const sendDshRoomTurn = (body, deps) => runDshTurn(body, deps, "project-room");

async function runDshTurn(body, {controller,agents}, expectedSource) {
  const {sessionId:sid,workspaceDir:ws,deliveryId} = body;
  const room = expectedSource === "project-room";
  if ((room ? body.pairedMobileTurn || body.projectRoomTurn !== true : body.projectRoomTurn) ||
      body.mode !== "existing" || body.fromHost !== expectedSource || !same(ws,ws) ||
      typeof sid !== "string" || !/^[a-zA-Z0-9_.:@-]{1,120}$/.test(sid) || /^(?:ws:|strm_)/i.test(sid) ||
      typeof deliveryId !== "string" || !/^SD-[\w-]{1,97}$/.test(deliveryId)) return mismatch();
  try {
    const fields=checkDshFields(body);
    if(fields)return fields;
    const source=controller(), before=dshTarget(agents(),sid,ws,body);
    if (!before.ok && before.reason!=="session_mismatch") return before;
    if (!before.ok || typeof source?.prompt!=="function")
      return room ? {ok:false,reason:"room_session_unavailable",error:"原会话未就绪，未发送。"} : mismatch();
    return await promptOriginal(body,source,before,controller,agents,false,room,"queue");
  } catch { return unknown(); }
}

async function promptOriginal(body,source,before,controller,agents,created,room,mode) {
  const {sessionId:sid,workspaceDir:ws,deliveryId}=body;
  try {
    const requestId=randomUUID();
    const result=await source.prompt({
      requestId,sessionId:sid,mode,content:[{type:"text",text:body.message}],
      clientTimeZone:Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    },AbortSignal.timeout(Math.min(30000,Math.max(2000,Number(body.timeoutMs)||25000))));
    const after=dshTarget(agents(),sid,ws,before.spec);
    if (source!==controller() || !after.ok || after.session!==before.session) return mismatch();
    for (const item of [result,result?.message,result?.state]) {
      if (!item || typeof item !== "object") continue;
      if (item.sessionId != null && item.sessionId!==sid || item.requestId != null && item.requestId!==requestId ||
          item.deliveryId != null && item.deliveryId!==deliveryId || item.workspaceDir != null && !same(item.workspaceDir,ws) ||
          item.cwd != null && !same(item.cwd,ws) || item.hostId != null && item.hostId!=="dsh") return mismatch();
    }
    if (result===false || result?.ok === false || result?.accepted === false || result?.error) return unknown();
    const ackOnly=room && result?.ackStatus != null && !["done","replied"].includes(result.ackStatus);
    const reply=ackOnly ? "" : directAnswer(result,sid,ws);
    const ack=room && !reply && result?.requestId===requestId && result?.sessionId===sid &&
      result?.ackStatus==="acknowledged" && result.ackedSessionId===sid && result.ackedBy==="dsh" &&
      !result.pending && !result.queued && !result.partial && !result.hidden && !result.private && !result.internal &&
      result.visible!==false && !result.isPrivate && !result.isHidden && !result.isInternal &&
      result.isVisible!==false && !result.summaryOnly && !result.isSummary && !result.error &&
      (result.state==null || result.state==="acknowledged") && typeof result.ackEvidence==="string" &&
      result.ackEvidence.trim() && !result.ackEvidence.includes("\0") && result.ackEvidence.length<=600;
    const receipt = {ok:true,created,sessionId:sid,hostId:"dsh",workspaceDir:ws,deliveryId,
      ...(before.spec?{selection:{...before.spec,verified:true,scope:created?"new":"existing"}}:{})};
    if (ack) return {...receipt,state:"acknowledged",ackStatus:"acknowledged",ackedBy:"dsh",
      ackedSessionId:sid,ackEvidence:result.ackEvidence};
    return {...receipt,completed:!!reply,...(reply?{reply,state:"replied"}:{state:"delivered"})};
  } catch { return unknown(); }
}
