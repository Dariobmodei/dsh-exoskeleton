import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { sameWorkspace } from "../core/shared-text-ws.mjs";
import { addressing } from "../organs/team/room-address.mjs";
import { sharedRoomRow } from "../organs/team/room-attention.mjs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { audienceChange, digest, dispatchRoom, invitationOutcomes, proof } from "./project-room-delivery.mjs";
import { buildRoomContext } from "./project-room-context.mjs";
import { roomConversation } from "./project-room-conversation.mjs";
import { duringRead } from "./mobile-workspace-read.mjs";
import { inProject } from "./project-room-records.mjs";
import { validRoomAddress, hash, keyOf, person, indexProject, makePeople, makeFeed, letterReceipt, protocol } from "./project-room-feed.mjs";
import { filterHumanVisibleWorkspaces, isNoiseProjectLabel, resolveHumanProjectName, sanitizeHumanSessionTitle } from "./workspace-display.mjs";

const all = "@all";
const err = (error,status=409) => ({ok:false,status,error});
const idOk = s => typeof s==="string" && /^[\w.:-]{1,120}$/.test(s);
const good = (s,limit) => typeof s==="string" && !!s.trim() && !s.includes("\0") && s.length<=limit;
const now = () => new Date().toISOString();
const cap = (promise, ms=3200) => new Promise(resolve => {
  const timer=setTimeout(()=>resolve(null),ms);
  Promise.resolve(promise).then(v=>{clearTimeout(timer);resolve(v??null);},()=>{clearTimeout(timer);resolve(null);});
});
const globalLog = root => {
  const dir=join(root,"tape"), file=join(dir,"all-room.jsonl");
  return {
    readAll() {
      if (!existsSync(file)) return [];
      return readFileSync(file,"utf8").trim().split(/\r?\n/).flatMap(s=>{try{return [JSON.parse(s)];}catch{return [];}});
    },
    append(e) {
      mkdirSync(dir,{recursive:true,mode:0o700});
      appendFileSync(file,JSON.stringify({...e,id:randomUUID(),recordedAt:now()})+"\n",{mode:0o600});
    },
  };
};
const byName = (a,b) => Number(b.active)-Number(a.active) || (b.last||"").localeCompare(a.last||"") || a.id.localeCompare(b.id);
const receipt = (p,r) => ({id:p.id,name:p.name,readConfirmed:false,...r});
// Native thread titles and project names are for the owner's picker. They
// need not originate in this room, including on a historical invitation.
const roomPerson = p => {
  const base=person(p);
  const host=({codex:"Codex",antigravity:"反重力",dsh:"DSH"})[p.hostId]||"成员";
  return {...base,projectName:"",name:host+" · "+base.sessionHint};
};
const joinText = name => "邀请 "+name+" 加入本群，并交接当前上下文。";
function sharedMessage(m,people) {
  const room=m.kind==="group" || m.kind==="join";
  const name=(id,label)=>people.map.has(id)?roomPerson(people.map.get(id)).name:room?"历史成员":label;
  const targets=m.targets.map(t=>({...t,name:name(t.id,t.name)}));
  return {...m,targets,from:m.fromId==="owner"?"机主":name(m.fromId,m.from),
    ...(m.kind==="join"?{text:joinText(targets[0]?.name || "历史成员")}:{})};
}
// Return just the opaque routing revision to the paired / local owner.
// A display name, active badge or clock tick does not change the target.
const recipientRef=(ws,p)=>hash(["room-recipient-v1",ws,p.id,p.hostId,p.sid,p.nativeDir||"",
  p.nativeDir&&p.hostId!=="antigravity"?"":p.workspaceDir||"",!!p.canSend]).slice(0,32);
const changedTarget=()=>({...err("收件对象或所属项目已变化，未发送。请刷新后重新核对名单。"),reason:"roster_changed"});
const fields = new Set(["action","workspaceDir","actor","sessionId","requestId","participants","targets","participantId","recipientRefs",
  "text","summary","broadcast","messageId","replyTo","cursor"]);
// A historical identifier can be written by someone else. Only the original
// participant's project action, signature, or own outgoing letter establishes
// a project association. Native presence and owner invitations are independent.
function indexParticipants(ws,entry,people) {
  const events=entry.participantEvents.filter(e=>e.data?.protocol==="exo.project-team.v1" &&
    e.data.team?.action && validRoomAddress(e.actor,e.data.participantSessionId));
  const letters=[];
  for (const d of entry.letters) {
    if (!inProject(ws,d) || d.fromHost==="project-room") continue;
    if (letterReceipt(d).readConfirmed) letters.push(d);
    else if (validRoomAddress(d.fromHost,d.fromSessionId)) people.add(d.fromHost,d.fromSessionId,ws,d.createdAt);
  }
  indexProject(ws,events,letters,people);
}
function mergeParticipants(events,people,dir) {
  const explicit=new Set(), pending=new Map(), addressed=new Map();
  const outcome=invitationOutcomes(events);
  for (const d of events) {
    if (dir && d.message?.targets?.length) addressed.set(d.message.id,d.message.targets);
    // A previously addressed recipient is not a permanent member. This also
    // handles early records that persisted every delivery as a membership.
    if (d.message?.kind!=="join" || !Array.isArray(d.members)) continue;
    for (const p of d.members) {
      if (!p || !validRoomAddress(p.hostId,p.sid) || keyOf(p.hostId,p.sid)!==p.id ||
          !d.message.targets?.some(t=>t.id===p.id)) continue;
      const state=outcome(d.message.id,p.id);
      if (state==="failed") continue;
      const m=people.map.get(p.id) || people.add(p.hostId,p.sid,p.workspaceDir||dir,p.last,p.title);
      if (!m) continue;
      if (state==="member") { explicit.add(m.id);pending.delete(m.id); }
      else if (!explicit.has(m.id)) pending.set(m.id,d.message.id);
    }
  }
  for (const d of events) {
    if (d.detachedReceipt) continue;
    const p=people.map.get(d.message?.fromId || (d.receipt?.readConfirmed ? d.participantId : ""));
    // A confirmed response remains valid project participation even when the
    // host now reports a different native directory for the same session.
    if (dir && p && (d.message?.kind==="group" ||
        (d.receipt?.readConfirmed===true && d.participantId===p.id &&
          addressed.get(d.messageId)?.some(t=>t.id===p.id)))) p.dirs.add(dir);
    const at=d.message?.at || d.receipt?.at;
    if (p && at && Date.now()-Date.parse(at)<15*60*1000) {
      p.active=true;
      if (!p.last || at>p.last) p.last=at;
    }
  }
  return {explicit,pending};
}

export function createProjectRoom({exoHome,workspaces,resolveProject,getRelay,getCodex,allowed,scriptPath}) {
  const globalTimeline=globalLog(exoHome);
  const writing=new Set();
  let catalogCache;
  const visibleWorkspaces = () => filterHumanVisibleWorkspaces(
    workspaces()?.workspaces || [],
    { exoHome, getDir: w => w?.workspaceDir || "" },
  );
  const projectTitle = w => {
    const rawName = typeof w?.name === "string" ? w.name.trim() : "";
    const rawBase = w?.workspaceDir ? basename(w.workspaceDir) : "";
    if (rawName && rawName !== rawBase && !isNoiseProjectLabel(rawName)) return rawName;
    return resolveHumanProjectName(w?.workspaceDir || "", { exoHome, fallback: "默认工作区" });
  };
  const projects=()=>visibleWorkspaces().map(w=>({workspaceDir:w.workspaceDir,title:projectTitle(w),active:w.isActive}));
  // Only an explicit acknowledgement or a reply by the named recipient can
  // clear that recipient's corresponding AG letter. Existing receipts win.
  function linkedLetter(ws,records,id,p) {
    if (p?.hostId!=="antigravity") return;
    const original=records.find(r=>r.message?.id===id);
    if (!original?.request || !original.message.targets?.some(t=>t.id===p.id)) return;
    const link=records.find(r=>r.messageId===id&&r.participantId===p.id&&r.deliveryProof);
    const deliveryId=link?.receipt?.deliveryId;
    if (!deliveryId) return;
    const relay=getRelay();
    const d=relay.getFullDelivery?.({deliveryId})?.delivery;
    const key="room-"+hash([original.request,p.id]);
    if (!d || d.deliveryId!==deliveryId || d.fromHost!=="project-room" || d.idempotencyKey!==key ||
        d.targetHostId!==p.hostId || d.targetSessionId!==p.sid || !d.workspaceDir ||
        (ws!==all && !sameWorkspace(d.workspaceDir, ws)) ||
        (d.deliveredToSessionId && d.deliveredToSessionId!==p.sid) || (d.ackedSessionId && d.ackedSessionId!==p.sid) ||
        typeof d.message!=="string" || digest(d.message)!==d.messageSha256 ||
        proof(ws,d.workspaceDir,id,p.id,key,d.messageSha256)!==link.deliveryProof) return;
    return d;
  }
  function confirmLetter(ws,records,id,p,summary) {
    const d=linkedLetter(ws,records,id,p);
    if (!d || d.ackedAt || (d.ackStatus && d.ackStatus!=="unacked")) return;
    getRelay().ackDelivery({deliveryId:d.deliveryId,actor:p.hostId,sessionId:p.sid,workspaceDir:d.workspaceDir,
      messageSha256:d.messageSha256,requireSessionId:true,summary});
  }
  // Expired membership gives no general reading rights. Verify both the
  // original addressee and the actual transport record before a late receipt.
  const recipientProof=(request,m,pid,deliveryId)=>hash([all,request,m.id,m.text,pid,deliveryId]);
  function receivedOriginal(records,id,p) {
    const original=records.find(r=>r.message?.id===id);
    if (!original?.request || original.message.kind!=="group" ||
        !original.message.targets?.some(t=>t.id===p.id)) return false;
    const link=records.find(r=>r.messageId===id && r.participantId===p.id && r.receipt?.deliveryId);
    const receipt=link?.receipt;
    if (!receipt || receipt.error || receipt.status==="发送失败" || receipt.status==="未确认") return false;
    if (link.recipientProof && link.recipientProof!==recipientProof(original.request,original.message,p.id,receipt.deliveryId)) return false;
    if (p.hostId==="antigravity") return !!linkedLetter(all,records,id,p);
    // Older records predate recipientProof. A delivery id reused by another
    // record cannot establish who received this specific message.
    return !!link.recipientProof || !records.some(r=>r!==link && r.receipt?.deliveryId===receipt.deliveryId);
  }
  const serviceSessions=async (fresh,lookup=false) => {
    if (!fresh && catalogCache && Date.now()<catalogCache.expires) return catalogCache.job;
    const codex=getCodex();
    // The absence of a local entry is known at construction. Never treat
    // failure to query an installed entry as an empty directory.
    const noCodex=!codex || codex.entryAvailable===false;
    const job=Promise.all([
      cap(Promise.resolve().then(()=>noCodex?{sessions:[]}:codex.listCodexMobile({}))),
      ...["antigravity","dsh"].map(hostId=>cap(Promise.resolve().then(()=>
        getRelay().listAllSessions({hostId,...(lookup?{roomLookup:true}:{})})))),
    ]).then(groups=>{
      const hosts=[],missing=[];
      for (const [i,r] of groups.entries()) {
        const hostId=["codex","antigravity","dsh"][i];
        if (!r || r.ok===false || !Array.isArray(r.sessions) || r.directoryComplete===false ||
            (Array.isArray(r.hosts) && r.hosts.some(h=>h?.warning || h?.directoryComplete===false)))
          missing.push(["Codex","反重力","DSH"][i]);
        if (r?.ok===false || !Array.isArray(r?.sessions)) continue;
        for (const x of r.sessions) {
          if (!x || typeof x!=="object" || typeof (x.id||x.sessionId)!=="string" ||
              (x.workspaceDir && typeof x.workspaceDir!=="string")) {
            const name=["Codex","反重力","DSH"][i];
            if (!missing.includes(name)) missing.push(name);
            continue;
          }
          hosts.push({...x,...(lookup?{reportedHost:x.reportedHost??x.hostId}:{}),hostId});
        }
      }
      if (noCodex) hosts.noCodex=true;
      if (missing.length) hosts.directoryWarning=missing.join("、")+" 目录未读完，请刷新后再发全群，或点名已核对的成员。";
      return hosts;
    });
    catalogCache=fresh?null:{job,expires:Date.now()+3200};
    if (!fresh) job.then(rows=>{
      if (rows.directoryWarning && catalogCache?.job===job) catalogCache=null;
    },()=>{if (catalogCache?.job===job) catalogCache=null;});
    return job;
  };
  const agentSessions=duringRead(()=>serviceSessions(true));
  async function mounts() {
    const entries=[];
    for (const p of projects()) {
      const ws=p.workspaceDir;
      const entry=await resolveProject(ws);
      if (!entry?.ok || !sameWorkspace(entry.workspaceDir, ws) || !entry.kernel) continue;
      const timeline=entry.kernel.getChassis?.()?.timeline;
      if (!timeline) continue;
      entries.push({...p,timeline,kernel:entry.kernel});
    }
    return entries;
  }
  const view = timeline => timeline.readView?.() ?? timeline.readAll();
  // Keep references to relevant events only while their exact immutable view
  // is alive. Never keep a roster, authority or a copy of delivery state.
  const projections=new WeakMap();
  function roomProjection(events,ws) {
    const cached=projections.get(events);
    if (sameWorkspace(cached?.workspaceDir, ws)) return cached;
    const records=[],participantEvents=[];
    for (const e of events) {
      const d=e?.data;
      if (d?.protocol===protocol) {
        if (!sharedRoomRow(e,ws) || !sharedRoomRow(d,ws) ||
            (d.message && !sharedRoomRow(d.message,ws)) || (d.receipt && !sharedRoomRow(d.receipt,ws))) {
          // A hidden record must not be rendered or grant membership. A
          // previously reserved request still cannot be dispatched twice.
          if (d.request) records.push({request:d.request});
          continue;
        }
        if (d.message && (!Array.isArray(d.message.targets) || d.message.targets.some(t=>!sharedRoomRow(t,ws)))) {
          const targets=Array.isArray(d.message.targets)?d.message.targets.filter(t=>sharedRoomRow(t,ws)):[];
          if(targets.length)records.push({...d,message:{...d.message,targets}});
          else if(d.request)records.push({request:d.request});
        } else records.push(d);
      } else if (d?.participantSessionId || d?.fromSessionId) participantEvents.push(e);
    }
    const result={workspaceDir:ws,records,participantEvents};
    if (Object.isFrozen(events)) projections.set(events,result);
    return result;
  }
  function capture(entries) {
    const relay=getRelay(),groups=relay.roomLetterGroups?.(entries.map(e=>e.workspaceDir));
    const rows=entries.map(e=>({...e,events:view(e.timeline),
      letters:groups ? groups.get(e.workspaceDir)||[] : relay.roomLetters(e.workspaceDir)}));
    rows.push({workspaceDir:all,title:"全部活跃会话",active:false,timeline:globalTimeline,
      events:view(globalTimeline),letters:[]});
    return rows.map(r=>({...r,...roomProjection(r.events,r.workspaceDir)}));
  }
  const sharedRows=duringRead(async()=>capture(await mounts()));
  function index(rows,hosts) {
    // A request owns its membership and mutable receipt view. Only the
    // unmodified input arrays can be shared by two simultaneous reads.
    const people=makePeople(),scopes=new Map();
    for (const entry of rows) {
      if (entry.workspaceDir!==all) indexParticipants(entry.workspaceDir,entry,people);
      scopes.set(entry.workspaceDir,{...entry});
    }
    for (const s of hosts) {
      const sid = s.id || s.sessionId;
      const rawTitle = typeof s.title === "string" ? s.title.trim() : "";
      const cleanTitle = rawTitle
        ? sanitizeHumanSessionTitle(rawTitle, { hostId: s.hostId, workspaceDir: s.workspaceDir, sessionId: sid, exoHome })
        : "";
      const p=people.add(s.hostId,sid,s.workspaceDir,s.updatedAt,cleanTitle,
        /^(RUN_STATE_RUNNING|running|active|inProgress)$/i.test(s.runState || s.status||""));
      if (p && s.workspaceDir) p.nativeDir=s.workspaceDir;
      if (p && /^(RUN_STATE_RUNNING|running|active|inProgress)$/i.test(s.runState || s.status||"")) p.busy=true;
      if (p && s.hostId==="dsh") p.canSend=true;
      if (p && cleanTitle) {
        const hostPrefix=({codex:"Codex",antigravity:"反重力",dsh:"DSH"})[p.hostId]||"";
        if (hostPrefix && (cleanTitle.startsWith(hostPrefix+" · ") || cleanTitle.startsWith(hostPrefix+" ") || cleanTitle.startsWith(hostPrefix+"活跃"))) {
          p.name=cleanTitle;
        }
      }
    }
    for (const p of people.map.values()) {
      if (p.workspaceDir) {
        p.projectName = resolveHumanProjectName(p.workspaceDir, { exoHome });
      }
    }
    for (const [ws,g] of scopes) {
      Object.assign(g,mergeParticipants(g.records,people,ws===all?"":ws));
    }
    if (hosts.noCodex) for (const p of people.map.values()) {
      if (p.hostId==="codex") p.canSend=false;
    }
    return {people,scopes};
  }

  const receiver=duringRead(async()=>{
    const [base,rows]=await Promise.all([getRelay().receiver(),sharedRows()]);
    const {people}=index(rows,[]);
    return {...base,sessions:[...people.map.values()].filter(p=>p.hostId==="antigravity" && p.workspaceDir)
      .sort(byName).map(p=>({id:p.sid,sessionId:p.sid,hostId:p.hostId,title:p.title||p.name,workspaceDir:p.workspaceDir,
        updatedAt:p.last||"",runState:"RUN_STATE_UNKNOWN",source:"project-receipt"}))};
  });

  async function run(input={},paired={}) {
    if (!input || typeof input!=="object" || Array.isArray(input) || Object.keys(input).some(k=>!fields.has(k))) return err("群聊参数无效",400);
    const {action,workspaceDir:ws,actor,sessionId}=input;
    const agent=actor!==undefined||sessionId!==undefined;
    const trustedReadOnlyObserver = Boolean(
      agent
      && paired?.trustedReadOnlyObserver === true
      && !paired.deviceId
      && (action === "history" || action === "context")
      && ["antigravity", "mcp-http"].includes(actor)
      && (sessionId === undefined || sessionId === null || sessionId === ""),
    );
    if (agent && !trustedReadOnlyObserver && (paired.deviceId || !validRoomAddress(actor,sessionId)))
      return err("只接受原会话或已配对机主身份。",403);
    const owner=!agent;
    const me=trustedReadOnlyObserver ? "" : (agent?keyOf(actor,sessionId):"owner");
    let pins=null;
    if (input.recipientRefs!==undefined) {
      if (!owner || !["send","join"].includes(action)) return err("收件标记只用于机主确认的发送或邀请。",403);
      const refs=input.recipientRefs;
      if (!refs || typeof refs!=="object" || Array.isArray(refs)) return changedTarget();
      pins=Object.keys(refs).sort().map(id=>[id,refs[id]]);
      if (!pins.length || pins.length>100 || pins.some(([id,ref])=>!/^p-[a-f0-9]{22}$/.test(id) ||
        typeof ref!=="string" || !/^[a-f0-9]{32}$/.test(ref))) return changedTarget();
    }
    if (action==="conversation" && !owner) return err("请由机主打开成员私聊。",403);
    if (!["projects","history","context","conversation","join","send","ack"].includes(action)) return err("未知群操作",400);
    if (action==="projects" && owner && input.summary!=="overview") return {ok:true,projects:[{workspaceDir:all,title:"全部活跃会话",active:false},...projects()]};
    const reading=["projects","history","context"].includes(action);
    const [hosts,entries]=reading
      ? await Promise.all([agent?agentSessions():serviceSessions(false),sharedRows()])
      : [await serviceSessions(true,action==="conversation"),await mounts()];
    // For writes, take a fresh snapshot after asynchronous discovery. There
    // is no await between this point and the reservation of a new message.
    const {people,scopes}=index(reading?entries:capture(entries),hosts);
    const member=(g,p)=>!!p&&!g.pending.has(p.id)&&(g.explicit.has(p.id)||(g.workspaceDir===all ? p.active : p.dirs.has(g.workspaceDir)));
    if (action==="projects") {
      if (agent) return {ok:true,projects:[...scopes.values()].filter(g=>member(g,people.map.get(me)))
        .map(({workspaceDir,title,active})=>({workspaceDir,title,active}))};
      const globalScope=scopes.get(all);
      const globalLetters=globalScope ? (() => {
        const ids=new Set(globalScope.records.map(r=>r.receipt?.deliveryId).filter(Boolean));
        return [...scopes.values()].filter(s=>s!==globalScope).flatMap(s=>s.letters)
          .filter(d=>d.fromHost==="project-room" && ids.has(d.deliveryId));
      })() : [];
      const baseList=[{workspaceDir:all,title:"全部活跃会话",active:false},...projects()];
      const confirmedStatus=s=>["已回复","已签收","处理中","已完成"].includes(s);
      const overviewProjects=baseList.map(item=>{
        const g=scopes.get(item.workspaceDir);
        if (!g) return {...item,memberCount:0,activeCount:0,unreadCount:0,pendingInvitationsCount:0,messageCount:0,lastAt:"",lastFrom:"",lastPreview:""};
        const isGlobal=g.workspaceDir===all;
        const gMembers=[...people.map.values()].filter(p=>member(g,p));
        const feed=makeFeed({workspaceDir:g.workspaceDir,events:isGlobal?[]:g.events,letters:isGlobal?globalLetters:g.letters,people,roomEvents:g.records});
        let unreadCount=0;
        for (const m of feed) {
          if (m.kind!=="group" && m.kind!=="join") continue;
          for (const t of m.targets || []) {
            const read=t.readConfirmed===true || (t.readConfirmed===undefined && confirmedStatus(t.status));
            if (!read) unreadCount++;
          }
        }
        const last=feed.at(-1);
        return {...item,memberCount:gMembers.length,activeCount:gMembers.filter(p=>p.active).length,
          unreadCount,pendingInvitationsCount:g.pending.size,messageCount:feed.length,
          lastAt:last?.at || "",lastFrom:last?.from || "",
          lastPreview:last?.text ? String(last.text).replace(/\s+/g," ").trim().slice(0,64) : ""};
      });
      const directory=[...people.map.values()].sort(byName).map(p=>({
        ...person(p),workspaceDir:p.workspaceDir || "",lastAt:p.last || "",
        roomIds:[...scopes.values()].filter(g=>member(g,p)).map(g=>g.workspaceDir),
      }));
      return {ok:true,projects:overviewProjects,directory,
        ...(hosts.noCodex?{directoryNote:"本机未发现 Codex 入口，可向其他可用会话群发。"}:{}),
        ...(hosts.directoryWarning?{directoryComplete:false,directoryWarning:hosts.directoryWarning}:{})};
    }
    const g=scopes.get(ws),global=ws===all;
    if (!g) return err("请明确选择已挂载的项目或总群。",404);
    if (global) {
      // Global messages may be delivered via the recipient's own workspace.
      // Only their linked receipts are visible, never that project's feed.
      const ids=new Set(g.records.map(r=>r.receipt?.deliveryId).filter(Boolean));
      g.letters=[...scopes.values()].filter(s=>s!==g).flatMap(s=>s.letters)
        .filter(d=>d.fromHost==="project-room" && ids.has(d.deliveryId));
    }
    const invite=me ? g.pending.get(me) : undefined;
    // A fast or late recipient can inspect and sign its own invitation. It
    // does not receive later broadcasts until delivery has been confirmed.
    const followUp=invite && (reading || (action==="ack" && input.messageId===invite) ||
      (action==="send" && input.replyTo===invite));
    const outsider=agent&&!trustedReadOnlyObserver&&!followUp&&!member(g,people.map.get(me));
    // Recipients may age out while an insert is in flight. The original
    // target list grants access to that item alone, never to a newer feed.
    const detached=outsider && global && (action==="ack"||action==="history") &&
      idOk(input.messageId) && receivedOriginal(g.records,input.messageId,{id:me,hostId:actor,sid:sessionId});
    if (outsider && !detached) return err("当前原会话未加入该群。",403);
    const members=[...people.map.values()].filter(p=>member(g,p)).sort(byName);
    const sharedMembers=members.map(roomPerson);
    const direct=agent&&!trustedReadOnlyObserver?addressing(input,me,members,!global&&!followUp&&!detached&&!hosts.directoryWarning):null;
    const ownerView=p=>({...person(p),recipientRef:recipientRef(ws,p)});
    const participants=owner?members.map(ownerView):direct?sharedMembers.map(p=>{
      const address=direct.address(p.id), last=address?direct.prior(p.id):null;
      return address?{...p,address,
        ...(people.map.get(p.id)?.busy?{busy:true}:{}),
        ...(last?{recentUnconfirmed:last,attentionNote:"前件尚未签收，确有不同的新任务再明确提醒。"}:{})}:p;
    }):sharedMembers;
    const full=makeFeed({workspaceDir:ws,events:global?[]:g.events,letters:g.letters,people,roomEvents:g.records});
    if (action==="conversation") return roomConversation(input,{owner,members,hosts,messages:full,workspaceDir:ws,scopes});
    let shared;
    const sharedMessages=()=>shared??=full.map(m=>sharedMessage(m,people));
    const messages=owner?full:sharedMessages();
    const context=()=>buildRoomContext({title:g.title,workspaceDir:ws,messages:sharedMessages(),participants:sharedMembers,
      events:global?[]:g.events,state:global?null:g.kernel.getState(),global});
    for (const m of messages) {
      m.self=m.fromId===me;
      if (!m.targets.length) m.broadcast=false;
      for (const t of m.targets) {
        if (t.readConfirmed===undefined) t.readConfirmed=["已回复","已签收","处理中","已完成"].includes(t.status);
      }
    }
    if (action==="context") return {ok:true,workspaceDir:ws,context:context()};
    if (action==="history") {
      if (input.messageId !== undefined) {
        if (input.cursor !== undefined || !idOk(input.messageId))
          return err("查单条原件请只传本群消息号，不与翻页位置并用。",400);
        const m=messages.find(x=>x.id===input.messageId);
        if (!m) return err("本群没有这条消息，请核对群和消息号。",404);
        if (detached) return {ok:true,workspaceDir:ws,title:g.title,participants:[],candidates:[],
          detached:true,messages:[{...m,targets:m.targets.filter(t=>t.id===me)}]};
        return {ok:true,workspaceDir:ws,title:g.title,participants,...(owner?{recipientRefsSupported:true}:{}),candidates:[],messages:[m]};
      }
      let end=messages.length;
      if (input.cursor) {
        end=messages.findIndex(m=>cursorFor(ws,m.id)===input.cursor);
        if (end<0) return err("消息位置已变化，请刷新本群。");
      }
      let start=end,size=0;
      while(start>0 && end-start<36) {
        const n=JSON.stringify(messages[start-1]).length;
        if (size+n>182000 && start<end) break;
        size+=n;start--;
      }
      return {ok:true,workspaceDir:ws,title:g.title,participants,
        ...(owner?{recipientRefsSupported:true}:{}),
        ...(owner&&hosts.noCodex?{directoryNote:"本机未发现 Codex 入口，可向其他可用会话群发。"}:{}),
        ...(owner&&hosts.directoryWarning?{directoryComplete:false,directoryWarning:hosts.directoryWarning}:{}),
        candidates:owner?[...people.map.values()].filter(p=>!g.pending.has(p.id)&&!member(g,p)&&p.canSend).sort(byName).map(ownerView):[],
        pendingInvitations:owner?[...g.pending].map(([id,messageId])=>({...person(people.map.get(id)),messageId})):[],
        messages:messages.slice(start,end),...(start>0?{nextCursor:cursorFor(ws,messages[start].id)}:{})};
    }
    if (!idOk(input.requestId)) return err("群内操作需有效的唯一请求号",400);
    const request=hash([me,paired.deviceId||"",ws,input.requestId]), fingerprint=hash([action,input.text,input.summary,input.replyTo,
      input.messageId,input.participantId,input.targets,input.broadcast,...(pins?[{pins}]:[]),...(direct?.selections?[direct.selections]:[])]);
    const prior=g.records.find(x=>x.request===request);
    if (prior) {
      if (prior.fingerprint!==fingerprint) return err("同一请求号已用于其他内容，已阻止重复发送。");
      if (action==="ack") return {ok:true,replay:true,acknowledged:true,messageId:prior.messageId};
      const message=messages.find(m=>m.id===prior.message?.id);
      return {ok:true,replay:true,message,partial:!!message?.targets.some(t=>t.error)};
    }
    if (writing.has(request)) return err("正在投递原请求，请刷新群消息。");
    const append=data=>g.timeline.append({kind:"sync",actor:owner?"human":actor,topic:"project-room",
      summary:data.message?.text || data.receipt?.status || "群聊更新",data:{protocol,...data}});
    if (action==="ack") {
      const m=messages.find(x=>x.id===input.messageId), t=m?.targets.find(t=>t.id===me);
      if (!agent || !t || !good(input.summary,600)) return err("请由被点名的原会话阅读并签收。",403);
      if (!t.readConfirmed) append({request,fingerprint,messageId:m.id,participantId:me,
        ...(detached?{detachedReceipt:true}:{}),
        receipt:{status:"已签收",readConfirmed:true,at:now(),ackSummary:input.summary}});
      confirmLetter(ws,g.records,m.id,people.map.get(me)||{hostId:actor,sid:sessionId,id:me},input.summary);
      return {ok:true,acknowledged:true,messageId:m.id};
    }
    const joining=action==="join";
    const broadcast=input.broadcast===true;
    const ids=joining?[input.participantId]:direct?.targetIds||input.targets||[];
    if (!Array.isArray(ids)||new Set(ids).size!==ids.length||ids.some(x=>!idOk(x))||ids.length>100) return err("请核对成员名单。",400);
    if (agent && (joining || broadcast || (ids.length && !direct?.selections) || input.targets!==undefined))
      return err("智能体不可代机主发起点名或拉人。",403);
    if (direct?.selections) {
      if (action!=="send" || global || input.participantId!==undefined)
        return err("只能在本项目直接点名。",403);
      try { direct.verify(); } catch(e) {return err(e.message || "请重新核对本项目和成员。");}
    }
    if (input.replyTo && !messages.some(m=>m.id===input.replyTo)) return err("请回复本群已有消息。");
    if (!joining && !good(input.text,6000)) return err("请输入 1 到 6000 字的群消息。",400);
    if (broadcast && joining) return err("邀请与群发请分别确认。",400);
    if (broadcast) {
      if (hosts.directoryWarning) return {...err(hosts.directoryWarning),reason:"directory_incomplete"};
      const diff=audienceChange(ids,members);
      if (diff) return diff;
    }
    const to=ids.map(id=>people.map.get(id));
    if (pins && (pins.length!==ids.length || to.some(p=>!p ||
        input.recipientRefs[p.id]!==recipientRef(ws,p) ||
        (joining ? member(g,p)||g.pending.has(p.id) : !member(g,p)))))
      return changedTarget();
    if (to.some(p=>!p||(!joining&&!member(g,p)))) return err("收件会话不在本群，未发出。");
    if (joining && g.pending.has(to[0].id)) return err("该邀请待核实，请先查看原件，不要重复投递。");
    if (joining && (!to[0].canSend||member(g,to[0]))) return err("该成员已经加入或暂无法联系。");
    if (!allowed(global?"":ws)) return err("自动执行已暂停或策略暂不允许发送。",403);
    if (joining && !allowed(global?to[0].workspaceDir||"":ws,to[0].hostId)) return err("当前策略不允许邀请该宿主。",403);
    const id="room-"+randomUUID(), at=now();
    const message={id,at,from:owner?"机主":roomPerson(people.map.get(me)).name,fromId:me,kind:joining?"join":"group",
      title:joining?"邀请入群":broadcast?"全群消息":direct?.selections?"同伴点名":ids.length?"点名":"讨论",broadcast,
      text:joining?joinText(roomPerson(to[0]).name):input.text,
      ...(input.replyTo?{replyTo:input.replyTo}:{}),targets:to.map(p=>receipt(agent?roomPerson(p):p,{status:"投递中"}))};
    const snapshot=to.length?context():"";
    writing.add(request);
    try {
      append({request,fingerprint,message,...(joining ? {
        members:to.map(({id,hostId,sid,workspaceDir})=>({id,hostId,sid,workspaceDir})),
      } : {})});
      if (agent && input.replyTo) confirmLetter(ws,g.records,input.replyTo,people.map.get(me),"原会话已在群内回复 "+id);
      const pending=[...to];
      const worker=async()=>{
        while(pending.length) {
          const p=pending.shift();
          let r;
          try {
            r=await dispatchRoom(p,{message,snapshot,ws,request,global},{allowed,getRelay,getCodex,scriptPath});
          } catch { r={status:"未确认",error:"暂未确认送达，不自动重发。"}; }
          const {deliveryProof,...delivery}=r;
          const reply=p.hostId==="dsh" && delivery.readConfirmed && delivery.reply ? {
            id:"room-reply-"+hash([ws,id,p.id,delivery.deliveryId]),at:delivery.at,kind:"group",title:"原会话回复",
            from:roomPerson(p).name,fromId:p.id,text:delivery.reply,replyTo:id,targets:[],broadcast:false,
          } : null;
          append({messageId:id,participantId:p.id,receipt:delivery,
            ...(global && !joining && delivery.deliveryId ? {recipientProof:recipientProof(request,message,p.id,delivery.deliveryId)}:{}),
            ...(deliveryProof?{deliveryProof}:{}),...(reply?{message:reply}:{})});
          // A fast recipient can read the room before the transport returns.
          if (deliveryProof) {
            const {records}=roomProjection(view(g.timeline),ws);
            const earlier=records.find(x=>(x.messageId===id&&x.participantId===p.id&&x.receipt?.readConfirmed) ||
              (x.message?.replyTo===id&&x.message?.fromId===p.id));
            if (earlier) {
              confirmLetter(ws,records,id,p,earlier.receipt?.ackSummary||"原会话已在群内回复 "+earlier.message.id);
              Object.assign(delivery,{status:earlier.receipt?"已签收":"已回复",readConfirmed:true});
            }
          }
          Object.assign(message.targets.find(t=>t.id===p.id),delivery);
        }
      };
      await Promise.all(Array.from({length:Math.min(3,to.length)},worker));
      return {ok:true,message:{...message,self:true},partial:message.targets.some(t=>t.error)};
    } finally { writing.delete(request); }
  }
  return {run,receiver};
}
const cursorFor=(ws,id)=>hash([ws,id]).slice(0,28);
