// Project events are supplemental progress, never native chat transcripts.
// Whitelist the visible fields rather than serializing an event or a result.
import { inProject } from "./project-room-records.mjs";
import { keyOf, validRoomAddress } from "./project-room-feed.mjs";
import { redactRoomPaths } from "../core/room-public.mjs";
import { sameWorkspace } from "../core/shared-text-ws.mjs";
import { isAbsolute } from "node:path";

const tag=s=>typeof s==="string"&&/^[\w.-]{1,120}$/.test(s)?s:"";
const plain=(s,limit=2400)=>typeof s==="string"&&s.trim()&&!s.includes("\0")
  ?redactRoomPaths(s.trim()).slice(0,limit):"";
// Lifecycle attribution accepts short canonical AG ids as well as UUIDs.
// This does not grant a non-UUID id a room address or permission to send.
const knownSession=({hostId,sessionId:s})=>validRoomAddress(hostId,s) ||
  (hostId==="antigravity" && typeof s==="string" && /^[a-z0-9][a-z0-9._-]{0,119}$/.test(s) &&
    !s.startsWith("strm_") && !s.includes("..") && !s.endsWith(".") &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s));
function shared(r,target) {
  if(!r || typeof r!=="object" || Array.isArray(r) || r.private || r.hidden || r.internal ||
    r.visible===false || r.isThinking || r.isReasoning || r.recipient!=null || r.arguments!=null ||
    r.toolCallId!=null || r.mobileTurn || r.mobileReply || r.mobileDirect || r.pairedMobileTurn ||
    r.replyChannel==="paired_mobile" || (r.channel!=null && !["project","shared","public"].includes(r.channel)) ||
    (r.visibility!=null && !["shared","public","project"].includes(r.visibility)))return false;
  if(r.workspaceDir!=null && !(typeof r.workspaceDir==="string" && isAbsolute(r.workspaceDir) && sameWorkspace(r.workspaceDir,target.workspaceDir)))return false;
  for(const k of ["actor","hostId","fromHost","actorHost"])
    if(r[k]!=null && r[k]!==target.hostId)return false;
  for(const k of ["participantSessionId","sessionId","fromSessionId","actorSessionId"])
    if(r[k]!=null && r[k]!==target.sessionId)return false;
  return true;
}
const published=(r,target)=>shared(r,target) && (r.metadata==null || shared(r.metadata,target));
const header=(...parts)=>"【"+["项目工作",...parts].filter(Boolean).join(" · ")+"】";
function decision(d,target){
  const t=d.team;
  if(!published(t,target))return;
  const ticket=tag(t.ticketId), scope=plain(t.scope,460);
  const build=(heading,...body)=>{
    const lines=body.map(s=>plain(s)).filter(Boolean);
    if(lines.length)return [header(heading,ticket),...lines].join("\n");
  };
  switch(t.action){
    case "direction": if(t.source==="direct-user")return build("登记机主方向",t.summary,t.quote!==t.summary?t.quote:""); break;
    case "align": return build("对齐方向",t.note);
    case "discuss": return build("参与讨论",t.note);
    case "propose": return build("提出分工",t.plan);
    case "respond": if(["accept","decline"].includes(t.response))return build(t.response==="accept"?"接受提议":"未接受提议",t.note); break;
    case "claim": return build(t.replacesClaimId?"收窄认领":"认领范围",scope,t.note);
    case "release": return build("交还范围",scope,t.note);
  }
}
function work(e,d,target){
  const r=d.result;
  if(!published(r,target))return;
  const ticket=tag(r.ticketId),v=tag(r.deliveryVersion),last=r.lastVerification;
  if(!ticket || e.topic!==ticket)return;
  switch(d.operation){
    case "dispatch": return header("派发工单",ticket);
    case "start": return header("开始施工",ticket);
    case "rework": return header("开始返工",ticket,v);
    case "submit": if(v)return header("提交验收",ticket,v); break;
    case "review":{
      if(!published(last,target)||last.actor!==e.actor||!v||v!==last.testedVersion||!tag(last.id))return;
      const labels={pass:"通过",fail:"未通过",blocked:"受阻",unverified:"未核实"};
      if(!Object.hasOwn(labels,last.verdict))return;
      return header("独立验收",ticket,v)+"\n"+labels[last.verdict]+" · 记录 "+last.id+"（当时判定）";
    }
  }
}
function render(e,target,key){
  if(e.actor!==target.hostId||!inProject(target.workspaceDir,e)||!published(e,target)||!published(e.data,target))return;
  const d=e.data;
  if(d.protocol==="exo.project-room.v1"){
    const m=d.message;
    if(!published(m,target)||m.fromId!==key||m.kind!=="group"||e.topic!=="project-room"||!plain(m.text))return;
    return header("在项目群发言")+"\n"+plain(m.text,6000);
  }
  if(d.participantSessionId!==target.sessionId)return;
  if(d.protocol==="exo.project-team.v1")return decision(d,target);
  if(["exo.work-activity.v1","exo.ticket-receipt.v1"].includes(d.protocol))return work(e,d,target);
  if(d.protocol==="exo.project-finding.v1"){
    const f=d.finding;
    if(!published(f,target)||!tag(f.ticketId)||e.topic!==f.ticketId||!plain(f.summary))return;
    const labels={started:"开始复验",observed:"初步发现",blocked:"报告阻塞",resolved:"解除阻塞"};
    if(Object.hasOwn(labels,f.stage))return header(labels[f.stage],f.ticketId,tag(f.testedVersion))+"\n"+plain(f.summary);
  }
}

export function sessionActivity(source,target){
  if(!source||!target||typeof target.workspaceDir!=="string"||!isAbsolute(target.workspaceDir)||
     typeof source.workspaceDir!=="string"||!isAbsolute(source.workspaceDir)||
     !sameWorkspace(source.workspaceDir,target.workspaceDir)||!Array.isArray(source.events)||
     !["antigravity","dsh"].includes(target.hostId)||!knownSession(target))return [];
  const key=keyOf(target.hostId,target.sessionId),matched=[];
  for(const e of source.events) {
    if(!e || !tag(e.id) || typeof e.recordedAt!=="string" || !Number.isFinite(Date.parse(e.recordedAt)))continue;
    const text=render(e,target,key);
    if(text)matched.push({key:e.id,at:e.recordedAt,text,
      order:Number.isSafeInteger(e.seq)?e.seq:Number(/^ev-(\d+)$/.exec(e.id)?.[1]||0)});
  }
  // Timestamps can tie. Preserve the original timeline order even if the
  // supplying view is reversed or receives an additional same-second entry.
  matched.sort((a,b)=>a.order-b.order || (a.key<b.key?-1:a.key>b.key?1:0));
  return matched.map(({key,at,text})=>({key,at,text}));
}
