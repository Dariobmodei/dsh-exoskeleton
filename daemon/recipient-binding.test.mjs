// Synthetic project-team identities, exact local recipients and an ephemeral
// timeline. No native host, installed client, user data or external service.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { participantChannel } from "../organs/team/channels.mjs";
import { createProjectRoom } from "./project-room.mjs";
import { keyOf } from "./project-room-feed.mjs";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
const old="2000-01-01T00:00:00.000Z";
const active=()=>new Date().toISOString();
const notify=(...rows)=>({mode:"insert",recipients:rows.map(p=>p.address||p)});
const actorKey=(host,id)=>JSON.stringify([host,id]);
const peer=(list,who)=>list.participants.find(p=>p.id===who.id);
const sid=()=>randomUUID();
const row=(id,dir,hostId="codex")=>({id,sessionId:id,workspaceDir:dir,hostId,
  title:"私人标题",updatedAt:old,runState:"RUN_STATE_IDLE"});
const group=(name,fn)=>test(name,async()=>{
  const home=mkdtempSync(join(tmpdir(),"room-recipients-"));
  const a=join(home,"甲","同名"),b=join(home,"乙","同名");
  for (const d of [a,b]) mkdirSync(d,{recursive:true});
  const f={home,a,b,rows:[],sent:[],events:new Map([[a,[]],[b,[]]]),letters:new Map([[a,[]],[b,[]]]),
    direction:"direction-1",confirmed:new Set(),incomplete:false};
  f.identity=(actor,sessionId,dir=a)=>{
    f.rows.push(row(sessionId,dir,actor));
    f.confirmed.add(actorKey(actor,sessionId));
    return {actor,sessionId,id:keyOf(actor,sessionId)};
  };
  f.me=f.identity("antigravity",sid());
  f.co=f.identity("codex",sid());
  f.other=f.identity("codex",sid(),b);
  f.ds=f.identity("dsh","sample-dsh");
  f.record=(who,dir=a,action="align")=>{
    const {actor,sessionId}=who;
    f.events.get(dir).push({id:sid(),workspaceDir:dir,actor,kind:"sync",recordedAt:active(),
      data:{protocol:"exo.project-team.v1",participantSessionId:sessionId,team:{action,note:"本人确认项目"}}});
  };
  const relay={
    listAllSessions:async({hostId})=>({sessions:f.rows.filter(r=>r.hostId===hostId)}),
    roomLetters:ws=>f.letters.get(ws),
    sendToSession:async input=>{
      f.sent.push(input);
      assert.equal(input.targetHostId,"dsh");
      const deliveryId="DS-"+sid();
      return {ok:true,targetHostId:"dsh",targetSessionId:input.targetSessionId,deliveryId,deliveryStatus:"sent_live",
        roomReceipt:{deliveryId,state:"acknowledged",sessionId:input.targetSessionId,summary:"已收，不回复"}};
    }
  };
  const codex={
    listCodexMobile:async()=>{
      f.onRead?.();
      return {ok:true,directoryComplete:!f.incomplete,sessions:f.rows.filter(r=>r.hostId==="codex")};
    },
    sendCodexMobile:async input=>{
      f.sent.push(input);
      await f.onSend?.();
      return {ok:true,sessionId:input.sessionId,hostId:"codex",deliveryId:"CO-"+sid(),wakeState:"inserted"};
    }
  };
  f.restart=()=>{f.room=createProjectRoom({exoHome:home,scriptPath:join(home,"exo-room.mjs"),
    workspaces:()=>({workspaces:[a,b].map(workspaceDir=>({workspaceDir,name:"同名"}))}),
    resolveProject:async workspaceDir=>{
      const list=f.events.get(workspaceDir);
      const timeline={readAll:()=>structuredClone(list),append:data=>{
        list.push(structuredClone({...data,id:sid(),recordedAt:active(),workspaceDir}));
      }};
      return {ok:true,workspaceDir,kernel:{getState:()=>({workspaceDir}),getChassis:()=>({timeline})}};
    },getRelay:()=>relay,getCodex:()=>codex,allowed:()=>!f.paused});};
  f.restart();
  f.run=(action,extra={},paired={})=>f.room.run({action,workspaceDir:a,...extra},paired);
  f.channel=async(who,action,args={},ws=a)=>{
    const original=f.direction;
    const api={actor:who.actor,sessionId:who.sessionId,ws,directionRef:original,team:{latest:true,confirmedSessions:f.confirmed},
      assertCurrent:()=>assert.equal(f.direction,original,"方向已变化")};
    return (await participantChannel(api,action,args,{room:input=>f.room.run(input)})).room;
  };
  f.read=(who=f.me,ws=a)=>f.channel(who,"room_history",{},ws);
  f.send=(notify,extra={},sender=f.me,ws=a)=>f.channel(sender,"room_send",
    {text:"原会话共享的原文",requestId:"one",...(notify?{notify}:{}),...extra},ws);
  try { await fn(f); }
  finally { rmSync(home,{recursive:true,force:true}); }
});

const markers=(...people)=>Object.fromEntries(people.map(p=>[p.id,p.recipientRef]));
const target=(...people)=>({text:"本次只通知确认名单",requestId:sid(),targets:people.map(p=>p.id),recipientRefs:markers(...people)});
const invite=p=>({requestId:sid(),participantId:p.id,recipientRefs:markers(p)});
const native=(f,actor)=>f.rows.find(p=>p.hostId===actor.actor&&p.sessionId===actor.sessionId);
const changed=async action=>{
  const r=await action;
  assert.equal(r.ok,false);
  assert.equal(r.reason,"roster_changed",r.error);
};

group("标记和能力只在机主的项目历史中返回，跨宿主同号不可互换",async f=>{
  const other=f.identity("dsh",f.co.sessionId);
  const room=await f.run("history"),phone=await f.run("history",{},{deviceId:"paired-one"});
  assert.equal(room.recipientRefsSupported,true);
  assert.equal(phone.recipientRefsSupported,true);
  for(const p of [...room.participants,...room.candidates]) {
    assert.match(p.recipientRef,/^[a-f0-9]{32}$/);
    assert.equal(p.recipientRef,[...phone.participants,...phone.candidates].find(x=>x.id===p.id).recipientRef);
  }
  const a=peer(room,f.co),b=peer(room,other);
  assert.notEqual(a.recipientRef,b.recipientRef);
  await changed(f.run("send",{...target(a),recipientRefs:{[a.id]:b.recipientRef}}));
  const agent=await f.read();
  assert.doesNotMatch(JSON.stringify(agent),/recipientRef/);
  assert.ok(peer(agent,f.co).address);
  const raw=await f.run("send",{...target(a),actor:f.me.actor,sessionId:f.me.sessionId});
  assert.equal(raw.status,403);
  assert.equal(f.sent.length,0);
});
group("总群出现活跃到闲置、邀请时已经入群，也明确要求刷新名单",async f=>{
  native(f,f.co).runState="RUN_STATE_RUNNING";
  const all=await f.run("history",{workspaceDir:"@all"});
  const p=peer(all,f.co);assert.ok(p);
  native(f,f.co).runState="RUN_STATE_IDLE";
  await changed(f.run("send",{...target(p),workspaceDir:"@all"}));
  const list=await f.run("history"),guest=list.candidates.find(p=>p.id===f.other.id);
  f.record(f.other);
  await changed(f.run("join",invite(guest)));
  assert.equal(f.sent.length,0);
});

group("全群或点名时同一原会话转到另一个同名项目，连同其余目标都不投",async f=>{
  f.record(f.co);
  const room=await f.run("history");
  const selected=peer(room,f.co),full={...target(...room.participants),broadcast:true};
  native(f,f.co).workspaceDir=f.b;
  await changed(f.run("send",full));
  await changed(f.run("send",target(selected),{deviceId:"synthetic-phone"}));
  const after=await f.run("history");
  assert.notEqual(peer(after,f.co).recipientRef,selected.recipientRef);
  assert.equal(f.sent.length,0);
  assert.ok(!after.messages.some(m=>m.kind==="group"));
});
group("只改标题和时间仍允许投递。服务重建后同号同件可查，换标记或删标记拒绝",async f=>{
  f.record(f.co);
  const device={deviceId:"synthetic-phone"};
  const list=await f.run("history");
  const draft=target(peer(list,f.co),peer(list,f.ds));
  Object.assign(native(f,f.co),{title:"更新名字",updatedAt:active()});
  const first=await f.run("send",draft,device);
  assert.ok(first.ok);assert.equal(f.sent.length,2);
  assert.doesNotMatch(JSON.stringify(first),/recipientRef/);
  native(f,f.co).workspaceDir=f.b;
  f.restart();
  const replay=await f.run("send",{...draft,recipientRefs:Object.fromEntries(Object.entries(draft.recipientRefs).reverse())},device);
  assert.equal(replay.replay,true);assert.equal(replay.message.id,first.message.id);
  assert.equal((await f.run("send",{...draft,recipientRefs:undefined},device)).ok,false);
  const current=peer(await f.run("history"),f.co);
  assert.equal((await f.run("send",{...draft,recipientRefs:{...draft.recipientRefs,[f.co.id]:current.recipientRef}},device)).ok,false);
  assert.equal(f.sent.length,2);
  const exact=await f.run("history",{messageId:first.message.id});
  assert.equal(exact.recipientRefsSupported,true);
  assert.doesNotMatch(JSON.stringify(exact.messages),/recipientRef/);
});
group("邀请冻结原生项目，候选改归属拒绝。成功邀请同号回读不再次提醒",async f=>{
  const pick=room=>room.candidates.find(p=>p.id===f.other.id);
  const p=pick(await f.run("history"));
  const c=join(f.home,"丙","同名");mkdirSync(c,{recursive:true});
  native(f,f.other).workspaceDir=c;
  await changed(f.run("join",invite(p)));
  assert.equal(f.sent.length,0);
  native(f,f.other).workspaceDir=f.b;
  const draft=invite(p),first=await f.run("join",draft);
  assert.ok(first.ok);assert.equal(f.sent.length,1);
  native(f,f.other).workspaceDir=c;
  f.restart();
  const replay=await f.run("join",draft);
  assert.equal(replay.replay,true);assert.equal(replay.message.id,first.message.id);
  assert.equal(f.sent.length,1);
});
group("不接受截断、额外、空或跨群标记。无标记的旧端仍按原有约束发送",async f=>{
  f.record(f.co,f.b);
  const room=await f.run("history"),co=peer(room,f.co),ds=peer(room,f.ds);
  const other=peer(await f.run("history",{workspaceDir:f.b}),f.co);
  assert.ok(other);
  for (const recipientRefs of [null,[],{},true,markers(co,ds),markers(ds),markers(other),
    {[co.id]:null},{[co.id]:123},{[co.id]:"x".repeat(32)},{"short":co.recipientRef}])
    await changed(f.run("send",{...target(co),recipientRefs}));
  await changed(f.run("send",{...target(co,ds),recipientRefs:markers(co)}));
  assert.equal(f.sent.length,0);
  const old=await f.run("send",{text:"旧端无标记",requestId:sid(),targets:[co.id]});
  assert.ok(old.ok);assert.equal(f.sent.length,1);
  const wrong=await f.run("send",{text:"旧端仍需核对本群成员",requestId:sid(),targets:[f.other.id]});
  assert.equal(wrong.ok,false);assert.equal(f.sent.length,1);
});
