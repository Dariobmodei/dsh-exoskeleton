// Purely synthetic room, no native host process, requests, or history calls.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createProjectRoom } from "./project-room.mjs";
import { keyOf } from "./project-room-feed.mjs";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
const ag="antigravity";
function exercise(title,fn){
  test(title,async()=>{
    const base=resolve(tmpdir()),home=mkdtempSync(join(base,"exo-locate-"));
    const a=join(home,"one","same"),b=join(home,"two","same"),sid=randomUUID(),id=keyOf(ag,sid);
    const rows=new Map([[a,[]],[b,[]]]),letters=new Map([[a,[]],[b,[]]]);
    const hostRows=new Map([[ag,[]],["codex",[]],["dsh",[]]]);
    const activity=(dir,host=ag)=>rows.get(dir).push({id:randomUUID(),workspaceDir:dir,recordedAt:new Date().toISOString(),
      kind:"sync",actor:host,data:{protocol:"exo.project-team.v1",participantSessionId:sid,team:{action:"discuss",note:"原会话发言"}}});
    const relay={
      listAllSessions:async({hostId})=>({sessions:hostRows.get(hostId)}),roomLetters:ws=>letters.get(ws),
      sendToSession(){assert.fail("查位置不能投递");},ackDelivery(){assert.fail("查位置不能签收");},
      readHistory(){assert.fail("查位置不能加载历史");},
    };
    const r=createProjectRoom({exoHome:home,workspaces:()=>({workspaces:[a,b].map(dir=>({workspaceDir:dir,name:"same"}))}),
      resolveProject:async workspaceDir=>({ok:true,workspaceDir,kernel:{getChassis:()=>({timeline:{
        readView:()=>rows.get(workspaceDir),append(){assert.fail("定位时禁止写时间线");}
      }})}}),getRelay:()=>relay,getCodex:()=>({listCodexMobile:async()=>({sessions:hostRows.get("codex")})}),
      allowed(){assert.fail("不应启动执行");}});
    const open=(extra={},auth={})=>r.run({action:"conversation",workspaceDir:a,participantId:id,...extra},auth);
    try {await fn({a,b,sid,id,activity,rows,letters,hostRows,open,run:r.run});}
    finally {if(dirname(home)===base)rmSync(home,{recursive:true,force:true});}
  });
}
exercise("反重力仅被点名、现有旧编号或未签收不能证明归属，签过的原件可查",async({a,b,sid,rows,letters,open,activity,hostRows})=>{
  const letter={deliveryId:"SD-frozen",message:"测试原件",fromHost:"codex",createdAt:"2026-12-24T00:00:00Z",
    workspaceDir:a,targetHostId:ag,targetSessionId:sid};
  letters.get(a).push(letter);
  rows.get(a).push({kind:"sync",topic:"unbinding",id:"mere-id",actor:ag,recordedAt:letter.createdAt,
    data:{participantSessionId:sid}});
  assert.equal((await open()).ok,false);
  Object.assign(letter,{ackedAt:letter.createdAt,ackedSessionId:randomUUID(),ackedBy:ag,ackEvidence:"其他会话"});
  assert.equal((await open()).ok,false);
  letter.ackedSessionId=sid;
  const byLetter=await open({messageId:letter.deliveryId});
  assert.ok(byLetter.ok && byLetter.source==="project" && byLetter.notice.includes("尚未确认"));
  assert.equal(byLetter.conversation.workspaceDir,a);
  activity(b);
  assert.equal((await open()).reason,"member_ambiguous");
  hostRows.set(ag,[{id:sid,workspaceDir:b,title:"同名"}]);
  const live=await open();
  assert.equal(live.source,"session");
  assert.ok(live.otherWorkspace && live.conversation.workspaceDir===b);
});
exercise("原生的归档、冲突与旧投影不能用较早的项目发言覆盖",async({a,b,activity,sid,open,hostRows})=>{
  activity(a);
  const good={id:sid,workspaceDir:b};
  for(const change of [{archived:true},{status:"ARCHIVED"},{source:"host_state"},{cwd:a},
    {sessionId:randomUUID()},{conversationId:randomUUID()},{hostId:"codex"},{workspaceDir:"relative"}]){
    hostRows.set(ag,[{...good,...change}]);
    assert.equal((await open()).ok,false);
  }
  hostRows.set(ag,[good,{...good,workspaceDir:a}]);
  assert.equal((await open()).reason,"member_ambiguous");
  hostRows.set(ag,[]);
  assert.equal((await open()).source,"project");
});
exercise("三宿主同名同号仍各自定位，非当事人、跨群、过期原会话与参与者均拒绝",async({a,b,sid,id,activity,hostRows,open,rows,run})=>{
  for(const hostId of [ag,"codex","dsh"]){
    activity(a,hostId);
    hostRows.set(hostId,[{id:sid,workspaceDir:hostId===ag?b:a,title:"同名"}]);
  }
  for(const hostId of [ag,"codex","dsh"]){
    const participantId=keyOf(hostId,sid),messageId=rows.get(a).find(r=>r.actor===hostId).id;
    const found=await open({participantId,messageId},{deviceId:"isolated"});
    assert.equal(found.conversation.hostId,hostId);
    assert.equal(found.conversation.sessionId,sid);
    assert.equal(found.otherWorkspace,hostId===ag);
    assert.ok(!found.messages && !found.history);
  }
  assert.equal((await open({actor:ag,sessionId:sid})).status,403);
  assert.equal((await open({actor:ag,sessionId:sid},{deviceId:"isolated"})).status,403);
  assert.equal((await open({messageId:rows.get(a)[1].id})).reason,"member_mismatch");
  assert.equal((await open({workspaceDir:b,messageId:rows.get(a)[0].id})).reason,"member_mismatch");
  assert.equal((await open({messageId:"",text:"unexpected"})).status,400);
  const pub=await run({action:"history",workspaceDir:a,actor:ag,sessionId:sid});
  assert.ok(!JSON.stringify(pub).includes(sid) && !JSON.stringify(pub).includes("two"));
  assert.equal((await open({participantId:id,workspaceDir:"@all"})).conversation.workspaceDir,b);
  for(const h of ["codex","dsh"]){
    hostRows.set(h,[]);
    assert.equal((await open({participantId:keyOf(h,sid)})).ok,false);
  }
});
