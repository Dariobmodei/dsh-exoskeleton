import {isAbsolute} from "node:path";
// Finite, public status vocabulary. Do not surface hook payloads or local paths.
const statuses = Object.freeze({
  unobserved:"尚未收到能归到本会话的记录来源。原窗口下一次自然运行后可刷新。",
  heartbeat_only:"已收到本会话的活动信号，宿主还没有提供可核对的记录来源。可在原项目继续工作后刷新。",
  transcript_missing:"原会话已运行，宿主这次没有提供对话记录位置。仍可查阅外骨骼往来。",
  transcript_mismatch:"宿主提供的记录与所选原会话不一致，已暂停读取。请在原窗口继续工作后刷新。",
  workspace_uncertain:"原会话的项目归属暂时无法唯一确认。请核对所选项目和原会话。",
  disabled:"此中枢未开启宿主记录读取。",
  index_unavailable:"暂时无法核实本机记录索引，未打开会话内容。",
  unknown_workspace:"该项目尚未挂载，请先确认原工作区。",
  invalid_reference:"宿主提供的记录标识不一致，请核对原会话与工作区。",
  workspace_mismatch:"工作区和会话记录不匹配，请重选原项目。",
  source_changed:"原会话的来源已变化，暂停展示，避免混入其他项目。",
  registered:"原会话来源已登记，等待本次读取确认。",
  waiting:"原会话来源已登记，暂时没有可用记录，稍后可以刷新。",
  no_public_text:"原会话当前可读范围内没有可展示的公开文字。",
  partial_source:"当前读取范围未取得完整的公开文字，稍后可以刷新。",
  dsh_declared:"DSH 已声明读取能力。选中原会话后才能确认有无可见文字。",
  dsh_unavailable:"DSH 暂未返回此会话的原生记录，请确认原窗口已加载支持记录的插件。",
  dsh_unsupported:"当前 DSH 窗口尚未声明原生记录能力，原窗口重新加载新版壳后可刷新。",
  dsh_ambiguous:"连接了多个 DSH 记录来源，未自动挑选。",
  unverified:"暂时无法核实原会话记录，稍后可以刷新。",
  native:"已读取所选原会话的公开文字。"
});

export function historyAvailability(state, at) {
  const code = typeof state === "string" && Object.hasOwn(statuses,state) ? state : "unverified";
  return {state:code,detail:statuses[code],
    ...(Number.isSafeInteger(at) && at>0 && at<=8640000000000000 ? {observedAt:new Date(at).toISOString()} : {})};
}

// Metadata has no authority to assert a successful content read. Derive all
// public wording locally rather than relaying arbitrary objects from a host.
export function metadataAvailability(value) {
  const at=typeof value?.observedAt==="string" ? Date.parse(value.observedAt) : NaN;
  const saved=Number.isSafeInteger(at) && new Date(at).toISOString()===value.observedAt ? at : undefined;
  return historyAvailability(value?.state==="native" ? "unverified" : value?.state,saved);
}

// Track the observation made by this read only. No cross-tab status cache.
export function historyTracker(reader, target, initial) {
  let last = null;
  if (typeof initial === "function") {
    try { last=metadataAvailability(initial(target)); }
    catch { last=historyAvailability("unverified"); }
  }
  const fallback = () => historyAvailability(target.hostId === "dsh" ? "dsh_unavailable" : "unobserved");
  return {
    async read(args) {
      if (typeof reader !== "function") return null;
      if (target.hostId==="dsh" && last && last.state!=="dsh_declared" && last.state!=="native") return null;
      let packet;
      try { packet = await reader(args); }
      catch (e) { last=historyAvailability("unverified"); throw e; }
      if (!packet) {
        if (last?.state==="registered") last=historyAvailability("waiting");
        else if (last?.state==="dsh_declared") last=historyAvailability("dsh_unavailable");
      } else if (packet.ok === true) {
        last=historyAvailability(packet.rows?.length ? "native" : packet.skipped ? "partial_source" : "no_public_text",Date.now());
      } else if (["session_mismatch","invalid_target","stale_source"].includes(packet.reason)) {
        last=historyAvailability("source_changed");
      }
      return packet;
    },
    current() { return last || fallback(); }
  };
}

export function describeDshHistory(shells) {
  const live=(shells||[]).filter(s=>s?.hostId==="dsh" && s.connected!==false);
  const declared=live.filter(s=>Array.isArray(s.provides) &&
    s.provides.some(p=>p?.id==="session.history" && p.endpoint));
  return historyAvailability(declared.length>1?"dsh_ambiguous":declared.length?"dsh_declared":
    live.length?"dsh_unsupported":"dsh_unavailable");
}

export function validHistoryTarget(target) {
  if (!target || typeof target!=="object" || Array.isArray(target) ||
      Object.keys(target).sort().join(" ")!=="hostId sessionId workspaceDir" ||
      !["dsh","antigravity"].includes(target.hostId)) return false;
  const {sessionId,workspaceDir}=target;
  return typeof sessionId==="string" && /^[a-zA-Z0-9_.:@-]{1,120}$/.test(sessionId) &&
    !/^(?:ws:|strm_)/i.test(sessionId) &&
    typeof workspaceDir==="string" && workspaceDir.length<=4096 && isAbsolute(workspaceDir) &&
    workspaceDir===workspaceDir.trim() && !/[\x00-\x1f]|^[\\/]{2}/.test(workspaceDir) &&
    !workspaceDir.split(/[\\/]/).includes("..");
}

// Only a metadata query for a known, mounted target. Neither reader is called.
export function mountHistoryAvailability(webServer,{checkAccess,sendJson,readJsonBody,describe,hasWorkspace}) {
  return webServer.register({kind:"exact",path:"/api/exoskeleton/session/history-status",auth:"anonymous",
    async handler(req,res) {
      res.setHeader("Cache-Control","no-store");
      if (!checkAccess(req)?.ok || req.exoAuthenticatedEnvelope || req.exoRestrictedIngress)
        return sendJson(res,403,{ok:false,error:"请在本机查看记录来源。"});
      if (req.method!=="POST") return sendJson(res,405,{ok:false,error:"需要 POST。"});
      if (!/^application\/json(?:;|\s|$)/i.test(req.headers?.["content-type"]||""))
        return sendJson(res,415,{ok:false,error:"需要 JSON。"});
      let target;
      try { target=await readJsonBody(req); } catch {}
      if (!validHistoryTarget(target) || !hasWorkspace(target.workspaceDir))
        return sendJson(res,400,{ok:false,error:"需指定唯一的已挂载项目、软件与原会话。"});
      let current;
      try { current=metadataAvailability(describe(target)); }
      catch { current=historyAvailability("unverified"); }
      return sendJson(res,200,{ok:true,historyAccess:current,contentRead:false});
    }});
}
