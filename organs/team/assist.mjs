// A preflight only. The daemon never accepts a prompt or starts a process.
import { check, digest, only } from "./common.mjs";
import { resume } from "./resume.mjs";

export async function checkAssist(api, input, coordination, allowed) {
  only(input, ["ticketId","ticketRef"]);
  const {actor,sessionId,ws:workspaceDir,directionRef}=api;
  check(api.team?.latest && coordination.directions?.length,
    "项目尚无机主方向。请先在项目内用 direction 记录机主明确给出的方向，再由本会话用 align 对齐。");
  check(["antigravity","codex"].includes(actor) && typeof sessionId==="string" &&
    /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(sessionId) &&
    coordination.alignmentScope==="session" && coordination.needsAlignment===false,
    "请先在发起试做的原会话中用 resume 接班，再用 align 对齐当前方向。");
  check(typeof input.ticketId==="string" && /^T-\d{4,12}$/.test(input.ticketId) &&
    typeof input.ticketRef==="string" && /^[a-f0-9]{24}$/.test(input.ticketRef),"请明确本次工单和版本指纹。");
  const {ticket}=await resume(api,workspaceDir,{ticketId:input.ticketId});
  check(ticket?.ticketId===input.ticketId && ticket.ticketRef===input.ticketRef &&
    (ticket.column==="in-progress" || (ticket.column==="in-review" &&
      ticket.integrity==="matched" && ticket.directionCurrent===true && !ticket.stale)),
    "工单未在开发中或待验版本已变化。请重新接班并核对范围。");
  api.assertCurrent();
  check(allowed?.(workspaceDir)===true,"当前策略未允许这个项目调用反重力。");
  return {workspaceDir,actor,actorRef:digest(JSON.stringify([actor,sessionId])),directionRef,
    alignmentScope:"session",ticketId:ticket.ticketId,ticketRef:ticket.ticketRef,action:"assist_check",
    eligible:true,launched:false};
}
