import assert from "node:assert/strict";
const { test: register } = process.env.VITEST ? await import("vitest") : await import("node:test");
const test = process.env.VITEST
  ? (name, run) => register(name, ctx => run({ after: fn => ctx.onTestFinished(fn) }))
  : register;
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createProjectRoom } from "./project-room.mjs";
import { mountProjectResumeRoutes } from "./project-resume.mjs";
import { mountMobileHostRoutes } from "./mobile-host-routes.mjs";
import { createE2eeStreamHandlers } from "./e2ee-stream-handlers.mjs";
import { mountSessionRelayRoutes } from "./session-relay.mjs";
import { mobileWorkspaceState, duringRead, duringCatalogRead } from "./mobile-workspace-read.mjs";

const log = (stage,n) => console.log("COUNTS",stage,JSON.stringify(n));
function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(),"mobile-reads-")));
  const dirs = [join(base,"a"),join(base,"b")];
  for(const d of dirs)mkdirSync(d);
  const n = {states:0,all:0,views:0,resolves:0,groups:0,letters:0,probe:0,catalog:0,shells:0};
  const sender = randomUUID();
  const event = (label,sid=sender) => ({id:randomUUID(),actor:"antigravity",kind:"sync",recordedAt:new Date().toISOString(),
    data:{protocol:"exo.project-team.v1",participantSessionId:sid,team:{action:"discuss",note:label}}});
  const records = new Map(dirs.map((d,i)=>[d,[event("test-"+i)]]));
  const state=d=>({workspaceDir:d,questions:[{questionId:"shared",question:"question "+dirs.indexOf(d)}],
    pendingApprovals:[{approvalId:"global",toolName:"Global"},{approvalId:"scoped",workspaceDir:d,toolName:"Scoped"}],
    blueprint:{scratchpad:[{id:"draft"}]},tickets:{columns:{inReview:[{ticketId:"T1"}]}},
    previews:{versions:[{versionId:"v1"}]},timelineTail:[]});
  const kernels = new Map(dirs.map(d=>{
    const timeline={readAll(){n.all++;return structuredClone(records.get(d));},readView(){n.views++;return records.get(d);},
      append(v){records.set(d,[...records.get(d),{...v,id:randomUUID(),recordedAt:new Date().toISOString()}]);}};
    return [d,{getState(){n.states++;return state(d);},getChassis:()=>({timeline})}];
  }));
  const getAllStateSnapshots=()=>dirs.map((d,i)=>({workspaceDir:d,primary:i===0,state:kernels.get(d).getState()}));
  const mounted=()=>({workspaces:dirs.map((d,i)=>({workspaceDir:d,name:"demo-"+i,isActive:i===0}))});
  const relay={
    async receiver(){n.probe++;return {ready:true,state:"ready"};},
    async listAllSessions(){n.catalog++;return {hosts:[],sessions:[]};},
    roomLetters(){n.letters++;return [];},
    roomLetterGroups(list){n.groups++;return new Map(list.map(d=>[d,[]]));},
  };
  const room=createProjectRoom({exoHome:base,workspaces:mounted,allowed:()=>true,getRelay:()=>relay,getCodex:()=>null,
    resolveProject:async d=>{n.resolves++;return {ok:true,workspaceDir:d,kernel:kernels.get(d)};}});
  const routes=new Map(),web={register(r){routes.set(r.path,r.handler);return ()=>routes.delete(r.path);}};
  const projectResume=mountProjectResumeRoutes(web,{exoHome:base,getAllStateSnapshots});
  const host=mountMobileHostRoutes(web,{
    checkAccess:()=>({ok:true}),disableHostProcessDiscovery:true,
    getConnectedShells(){n.shells++;return [{hostId:"dsh"}];},
    projectReceiver:room.receiver,getAllStateSnapshots,
    getStateSnapshot:()=>kernels.get(dirs[0]).getState(),getWorkspaceDir:()=>dirs[0],
    sendJson:(res,status,body)=>Object.assign(res,{status,body}),
  });
  const stream=createE2eeStreamHandlers({exoHome:base,sessionRelay:relay,projectReceiver:room.receiver,
    getActiveWorkspaceDir:()=>dirs[0],getAllStateSnapshots,projectResume,
    resolveWorkspaceEntry:async ({workspaceDir:d})=>({ok:true,workspaceDir:d,kernel:kernels.get(d)}),
    buildWorkspacesPayload(snaps){const rows=snaps||getAllStateSnapshots();
      return {activeWorkspaceDir:dirs[0],workspaces:rows.map(r=>({workspaceDir:r.workspaceDir,ticketCount:r.state.tickets.columns.inReview.length}))};}});
  const get=async endpoint=>{
    const res={};
    const url="/api/exoskeleton/mobile/"+endpoint;
    await routes.get(url.split("?")[0])({url,method:"GET",headers:{authorization:"Bearer synthetic"}},res);
    assert.equal(res.status,200);return res.body;
  };
  const attach=()=>stream.onSessionAttach({deviceId:"synthetic",paired:true,hostId:"auto",workspaceDir:dirs[0]});
  t.after(()=>{host.dispose();projectResume.dispose();rmSync(base,{recursive:true,force:true});});
  return {n,room,dirs,get,attach,records,event,projectResume,getAllStateSnapshots,host,stream,base,relay};
}

test("coalescing lasts one read, releases on rejection, and never captures a caller's later update",async()=>{
  let calls=0;
  const read=duringRead(()=>{if (++calls===1) throw Error("temporary");return calls;});
  const results=await Promise.allSettled([read(),read()]);
  assert.equal(calls,1);assert.ok(results.every(r=>r.status==="rejected"));
  assert.equal(await read(),2);
  assert.equal(await read(),3);
});

test("fresh and legacy kernels keep board counts and questions without enumerating unrelated plugins",()=>{
  const calls=[];
  const kernel={
    getChassis:()=>({getStateContributions:()=>Object.fromEntries(
      ["blueprint","previews","tickets","questions","unrelated"].map(k=>[k,()=>{calls.push(k);return [k];}])),
      timeline:{readView:()=>Array.from({length:60},(_,i)=>i),readAll:()=>assert.fail("unneeded clone")}}),
    listPendingMobileApprovals:ws=>[ws],
    getState:()=>assert.fail("full kernel state was requested"),
  };
  const status=mobileWorkspaceState(kernel,"A","status");
  assert.deepEqual(calls,["tickets","questions"]);
  assert.deepEqual(status.pendingApprovals,["A"]);
  calls.length=0;
  const attach=mobileWorkspaceState(kernel,"B","attach");
  assert.deepEqual(calls,["tickets","questions","blueprint","previews"]);
  assert.equal(attach.timelineTail.length,40);
  assert.equal(attach.timelineTail.at(-1),59);
  const fallback={questions:[{questionId:"legacy"}]};
  assert.equal(mobileWorkspaceState({getState:()=>fallback},"legacy","status"),fallback);
});

test("two simultaneous status and attach reads each reuse a single snapshot set",async t=>{
  const {n,get,attach}=fixture(t);
  await Promise.all([get("status"),get("status")]);
  assert.equal(n.states,2);
  n.states=0;
  await Promise.all([attach(),attach()]);
  assert.equal(n.states,2);
  assert.equal(n.catalog,1);
});

test("catalog coalescing never mixes hosts or scoped workspace queries",async()=>{
  const calls=[];
  const list=duringCatalogRead((hostId,workspaceDir)=>{
    calls.push([hostId,workspaceDir]);
    return [hostId,workspaceDir];
  });
  const result=await Promise.all([list("a","1"),list("a","2"),list("b","1"),list("a","1")]);
  assert.deepEqual(result,[["a","1"],["a","2"],["b","1"],["a","1"]]);
  assert.equal(calls.length,3);
  await list("a","1");
  assert.equal(calls.length,4);
});

test("snooze and resolution for one project do not hide a namesake in another",async t=>{
  const {host,projectResume,dirs,get,base,getAllStateSnapshots}=fixture(t);
  const [a,b]=dirs;
  assert.equal(projectResume.setQuestionSnooze({questionId:"shared"}).status,409);
  projectResume.setQuestionSnooze({workspaceDir:a,questionId:"shared"});
  const overview=projectResume.buildWorkspacesOverview();
  assert.deepEqual(overview.needHumanByProject.map(p=>p.questions[0].snoozed),[true,false]);
  assert.equal(overview.needHumanCount,1);
  const restart=mountProjectResumeRoutes({register:()=>()=>{}},{exoHome:base,getAllStateSnapshots});
  t.after(()=>restart.dispose());
  assert.equal(restart.isSnoozed("shared",a),true);
  assert.equal(restart.isSnoozed("shared",b),false);
  restart.setQuestionSnooze({workspaceDir:a,questionId:"shared",snoozed:false});
  assert.equal(restart.buildWorkspacesOverview().needHumanCount,2);
  const registryKey = Symbol.for("dsh-workbench-v2.remote-approval-registry");
  const previous=globalThis[registryKey], legacy=new Map();
  globalThis[registryKey]={
    recordResolved({workspaceDir,...rest}){legacy.set(rest.questionId,rest);},
    listResolved(){return [...legacy.values()];},
  };
  t.after(()=>{if(previous===undefined) delete globalThis[registryKey]; else globalThis[registryKey]=previous;});
  for (const workspaceDir of dirs) host.recordResolvedApproval({workspaceDir,questionId:"shared",choice:"ok"});
  const status=await get("status");
  assert.deepEqual(new Set(status.recentlyResolvedApprovals.map(q=>q.workspaceDir)),new Set([a,b]));
});

test("legacy single-project snooze follows its original project when another project opens", t=>{
  const {base,dirs,getAllStateSnapshots}=fixture(t);
  let onlyOne=true;
  const resume=mountProjectResumeRoutes({register:()=>()=>{}},{exoHome:base,
    getAllStateSnapshots:()=>getAllStateSnapshots().slice(0,onlyOne?1:2)});
  t.after(()=>resume.dispose());
  assert.equal(resume.setQuestionSnooze({questionId:"shared"}).workspaceDir,dirs[0]);
  assert.equal(resume.isSnoozed("shared"),true);
  onlyOne=false;
  assert.equal(resume.isSnoozed("shared",dirs[0]),true);
  assert.equal(resume.isSnoozed("shared",dirs[1]),false);
  assert.equal(resume.isSnoozed("shared"),false);
});

test("decision sync forwards scoped question lifecycles and keeps global approvals global", t=>{
  const {stream,dirs}=fixture(t);
  const events=[], sink={pushDecisionSync:(_,event)=>events.push(event)};
  for (const ws of dirs) for(const type of ["question.opened","question.resolved","mobile.approval"])
    stream.forwardDaemonEventToStream(sink,type,{workspaceDir:ws,questionId:"shared",choice:"ok",resolved:true,matched:true});
  stream.forwardDaemonEventToStream(sink,"mobile.approval",{questionId:"global",choice:"ok",resolved:true,matched:true});
  assert.deepEqual(events.map(e=>e.workspaceDir),[...dirs.flatMap(ws=>[ws,ws,ws]),undefined]);
});

test("phone status keeps same-number questions in their own projects and takes each snapshot once", async t=>{
  const {n,get,dirs}=fixture(t);
  const r=await get("status");
  log("status",n);
  assert.deepEqual(r.questions.filter(q=>q.questionId==="shared").map(q=>q.workspaceDir),dirs);
  assert.deepEqual(r.questions.filter(q=>q.questionId==="scoped").map(q=>q.workspaceDir),dirs);
  assert.equal(r.questions.filter(q=>q.questionId==="global").length,1);
  assert.equal(r.hosts.find(h=>h.hostId==="dsh").activeSessionsCount,1);
  assert.equal(n.states,2);assert.equal(n.shells,1);
});

test("one attach supplies selected workspace, questions, summary, and all project counts from one pass", async t=>{
  const {n,attach,dirs}=fixture(t);
  const r=await attach();
  log("attach",n);
  assert.equal(n.states,2);
  assert.deepEqual(r.questions.filter(q=>q.questionId==="shared").map(q=>q.workspaceDir),dirs);
  assert.deepEqual(r.questions.filter(q=>q.questionId==="scoped").map(q=>q.workspaceDir),dirs);
  assert.equal(r.questions.filter(q=>q.questionId==="global").length,1);
  assert.equal(r.blueprintDraftCount,1);
  assert.equal(r.recentPreviews[0].versionId,"v1");
  assert.deepEqual(r.workspaces.map(w=>w.ticketCount),[1,1]);
  assert.match(r.workspaceSummary,/2 项/);
});

test("concurrent discovery shares an in-flight probe, but the next discovery sees replacement and truncation",async t=>{
  const {n,room,records,dirs,event}=fixture(t);
  const out=await Promise.all([room.receiver(),room.receiver(),room.receiver()]);
  log("receiver-x3",n);
  assert.equal(out[0].sessions.length,1);
  assert.equal(n.probe,1);assert.equal(n.resolves,2);assert.equal(n.groups,1);
  assert.equal(n.letters,0);assert.equal(n.all,0);assert.equal(n.views,2);
  const sid=randomUUID();records.set(dirs[0],[event("replacement",sid)]);records.set(dirs[1],[]);
  assert.deepEqual((await room.receiver()).sessions.map(x=>x.id),[sid]);
  records.set(dirs[0],[]);assert.equal((await room.receiver()).sessions.length,0);
});

test("simultaneous room reads do not double-scan the selected project or share its private history",async t=>{
  const {n,room,dirs}=fixture(t);
  const [a,b]=await Promise.all(dirs.map(workspaceDir=>room.run({action:"history",workspaceDir})));
  log("history-x2",n);
  assert.equal(a.messages[0].text,"test-0");assert.equal(b.messages[0].text,"test-1");
  assert.equal(n.all,0);assert.equal(n.views,2);assert.equal(n.groups,1);assert.equal(n.resolves,2);
});

test("an immutable event view may be reused, a fresh relay decision and a new project view may not",async t=>{
  const {room,dirs,records,relay,event}=fixture(t);
  const dir=dirs[0], sessionId=randomUUID();
  const participant=Object.freeze(event("old",sessionId));
  records.set(dir,Object.freeze([participant]));
  assert.ok((await room.receiver()).sessions.some(s=>s.id===sessionId));
  const second=randomUUID();
  // A sender writing down a target is not evidence that the recipient
  // participated. Only the named session's own acknowledgement qualifies.
  const addressed={workspaceDir:dir,targetHostId:"antigravity",targetSessionId:second};
  const signed={...addressed,ackedBy:"antigravity",ackedAt:new Date().toISOString(),
    ackedSessionId:second,ackEvidence:"已核对原件"};
  let letters=[addressed];
  relay.roomLetterGroups=()=>new Map([[dir,letters]]);
  for(const letter of [addressed,{...signed,ackedBy:"codex"},{...signed,ackedSessionId:sessionId},
    {...signed,deliveredToSessionId:sessionId},{...signed,ackEvidence:" "},{...signed,workspaceDir:dirs[1]}]){
    letters=[letter];
    assert.equal((await room.receiver()).sessions.some(s=>s.id===second),false);
  }
  letters=[signed];
  assert.ok((await room.receiver()).sessions.some(s=>s.id===second));
  letters=[];
  assert.equal((await room.receiver()).sessions.some(s=>s.id===second),false);
  records.set(dir,Object.freeze([]));
  assert.equal((await room.receiver()).sessions.some(s=>s.id===sessionId),false);
});

test("a phone display roster never grants the next agent access or authorizes a send",async t=>{
  const {room,dirs,relay,records}=fixture(t);
  const workspaceDir=dirs[0], sessionId=randomUUID();
  records.set(workspaceDir,[]);
  let online=true;
  relay.listAllSessions=async({hostId})=>({sessions:online && hostId==="dsh" ? [{hostId,id:sessionId,workspaceDir}] : []});
  const first=await room.run({action:"history",workspaceDir});
  const target=first.participants.find(p=>p.hostId==="dsh");
  assert.ok(target);
  online=false;
  const denied=await room.run({action:"history",workspaceDir,actor:"dsh",sessionId});
  assert.equal(denied.status,403);
  const send=await room.run({action:"send",workspaceDir,requestId:"stale",targets:[target.id],text:"demo"});
  assert.equal(send.ok,false);
  assert.equal(records.get(workspaceDir).length,0);
});

test("the session picker does not read the primary workspace twice",async t=>{
  const {n,get}=fixture(t);
  await get("sessions?hostId=antigravity");
  log("picker",n);
  assert.equal(n.states,0);
  assert.ok(n.shells<=1);
});

test("relay groups include only requested mounted directories and no mutable reference to the relay", async t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),"rooms-scope-")));
  const relay=mountSessionRelayRoutes({register:()=>()=>{}},{exoHome:base,getAntigravityApi:()=>null,codexReturnEnabled:false});
  t.after(()=>{relay.dispose();rmSync(base,{recursive:true,force:true});});
  const [a,b,c]=["A","B","C"].map(name=>join(base,name));
  for(const d of [a,b,c]) {
    mkdirSync(d);
    const out=await relay.sendToSession({targetHostId:"antigravity",targetSessionId:randomUUID(),fromHost:"test",
      message:"demo",workspaceDir:d,mode:"existing",wake:"queue",queueOnly:true,idempotencyKey:randomUUID()});
    assert.equal(out.ok,true);
  }
  const groups=relay.roomLetterGroups([b,a]);
  assert.equal(groups.has(c),false);
  assert.equal(groups.get(a).length,1);
  assert.equal(groups.get(b).length,1);
  const row=groups.get(a)[0];
  assert.equal(row.message,"demo");
  assert.equal("idempotencyKey" in row,false);
  try {row.message="tampered";}catch{}
  assert.equal(relay.roomLetters(a)[0].message,"demo");
});
