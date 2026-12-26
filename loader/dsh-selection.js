// Exact choices made by a remote user. Keep these independent of role defaults.
import { isAbsolute, relative } from "node:path";

export const sameDshWorkspace = (a,b) => [a,b].every(s=>typeof s==="string" && s===s.trim() &&
  s.length<=400 && isAbsolute(s) && !/[\0-\x1f\x7f]/.test(s)) && !relative(a,b);
export const validDshId = s => typeof s==="string" && /^[a-zA-Z0-9_.:@-]{1,120}$/.test(s) && !/^(?:ws:|strm_)/i.test(s);
const supplied = v => v!==undefined && v!==null && v!=="";
export const wantsDshSelection = b => supplied(b?.model) || supplied(b?.provider);
const valid = (s,n) => typeof s==="string" && s.length>0 && s===s.trim() && s.length<=n && !/[\0-\x1f\x7f]/.test(s);
export const dshRejected = (reason,error,sessionId) => ({
  ok:false,reason,error,promptSent:false,...(validDshId(sessionId)?{sessionId,created:true}:{})
});
export function checkDshFields(body) {
  if (!body || typeof body!=="object" || Array.isArray(body)) return dshRejected("invalid_selection","未收到有效的会话参数。");
  for (const [key,v] of Object.entries(body)) {
    if (!supplied(v) || key==="model" || key==="provider") continue;
    if (/^(?:model|provider|actualmodel|requestedmodel|thinking|reasoning|tier|effort|profile|servicetier|generationconfig|sessionmode|accountscope)/i.test(key.replace(/[\s_.-]/g,"")))
      return dshRejected("selection_unsupported","此入口不能核实额外的选型、模式或推理档位，未发送。");
  }
  if (supplied(body.model) && !valid(body.model,100) || supplied(body.provider) && !valid(body.provider,80))
    return dshRejected("invalid_selection","型号或供应商无效，未截断发送。");
  return null;
}

export function exactDshModel(groups,body) {
  if (!valid(body.model,100)) return dshRejected("model_required","新建时请同时选择具体型号。");
  const hits = new Map();
  for (const group of Array.isArray(groups)?groups:[]) {
    for (const entry of Array.isArray(group?.models)?group.models:[]) {
      if (entry?.id!==body.model) continue;
      const provider=entry.provider || group.provider;
      if (!valid(provider,80) || body.provider && provider!==body.provider) continue;
      hits.set(provider,{provider,model:entry.id});
    }
  }
  return hits.size===1 ? {ok:true,spec:hits.values().next().value} :
    dshRejected(hits.size?"ambiguous_model":"model_unavailable",hits.size?
      "多家供应商有同一型号，请同时指定供应商。":"当前目录没有该供应商和型号的精确组合，未新建会话。");
}

// Include the agent fallback used by the visible host list, but never prefer it
// over conflicting session/header data.
function readSpec(row) {
  const models = new Set(), providers = new Set();
  for (const x of [row?.session,row?.session?.header,row]) {
    const obj=x?.model;
    for (const m of [typeof obj==="string" ? obj : obj?.model,obj?.id,x?.modelId]) if (supplied(m)) models.add(m);
    for (const p of [obj?.provider,x?.provider]) if (supplied(p)) providers.add(p);
  }
  const [model]=models, [provider]=providers;
  if (models.size!==1 || providers.size!==1 || !valid(model,100) || !valid(provider,80)) return null;
  return {model,provider};
}
export function dshRows(agents) {
  const rows=agents?.list?.();
  return Array.isArray(rows) ? rows : null;
}
export function dshTarget(agents,sid,workspaceDir,choice) {
  const rows=dshRows(agents)?.filter(x=>x?.session?.id===sid);
  const row=rows?.[0], session=row?.session, header=session?.header;
  const project=session?.cwd ?? header?.cwd;
  if (!validDshId(sid) || rows?.length!==1 || !sameDshWorkspace(project,workspaceDir || project) ||
      header?.cwd!=null && !sameDshWorkspace(header.cwd,project) ||
      header?.sessionId!=null && header.sessionId!==sid)
    return dshRejected("session_mismatch","请核对原会话和项目，当前无法唯一定位，未发送。");
  const spec=wantsDshSelection(choice) ? readSpec(row) : null;
  if (wantsDshSelection(choice) && (!spec || choice.model && spec.model!==choice.model ||
      choice.provider && spec.provider!==choice.provider))
    return dshRejected("selection_mismatch","原会话的当前型号或供应商与选择不一致，或宿主未提供可核对的设置。未切换、未发送。");
  return {ok:true,session,project,spec};
}
const unsettled = value => typeof value==="string" &&
  /^(?:fail(?:ed|ure)?|error|rejected|declined|denied|blocked|cancelled|canceled|pending|queued|in[_ -]?progress|timeout|timed[_ -]?out)$/i.test(value.trim());

// Creation can return default settings. Validate its identity and outcome first,
// then separately compare the requested model with the later selection result.
export function checkDshOperation(result,sid,ws,creation=false) {
  if (result===false || unsettled(result)) return false;
  for (const x of [result,result?.session,result?.session?.header,result?.state]) {
    if (!x || typeof x!=="object") continue;
    if (x.ok===false || x.accepted===false || x.success===false || x.error || x.queued || x.pending ||
        unsettled(x.status) || unsettled(x.state)) return false;
    if ((creation && x===result || x===result?.session) && x.id!=null && x.id!==sid ||
        [x.sessionId,x.targetSessionId,x.conversationId].some(id=>id!=null && id!==sid) ||
        [x.workspaceDir,x.cwd].some(dir=>dir!=null && !sameDshWorkspace(dir,ws))) return false;
  }
  return true;
}
export function checkDshSelectionResult(result,sid,spec,ws) {
  if (!checkDshOperation(result,sid,ws)) return false;
  for (const x of [result,result?.session,result?.session?.header,result?.state]) {
    if (!x || typeof x!=="object") continue;
    const obj=x.model;
    for (const m of [typeof obj==="string"?obj:obj?.model,obj?.id,x.modelId]) if (supplied(m) && m!==spec.model) return false;
    for (const p of [obj?.provider,x.provider]) if (supplied(p) && p!==spec.provider) return false;
  }
  return true; // The selected value must additionally be read back from agents.list before prompting.
}
export function selectionFault(reason,sessionId) {
  return Object.assign(new Error(sessionId ? "新会话已创建，选型未确认，未投递正文。" : "宿主无法确认新会话选型，未投递正文。"),
    {reason,sessionId,selectionFailure:true});
}
