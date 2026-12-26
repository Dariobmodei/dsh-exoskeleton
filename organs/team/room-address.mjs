// A participant can address peers in their own project through project-team.
// Only the in-process adapter may attach this symbol. Neither JSON nor a mobile
// payload can supply an authenticated project participant or a callback.
import { check, only, digest } from "./common.mjs";
import { priorContacts, roomMessageId } from "./room-attention.mjs";

const capability=Symbol("project-participant-address");
const valid=p=>typeof p?.id==="string" && /^p-[a-f0-9]{22}$/.test(p.id);
export function forParticipant(api,action,global,notify) {
  const sending=notify!==undefined;
  if(sending) {
    check(action==="room_send" && !global && api.ws!=="@all","只可明确点名当前项目群内的同伴。");
    only(notify,["mode","recipients"]);
    const rows=notify.recipients;
    check(notify.mode==="insert" && Array.isArray(rows) && rows.length>=1 && rows.length<=4,
      "请选择当前项目一至四位同伴，并明确 notify.mode=insert。");
    for(const row of rows) {
      only(row,["id","ref","confirmAfter"]);
      if (row.confirmAfter!==undefined) check(roomMessageId(row.confirmAfter),"请核对上一条本人的同伴点名原件。");
      check(valid(row)&&typeof row.ref==="string"&&/^[a-f0-9]{32}$/.test(row.ref),
        "请从本群原件中选取成员的 address，不可猜测会话。");
    }
    check(new Set(rows.map(p=>p.id)).size===rows.length,"同一成员只能点名一次。");
    check(api.team && (!api.team.latest ||
      api.team.confirmedSessions.has(JSON.stringify([api.actor,api.sessionId]))),
      "请在原会话核对并对齐最新方向后再点名。");
  }
  if(global || (action!=="room_history" && !sending))return {};
  return { [capability]:{
    actor:api.actor,sessionId:api.sessionId,ws:api.ws,directionRef:api.directionRef,
    selections:sending?notify.recipients.map(({id,ref,confirmAfter})=>({id,ref,
      ...(confirmAfter?{confirmAfter}:{})})):null,
    previous:()=>priorContacts(api),
    assertCurrent:()=>api.assertCurrent(),
  }};
}
export function addressing(input,me,members,enabled) {
  const auth=input[capability];
  if(!auth || input.workspaceDir==="@all" || input.workspaceDir!==auth.ws ||
      input.actor!==auth.actor || input.sessionId!==auth.sessionId) return null;
  const ids=new Map();
  if(enabled)for(const p of members){
    if (p.id===me || !valid(p) || !p.canSend)continue;
    // Bind only to the selected peers, so unrelated arrivals do not invalidate
    // a draft. Never include the host's native path or private title in a hint.
    const ref=digest(JSON.stringify(["project-room-v1",auth.ws,auth.directionRef,me,p.id,
      p.hostId,p.sid,p.nativeDir||"",p.workspaceDir||""])).slice(0,32);
    ids.set(p.id,{id:p.id,ref});
  }
  const selections=auth.selections;
  let previous;
  const prior=id=>(previous??=auth.previous()).get(id);
  return {
    address:id=>ids.get(id), selections, targetIds:selections?.map(row=>row.id),
    prior,
    verify(){
      check(enabled && selections && selections.every(({id,ref})=>ids.get(id)?.ref===ref),
        "成员、项目或方向已变化，未发出。请重新查本群并明确点名。");
      for(const row of selections) {
        const last=prior(row.id);
        check(!last || row.confirmAfter===last,
          "该同伴近期还有未签收的点名 "+last+"。请按原件查回，不要反复提醒。如确需插入新的独立内容，核对后在该收件项添加 confirmAfter。");
        check(!row.confirmAfter || row.confirmAfter===last,
          "上一条点名状态已变化，未插入。请重新查群，并决定是否还需要提醒。");
      }
      auth.assertCurrent();
    },
  };
}
