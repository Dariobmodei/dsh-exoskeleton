import { createHash } from "node:crypto";
import { basename } from "node:path";
import { checkMobileReceipt, resolveMobileTarget, mobileReceipt, sameProject } from "./mobile-session-target.mjs";
import { mobileReceiver, mergeMobileSessions } from "./mobile-project-receiver.mjs";

const key = v => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const reject = (error, status = 409) => ({ok:false,status,error});
const label = s => String(s || "").trim().replace(/\s+/g," ").slice(0,100);
const names = {codex:"Codex",antigravity:"反重力",dsh:"DSH"};
const hasDelivery = r => typeof r?.deliveryId === "string" && !!r.deliveryId.trim();
const uncertain = () => reject("原会话的投递回执不完整或不匹配。请先核对原消息，草稿已保留。", 502);

export function directSelection(config) {
  return config?.configured ? key(["direct",config.provider,config.model,config.baseUrl]) : null;
}
export function createPeekMaterials({ materialStore, getRelay, codexMobile, projectReceiver, getDirect, allowed }) {
  const inProgress = new Set();
  async function targets() {
    const [catalog, ag, cx] = await Promise.all([
      getRelay().listAllSessions({}).catch(()=>({})),
      mobileReceiver(projectReceiver),
      codexMobile?.listCodexMobile({}).catch(()=>null),
    ]);
    const live = new Set((catalog.hosts || []).filter(h => h.supportsExistingDirect).map(h=>h.hostId));
    if (ag?.ready) live.add("antigravity");
    if (cx?.ok) live.add("codex");
    const list = mergeMobileSessions((catalog.sessions || []).filter(s=>s.hostId !== "codex"), ag)
      .concat(cx?.ok ? cx.sessions : []);
    const unique = new Map();
    for (const s of list) {
      const hostId = s.hostId, sessionId = s.id || s.sessionId;
      if (!Object.hasOwn(names,hostId) || !live.has(hostId) || !sessionId || !s.workspaceDir) continue;
      const t = resolveMobileTarget({hostId,sessionId,workspaceDir:s.workspaceDir,mode:"existing"},list);
      if (!t.ok || !t.workspaceDir) continue;
      const id = key([hostId,sessionId,t.workspaceDir]);
      unique.set(id, { id, hostId, sessionId, workspaceDir:t.workspaceDir,
        label: names[hostId] + " · " + (label(s.title) || basename(t.workspaceDir)) + " · " + sessionId.slice(-7),
        project: basename(t.workspaceDir) });
    }
    return unique;
  }
  return async function handle(body) {
    if (!body || !["targets","send"].includes(body.action)) return reject("请选择会话或发送本次附件。",400);
    const available = await targets();
    if (body.action === "targets") {
      const choices = [...available.values()].map(({id,label,project})=>({id,label,project}));
      const config = getDirect?.(), id = directSelection(config);
      if (id) choices.push({id, direct:true, label:"直连模型 · " + label(config.providerName || config.provider) +
        " · " + label(config.model), project:"将随本次提问发送原文件"});
      return {ok:true,choices};
    }
    const selected = available.get(body.target);
    if (!selected) return reject("所选原会话已变化，保留了草稿。请刷新收件人。");
    const {hostId, sessionId, workspaceDir} = selected, requestId = body.requestId;
    if (typeof allowed !== "function" || (await allowed(workspaceDir,hostId)) !== true)
      return reject("当前已暂停发送或该宿主不在允许范围内。",403);
    if (inProgress.has(requestId)) return reject("上次发送尚未确认，请查原消息。");
    inProgress.add(requestId);
    try {
      const prepared = materialStore.prepare({hostId,sessionId,workspaceDir,requestId,attachments:body.attachments,text:body.text},"desktop");
      const common = { hostId, sessionId, target: selected.id, ...prepared.receipt };
      if (hostId === "codex") {
        const r = await codexMobile.sendCodexMobile({ deviceId:"desktop:peek",sessionId,workspaceDir,requestId,
          text:prepared.message,timeoutMs:0 });
        if (r?.ok !== true) return reject(r?.error || "未确认所选 Codex 对话收到请求，请回看原对话。");
        if (!hasDelivery(r) || r.hostId !== hostId || r.sessionId !== sessionId || r.requestId !== requestId ||
            !sameProject(r.workspaceDir,workspaceDir) ||
            !["replied","in_progress","inserted","queued_codex"].includes(r.deliveryStatus)) return uncertain();
        return { ...common, ok:true, deliveryId:r.deliveryId, queued:!!r.queued, deliveryStatus:r.deliveryStatus,
          reply:r.completed ? r.reply : "", wakeState:r.wakeState };
      }
      const r = checkMobileReceipt(await getRelay().sendToSession({ targetHostId:hostId, targetSessionId:sessionId,
        fromHost:"desktop-peek", workspaceDir, mode:"existing", message:prepared.message, waitForReply:true,
        idempotencyKey:"peek-"+key([requestId]), ...(hostId==="antigravity"?{wake:"existing"}:{}) }), selected);
      if (!r.ok) return reject(r.error || "未核实目标，请查看原会话。");
      if (!hasDelivery(r) || ["failed","blocked","conflict","unconfirmed"].includes(r.deliveryStatus) ||
          (r.workspaceDir && !sameProject(r.workspaceDir,workspaceDir)) ||
          (r.delivery?.deliveryId && r.delivery.deliveryId !== r.deliveryId) ||
          (r.delivery?.targetHostId && r.delivery.targetHostId !== hostId) ||
          (r.delivery?.targetSessionId && r.delivery.targetSessionId !== sessionId)) return uncertain();
      const {detail,reply} = mobileReceipt(r);
      return {ok:true,...common,...detail,reply,deliveryId:r.deliveryId};
    } catch(e) {
      return reject(e?.code ? "无法核实文件，草稿已保留。" : e.message,400);
    } finally { inProgress.delete(requestId); }
  };
}

export function mountPeekMaterialRoute(webServer,{handle,checkLocal,read,sendJson}) {
  return webServer.register({kind:"exact",path:"/api/exoskeleton/desktop/material",auth:"anonymous",
    async handler(req,res) {
      res.setHeader("Cache-Control","no-store");
      const gate = checkLocal(req);
      if (!gate.ok) return sendJson(res,gate.status,reject(gate.error,gate.status));
      if (req.method !== "POST") return sendJson(res,405,reject("仅允许 POST。",405));
      const h = req.headers || {};
      const origin = (req.socket?.encrypted ? "https://" : "http://") + h.host;
      if (!/^application\/json(?:\s*;|$)/i.test(h["content-type"] || "") ||
          (h.origin && h.origin !== origin) || (h["sec-fetch-site"] && h["sec-fetch-site"] !== "same-origin"))
        return sendJson(res,403,reject("请在本机快捷窗操作。",403));
      let input;
      try { input = await read(req); }
      catch { return sendJson(res,400,reject("附件过大或格式不完整。",400)); }
      try {
        const result = await handle(input);
        return sendJson(res,result.ok?200:result.status||409,result);
      } catch { return sendJson(res,503,reject("未取得目标的有效回执，请核对原会话。",503)); }
    }});
}
