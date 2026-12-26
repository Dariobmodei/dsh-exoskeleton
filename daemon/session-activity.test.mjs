import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {sessionActivity} from "./session-activity.mjs";
import {getSessionHistory} from "./session-visible-history.mjs";
import {keyOf} from "./project-room-feed.mjs";
import {applyPlan} from "../organs/team/participation.mjs";
const {test}=process.env.VITEST?await import("vitest"):await import("node:test");
const ws=join(tmpdir(),"left","同名"),other=join(tmpdir(),"right","同名"),sid=randomUUID(),wrong=randomUUID();
const target={hostId:"antigravity",sessionId:sid,workspaceDir:ws};
const now="2026-01-02T03:04:05.000Z", ticket="T-0017";
const source=events=>({workspaceDir:ws,events});
const visible=events=>sessionActivity(source(events),target);
const e=(n,data={},extras={})=>({id:"ev-"+n,seq:n,actor:target.hostId,kind:"sync",topic:"project-team",
  recordedAt:now,summary:"private-raw",data:{participantSessionId:sid,...data},...extras});
const team=(n,row={})=>e(n,{protocol:"exo.project-team.v1",team:{action:"discuss",note:"M"+n,...row}});
const room=n=>e(n,{protocol:"exo.project-room.v1",participantSessionId:undefined,
  message:{fromId:keyOf(target.hostId,sid),text:"M"+n,kind:"group",targets:[{summary:"private-target"}]}},
  {topic:"project-room"});
const finding=n=>e(n,{protocol:"exo.project-finding.v1",finding:{ticketId:ticket,stage:"observed",testedVersion:"v1",
  summary:"M"+n,evidence:{private:"private-evidence"}}},{topic:ticket,kind:"ticket"});
const work=n=>e(n,{protocol:"exo.work-activity.v1",operation:"review",result:{ticketId:ticket,deliveryVersion:"v1",
  raw:"private-result",lastVerification:{id:"qa-1",actor:target.hostId,testedVersion:"v1",verdict:"fail",
  operations:["private-steps"],report:"private-report"}}},{topic:ticket});
const letter={deliveryId:"SD-1",targetHostId:target.hostId,targetSessionId:sid,workspaceDir:ws,
  message:"只是一封信",createdAt:"2026-01-01"};
const deps=(events=[],extra={})=>({dirs:[ws,other],projectActivity:dir=>{
  assert.equal(dir,ws);return source(events);
},...extra});

test("工作记录只读固定协议与白名单，不输出项目路径、私有详情或全局摘要",()=>{
  const rows=[team(1,{action:"direction",source:"direct-user",summary:"主方向",quote:"原文"}),
    team(2,{action:"align",note:"对齐"}),team(3,{note:"保留正常说明 C:\\Test Folder\\private-file.txt"}),
    team(4,{action:"propose",plan:"公开方案"}),team(5,{action:"respond",response:"decline",note:"调整方案"}),
    team(6,{action:"claim",scope:"src/",note:"范围有限"}),team(7,{action:"release",note:"已结束"}),
    finding(8),work(9),room(10)];
  const before=structuredClone(rows),activity=visible(rows);
  assert.equal(activity.length,rows.length);
  assert.deepEqual(rows,before);
  const text=activity.map(x=>x.text).join("\n");
  assert.match(text,/登记机主方向.*\n主方向\n原文/);
  assert.match(text,/保留正常说明.*本机路径已省略/);
  assert.match(text,/独立验收.*v1】\n未通过.*当时判定/);
  assert.match(text,/未接受提议/);assert.match(text,/在项目群发言/);
  assert.doesNotMatch(JSON.stringify(activity),/private-|Test Folder|participantSessionId|toolCallId/);
  assert.deepEqual(visible([team(1,{action:"direction",source:"unknown"}),team(2,{action:"unknown"}),
    e(3,{protocol:"other",team:{action:"discuss",note:"private-note"}}),
    {...room(4),topic:"other"}, {...finding(5),topic:"T-0018"}, {...work(6),topic:"T-0018"}]),[]);
});

test("显式私有、内部、隐藏、工具或仅限配对端的任何一层记录均拒绝",()=>{
  const markers=[{private:true},{hidden:true},{visible:false},{internal:true},{isThinking:true},{isReasoning:true},
    {channel:"analysis"},{visibility:"private"},{visibility:"internal"},{recipient:"tool"},{toolCallId:"x"},
    {arguments:{text:"private"}},{replyChannel:"paired_mobile"},{mobileTurn:{}},{mobileDirect:true},{mobileReply:{}},
    {pairedMobileTurn:{}},{metadata:{hidden:true}},{metadata:{private:true}},{metadata:{channel:"analysis"}}];
  for(const [make,name] of [[team,"team"],[room,"message"],[finding,"finding"],[work,"result"]]){
    for(const item of markers){
      for(const level of ["event","data","record",...(name==="result"?["verdict"]:[])]){
        const row=make(1);
        const dest=level==="event"?row:level==="data"?row.data:level==="record"?row.data[name]:row.data[name].lastVerification;
        Object.assign(dest,item);
        assert.equal(visible([row]).length,0,[name,level,JSON.stringify(item)].join(" "));
      }
    }
  }
});

test("端、会话、原项目和声明身份必须同属一人，拒绝自相矛盾的来源",()=>{
  for(const [make,name] of [[team,"team"],[room,"message"],[finding,"finding"],[work,"result"]]){
    const changes=[{actor:"dsh"},{sessionId:wrong},{hostId:"dsh"},{fromHost:"codex"},{fromSessionId:wrong},
      {workspaceDir:other},{participantSessionId:wrong},{metadata:{workspaceDir:other}},{metadata:{sessionId:wrong}}];
    for(const item of changes){
      for(const level of ["event","data","record"]){
        const row=make(1);
        Object.assign(level==="event"?row:level==="data"?row.data:row.data[name],item);
        assert.equal(visible([row]).length,0,[name,level,JSON.stringify(item)].join(" "));
      }
    }
  }
  assert.deepEqual(sessionActivity(source([team(1)]),{...target,workspaceDir:other}),[]);
  assert.deepEqual(sessionActivity(source([team(1)]),{...target,hostId:"dsh"}),[]);
  assert.deepEqual(sessionActivity(source([team(1)]),{...target,sessionId:wrong}),[]);
  const missing=team(1);delete missing.data.participantSessionId;
  const noPerson=room(2);delete noPerson.data.message.fromId;
  const wrongProof=work(3);wrongProof.data.result.lastVerification.actor="dsh";
  const stale=work(4);stale.data.result.lastVerification.testedVersion="old";
  assert.deepEqual(visible([missing,noPerson,wrongProof,stale]),[]);
});

test("与旧版反重力生命周期一致的有限会话号可以归属，拒绝流和路径别名",()=>{
  for(const [hostId,sessionId] of [["antigravity","conv-root-001"],["dsh","s:qa-42"]]){
    const row=team(1);row.actor=hostId;row.data.participantSessionId=sessionId;
    assert.equal(sessionActivity(source([row]),{...target,hostId,sessionId}).length,1);
  }
  for(const sessionId of ["ws:1","strm_1","../local","UPPER","con","alias..x","none."]){
    const row=team(1);row.data.participantSessionId=sessionId;
    assert.equal(sessionActivity(source([row]),{...target,sessionId}).length,0);
  }
});

test("原生可见记录优先，原生目标明确冲突时绝不回落项目或其他会话",async()=>{
  const events=[team(1)];
  let fallback=0;
  const provider={...target,ok:true,rows:[{pos:1,role:"user",phase:"user",text:"原生正文"}]};
  const api=packet=>deps(events,{readAgHistory:async()=>packet,projectActivity:()=>{fallback++;return source(events);}});
  const page=await getSessionHistory(target,api(provider));
  assert.equal(page.scope,"native");assert.deepEqual(page.messages.map(m=>m.text),["原生正文"]);
  for(const row of [{workspaceDir:other},{sessionId:wrong},{hostId:"dsh"},{ok:false,reason:"session_mismatch"},
    {ok:false,reason:"stale_source"},{ok:false,reason:"workspace_mismatch"},
    {ok:false,reason:"source_changed"},{rows:[{...provider.rows[0],hidden:true}]}]){
    const rejected=await getSessionHistory(target,api({...provider,...row}));
    assert.equal(rejected.ok,false);assert.deepEqual(rejected.messages,[]);
  }
  assert.equal(fallback,0);
  const empty=await getSessionHistory(target,api({...provider,rows:[]}));
  assert.equal(empty.scope,"relay");assert.equal(empty.messages.length,1);
  assert.equal(empty.historyAccess.state,"no_public_text");
});

test("同秒连续翻页以原时间线序号定位，更新与来源顺序改变不会漏读或重复",async()=>{
  const events=Array.from({length:58},(_,i)=>team(i+1));
  const read=cursor=>getSessionHistory({...target,cursor},deps(events));
  const last=await read();
  assert.equal(last.messages.length,24);
  const anchor=last.nextCursor;
  events.push(team(59));events.reverse();
  const middle=await read(anchor);
  assert.equal(middle.messages.length,24);
  const first=await read(middle.nextCursor);
  assert.equal(first.messages.length,10);
  assert.equal(first.nextCursor,undefined);
  const combined=[...first.messages,...middle.messages,...last.messages];
  assert.equal(new Set(combined.map(x=>x.id)).size,58);
  assert.deepEqual(combined.map(m=>m.text.split("\n").at(-1)),Array.from({length:58},(_,i)=>"M"+(i+1)));
  for(const delta of [{hostId:"dsh"},{sessionId:wrong},{workspaceDir:other}]){
    const invalid=await getSessionHistory({...target,cursor:anchor,...delta},{dirs:[ws,other],projectActivity:d=>({workspaceDir:d,events})});
    assert.equal(invalid.reason,"cursor_mismatch");assert.deepEqual(invalid.messages,[]);
  }
});

test("往来翻页时再次检查提供者，换目录、错号和新原生来源不能复用旧页码",async()=>{
  const events=Array.from({length:30},(_,i)=>team(i+1));
  const {nextCursor}=await getSessionHistory(target,deps(events));
  const t={...target,cursor:nextCursor};
  for(const reply of [{ok:false,reason:"session_mismatch"},{ok:true,...target,workspaceDir:other,rows:[]},
    {ok:true,...target,rows:[{pos:1,role:"user",phase:"user",text:"新原生"}]}]){
    const page=await getSessionHistory(t,deps(events,{readAgHistory:async()=>reply}));
    assert.equal(page.ok,false);
    assert.deepEqual(page.messages,[]);
  }
  for(const state of ["source_changed","workspace_mismatch","transcript_mismatch","workspace_uncertain","invalid_reference"]){
    const page=await getSessionHistory(target,deps(events,{describeHistory:()=>({state}),readAgHistory:async()=>null}));
    assert.equal(page.historyAccess.state,state);
    assert.deepEqual(page.messages,[]);
  }
});

test("单向往来不足以把未声明项目的会话摘要绑定到所选项目",async()=>{
  const sent={...letter,deliveryId:"SD-2",fromHost:target.hostId,fromSessionId:sid,targetHostId:"codex",targetSessionId:wrong};
  const ack={...letter,ackedAt:now,ackedBy:target.hostId,ackedSessionId:sid,ackEvidence:"本人签收"};
  const run=(letters,conversation={id:sid,summary:"未注明项目的摘要"})=>getSessionHistory(target,deps([team(1)],{
    getAntigravityApi:()=>({getConversation:()=>conversation}),sessionRelay:{roomLetters:()=>letters}}));
  for(const list of [[],[letter],[sent],[ack],[letter,sent]]){
    const page=await run(list);
    assert.doesNotMatch(JSON.stringify(page),/未注明项目的摘要/);
    assert.ok(page.messages.some(x=>x.text.includes("M1")));
  }
  assert.ok((await run([ack,sent])).messages.some(x=>x.text.includes("未注明项目的摘要")));
  for(const item of [{hidden:true},{private:true},{visibility:"private"},{visible:false}]){
    const restricted=await run([ack,sent],{id:sid,workspaceDir:ws,summary:"不公开的摘要",...item});
    assert.doesNotMatch(JSON.stringify(restricted),/不公开的摘要/);
  }
  for(const rejected of [{workspaceDir:other},{id:wrong},{hostId:"dsh"}]){
    const page=await run([ack,sent],{id:sid,summary:"private",...rejected});
    assert.equal(page.reason,"session_mismatch");assert.deepEqual(page.messages,[]);
  }
});

test("旧口登记最小工作记录，写记录失败不重办工单，未实名不附加，也不生成请求回执",async()=>{
  let n=0;
  const entries=[];
  const api={actor:target.hostId,sessionId:sid,timeline:{append:e=>entries.push(e)}};
  const result=work(1).data.result;
  const execute=async()=>{n++;return result;};
  await applyPlan(api,"review",{},execute,true);
  assert.equal(n,1);assert.equal(entries.length,1);
  assert.equal(entries[0].data.protocol,"exo.work-activity.v1");
  assert.doesNotMatch(JSON.stringify(entries),/private-|requestId|operations/);
  await applyPlan({...api,sessionId:undefined},"review",{},execute,true);
  await applyPlan(api,"review",{},execute,false);
  await applyPlan(api,"dispatch",{},execute,true);
  assert.equal(entries.length,1);
  const recovered=await applyPlan({...api,timeline:{append(){throw Error("private-detail");}}},"submit",{},execute,true);
  assert.match(recovered.activityNotice,/勿重复提交/);assert.equal(n,5);
  assert.doesNotMatch(recovered.activityNotice,/private-detail/);
});
