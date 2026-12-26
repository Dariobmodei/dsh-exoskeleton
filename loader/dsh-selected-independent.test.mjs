// Synthetic DSH controller + exact in-memory registry. No installed host or actual session.
const {test}=process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createDshSessionRuntime} from "./host-config.js";
import {sendDshRelayTurn,sendDshMobileTurn,sendDshRoomTurn} from "./dsh-mobile-turn.js";

const chosen={provider:"provider-b",model:"same-model"};
const catalog=[
  {provider:"provider-a",models:[{id:"same-model",name:"Flagship"},{id:"fast-only",name:"Fast"}]},
  {provider:"provider-b",models:[{id:"same-model",name:"Flagship"},{id:"intermediate-flash",name:"Flash"}]},
];
function setup(t) {
  const root=mkdtempSync(join(tmpdir(),"synthetic-selection-"));
  const remove=()=>rmSync(root,{recursive:true,force:true,maxRetries:3});
  if(t.after)t.after(remove);else t.onTestFinished(remove);
  const ws=join(root,"a","project"),other=join(root,"b","project");
  mkdirSync(ws,{recursive:true});mkdirSync(other,{recursive:true});
  const session=(id,cwd,spec=chosen)=>({id,cwd,header:{cwd,sessionId:id},model:{...spec}});
  const original=session("original",ws);
  const rows=[{session:original},{session:session("unrelated",other)}];
  const prompts=[],created=[],selections=[],renamed=[];
  const agents={list:()=>rows};
  const sc={
    async create(params) {
      created.push(params);
      const id="created-"+created.length;
      rows.push({session:session(id,params.cwd,{provider:"provider-a",model:"fast-only"})});
      return {sessionId:id};
    },
    async selectModel({sessionId,provider,model,...rest}) {
      selections.push({sessionId,provider,model,...rest});
      rows.find(r=>r.session.id===sessionId).session.model={provider,model};
      return {ok:true,sessionId,model,provider};
    },
    async rename(input){renamed.push(input);},
    async prompt(input){
      prompts.push(input);
      return {ok:true,sessionId:input.sessionId,requestId:input.requestId,reply:"fixture answer",completed:true};
    },
  };
  const active={current:sc};
  const deps={controller:()=>active.current,agents:()=>agents,
    spawn:params=>createDshSessionRuntime(sc).spawn(params),
    getConfig:async()=>({availableModelGroups:catalog}),defaultWorkspace:()=>ws};
  const base={fromHost:"desktop-ui",deliveryId:"SD-fixture",workspaceDir:ws,message:"fixture message",
    mode:"existing",sessionId:original.id,waitForReply:true,...chosen};
  const existing=patch=>sendDshRelayTurn({...base,...patch},deps);
  const fresh=patch=>existing({mode:"new",sessionId:undefined,...patch});
  return {ws,other,original,rows,agents,sc,active,deps,base,existing,fresh,prompts,created,selections,renamed};
}
test("the selected existing DSH target is checked in place without a model or window change",async t=>{
  const f=setup(t);
  for(const patch of [{},{provider:undefined},{model:undefined}]){
    const r=await f.existing(patch);
    assert.equal(r.ok,true,JSON.stringify(r));
    assert.equal(r.created,false);assert.equal(r.deliveryId,f.base.deliveryId);
    assert.equal(r.sessionId,f.original.id);assert.equal(r.workspaceDir,f.ws);
    assert.equal(r.hostId,"dsh");
    assert.equal(r.selection.model,chosen.model);assert.equal(r.selection.provider,chosen.provider);
    assert.equal(r.selection.verified,true);assert.equal(r.selection.scope,"existing");
    assert.ok(!r.actualModel && !r.actualEffort && !r.readConfirmed);
  }
  assert.equal(f.prompts.length,3);
  assert.ok(f.prompts.every(row=>row.sessionId===f.original.id));
  assert.equal(f.created.length,0);assert.equal(f.selections.length,0);
});
test("wrong model, provider, project, malformed fields and repeated session identity stop before a prompt",async t=>{
  const f=setup(t);
  for (const patch of [{workspaceDir:f.other},{workspaceDir:f.ws+" "},{sessionId:"unknown"},{sessionId:" "},
    {model:"same"},{model:"same-model "},{provider:"provider-a"},{provider:"provider-b "},
    {model:"a".repeat(101)},{provider:"p".repeat(81)},{model:{id:chosen.model}},{effort:"high"},
    {modelProfile:"premium"},{accountScope:"current"},{mode:"new"},{mode:"existing",sessionId:""}]) {
    const r=await f.existing(patch);
    assert.equal(r.ok,false,JSON.stringify(patch));
  }
  f.rows.push({session:{...f.original}});
  assert.equal((await f.existing({})).ok,false);
  f.rows.pop();f.original.header.cwd=f.other;
  assert.equal((await f.existing({})).ok,false);
  f.original.header.cwd=f.ws;f.original.header.model="other";
  assert.equal((await f.existing({})).ok,false);
  assert.equal(f.prompts.length,0);assert.equal(f.selections.length,0);assert.equal(f.created.length,0);
});
test("new choices require the exact catalog ID, with vendor ambiguity resolved before creating",async t=>{
  const f=setup(t);
  for(const patch of [{provider:undefined},{provider:"provider-c"},{model:"Flagship"},
      {model:"flash"},{model:"missing-flash"},{model:"SAME-MODEL"},{model:undefined}]) {
    const r=await f.fresh(patch);
    assert.equal(r.ok,false,JSON.stringify(patch));
  }
  assert.equal(f.created.length,0);assert.equal(f.prompts.length,0);
  const ok=await f.fresh({});
  assert.equal(ok.ok,true,JSON.stringify(ok));
  assert.equal(ok.created,true);assert.equal(ok.selection.scope,"new");
  assert.equal(ok.selection.provider,chosen.provider);assert.equal(ok.selection.model,chosen.model);
  assert.equal(f.created.length,1);assert.equal(f.selections.length,1);
  assert.equal(f.prompts.length,1);assert.equal(f.prompts[0].sessionId,ok.sessionId);
  assert.ok(!ok.actualModel && !ok.actualEffort && !ok.readConfirmed);
});
test("selection failures retain an already created empty ID, never send or retry",async t=>{
  for(const outcome of [false,{ok:false},{accepted:false},{success:false},{queued:true},{pending:true},
      {sessionId:"wrong"},{model:"different"},{provider:"elsewhere"},new Error("not selected")]){
    const f=setup(t);
    const select=f.sc.selectModel;
    f.sc.selectModel=async input=>{await select(input);if(outcome instanceof Error)throw outcome;return outcome;};
    const result=await f.fresh({});
    assert.equal(result.ok,false,JSON.stringify(outcome));assert.equal(result.sessionId,"created-1");
    assert.equal(f.created.length,1);assert.equal(f.selections.length,1);assert.equal(f.prompts.length,0);
    assert.equal(result.promptSent,false);
  }
  const g=setup(t);
  delete g.sc.selectModel;
  const unavailable=await g.fresh({});
  assert.equal(unavailable.ok,false);assert.equal(g.prompts.length,0);
  assert.equal(g.created.length,0);
});
test("read back the selected model even after selectModel says OK",async t=>{
  const f=setup(t);
  f.sc.selectModel=async()=>({ok:true,...chosen});
  const result=await f.fresh({});
  assert.equal(result.ok,false);assert.equal(result.sessionId,"created-1");assert.equal(f.prompts.length,0);
});
test("an ordinary existing request, a phone turn and a signed-only group message remain distinct",async t=>{
  const f=setup(t);
  delete f.original.model;
  assert.equal((await f.existing({})).ok,false);
  const plain={...f.base,model:undefined,provider:undefined};
  const delivery=await sendDshRelayTurn(plain,f.deps);
  assert.equal(delivery.ok,true);assert.ok(!delivery.selection);
  const mobile=await sendDshMobileTurn({...plain,pairedMobileTurn:true,fromHost:"shellmind"},f.deps);
  assert.equal(mobile.ok,true);assert.equal(mobile.reply,"fixture answer");
  f.sc.prompt=async p=>({ok:true,requestId:p.requestId,sessionId:p.sessionId,ackStatus:"acknowledged",
    ackedSessionId:p.sessionId,ackedBy:"dsh",ackEvidence:"received"});
  const room=await sendDshRoomTurn({...plain,projectRoomTurn:true,fromHost:"project-room"},f.deps);
  assert.equal(room.ok,true);assert.equal(room.ackStatus,"acknowledged");assert.ok(!room.reply);
});
test("no second selection after an explicitly failed create or conflicting session identifiers",async t=>{
  for(const patch of [{accepted:false},{success:false},{id:"another"},{status:"failed"},{pending:true}]){
    const f=setup(t),original=f.sc.create;
    f.sc.create=async (...args)=>({...await original(...args),...patch});
    const r=await f.fresh({});
    assert.equal(r.ok,false,JSON.stringify(patch));assert.equal(f.created.length,1);
    assert.equal(f.selections.length,0);assert.equal(f.prompts.length,0);
  }
});
test("an explicit rejected selection status never sends a prompt even if the catalog echoes the request",async t=>{
  for (const patch of [{status:"failed"},{status:"rejected"},{state:"pending"},{state:"failed"}]){
    const f=setup(t),selector=f.sc.selectModel;
    f.sc.selectModel=async input=>({...await selector(input),...patch});
    const r=await f.fresh({});
    assert.equal(r.ok,false,JSON.stringify(patch));
    assert.equal(r.sessionId,"created-1");assert.equal(f.prompts.length,0);
  }
});
test("created ID collisions, swapped controllers, or target model changes invalidate a receipt",async t=>{
  const f=setup(t);
  f.sc.create=async()=>({id:f.original.id});
  assert.equal((await f.fresh({})).ok,false);assert.equal(f.selections.length,0);
  for(const change of ["model","controller","workspace","recycled"]){
    const g=setup(t),prompt=g.sc.prompt;
    g.sc.prompt=async input=>{
      if(change==="model")g.original.model={...chosen,model:"other"};
      if(change==="controller")g.active.current={...g.sc};
      if(change==="workspace")g.original.cwd=g.other;
      if(change==="recycled")g.rows[0]={session:{...g.original}};
      return prompt(input);
    };
    const r=await g.existing({});
    assert.equal(r.ok,false,change);assert.ok(!r.reply);assert.equal(g.prompts.length,1);
  }
});
test("a progress message, status-only response or unrelated answer does not prove completion",async t=>{
  for(const patch of [{pending:true,reply:"interim"},{ackStatus:"in_progress",reply:"interim"},
      {message:"accepted"},{summary:"summary only"},{partial:true,reply:"interim"},
      {private:true,reply:"private"},{sessionId:"other",reply:"elsewhere"},{deliveryId:"SD-other",reply:"elsewhere"}]){
    const f=setup(t);
    f.sc.prompt=async ({requestId,sessionId})=>({requestId,sessionId,ok:true,...patch});
    const r=await f.existing({});
    assert.ok(!r.reply && !r.completed,JSON.stringify(patch));
  }
});
test("creating a new target cannot select an existing ID added while the catalog is being fetched", async t=>{
  const f=setup(t);
  f.deps.getConfig=async()=>{
    f.rows.push({session:{...f.original,id:"became-existing",header:{cwd:f.ws,sessionId:"became-existing"}}});
    return {availableModelGroups:catalog};
  };
  f.sc.create=async()=>({sessionId:"became-existing"});
  const r=await f.fresh({});
  assert.equal(r.ok,false);assert.equal(f.selections.length,0);assert.equal(f.prompts.length,0);
});
test("overlapping fresh requests cannot apply two selections or prompts to a single new ID",async t=>{
  const f=setup(t);
  let first,second;
  const one=new Promise(resolve=>{first=resolve;}),two=new Promise(resolve=>{second=resolve;});
  let n=0;
  f.sc.create=async()=>++n===1?one:two;
  const left=f.fresh({deliveryId:"SD-left"}),right=f.fresh({deliveryId:"SD-right"});
  await new Promise(resolve=>setImmediate(resolve));
  const session={id:"collision",cwd:f.ws,model:{...chosen}};
  f.rows.push({session});
  first({sessionId:session.id});second({sessionId:session.id});
  const result=await Promise.all([left,right]);
  assert.equal(result.filter(x=>x.ok).length,1);
  assert.equal(f.selections.length,1);assert.equal(f.prompts.length,1);
});
test("a replaced session object between selection and prompt is not the same new conversation",async t=>{
  const f=setup(t),select=f.sc.selectModel;
  f.sc.selectModel=async input=>{
    const result=await select(input);
    const row=f.rows.find(r=>r.session.id===input.sessionId);row.session={...row.session};
    return result;
  };
  const r=await f.fresh({});
  assert.equal(r.ok,false);assert.equal(f.prompts.length,0);
});
test("contradictory project fields and null session lists cause no selection or prompt",async t=>{
  for(const kind of ["other","conflict","header","duplicate","missing-list"]){
    const f=setup(t),create=f.sc.create;
    f.sc.create=async input=>{
      const made=await create(input);
      const row=f.rows.find(x=>x.session.id===made.sessionId);
      if(kind==="other")row.session.cwd=f.other;
      if(kind==="conflict")return {...made,cwd:f.other,session:{id:made.sessionId,cwd:f.ws}};
      if(kind==="header")return {...made,session:{id:made.sessionId,cwd:f.ws,header:{cwd:f.other}}};
      if(kind==="duplicate")f.rows.push({session:{...row.session}});
      if(kind==="missing-list")f.agents.list=()=>null;
      return made;
    };
    const r=await f.fresh({});
    assert.equal(r.ok,false,kind);assert.equal(f.selections.length,0,kind);assert.equal(f.prompts.length,0,kind);
  }
});
test("selection with a void result still requires independent readback and a stable identity",async t=>{
  const good=setup(t),select=good.sc.selectModel;
  good.sc.selectModel=async input=>{await select(input);};
  assert.equal((await good.fresh({})).ok,true);assert.equal(good.prompts.length,1);
  const missing=setup(t);
  missing.sc.selectModel=async()=>undefined;
  assert.equal((await missing.fresh({})).ok,false);assert.equal(missing.prompts.length,0);
});
test("malformed falsy target fields cannot turn an existing request into a creation",async t=>{
  const f=setup(t);
  for(const patch of [{sessionId:false,mode:"auto"},{sessionId:0,mode:"auto"},
     {workspaceDir:false},{mode:0},{workspaceDir:0},{mode:false}]){
    const r=await f.existing(patch);
    assert.equal(r.ok,false);assert.equal(f.created.length,0);assert.equal(f.prompts.length,0);
  }
});



