// Every RPC in this file is intercepted in process. No connection, live discovery or model is used.
const suite=process.env.VITEST ? await import("vitest") : await import("node:test");
const {test}=suite;
import assert from "node:assert/strict";
import http from "node:http";
import {EventEmitter} from "node:events";
import {mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {mountSessionRelayRoutes} from "./session-relay.mjs";
import {createE2eeStreamHandlers} from "./e2ee-stream-handlers.mjs";
import {mobileDshEvidence} from "./mobile-turns.mjs";
import {sendDshRelayTurn,sendDshMobileTurn} from "../loader/dsh-mobile-turn.js";
import {createDshSessionRuntime} from "../loader/host-config.js";
const choice={provider:"provider-b",model:"same-model"};
const endpoint="http://127.0.0.1:41234/host/sessions/send";
const models=["provider-a","provider-b"].map(provider=>({provider,models:[{id:choice.model,name:"Equal Label"}]}));
function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),"relay-selected-")),ws=join(home,"a","project"),other=join(home,"b","project");
  mkdirSync(ws,{recursive:true});mkdirSync(other,{recursive:true});
  const signed={id:"original",cwd:ws,model:{...choice}};
  const rows=[{session:signed}],calls=[],prompts=[],selections=[],created=[],queued=[],business=[];
  const sc={
    async create({cwd}){
      const id="fresh-"+(created.length+1);created.push(id);
      rows.push({session:{id,cwd,model:{provider:"provider-a",model:"default"}}});
      return {sessionId:id};
    },
    async selectModel(input){
      selections.push(input);
      rows.find(x=>x.session.id===input.sessionId).session.model={model:input.model,provider:input.provider};
      return {ok:true,...input};
    },
    async prompt(input){
      prompts.push(input);
      return {ok:true,sessionId:input.sessionId,requestId:input.requestId,completed:true,reply:"direct reply"};
    },
  };
  const deps={controller:()=>sc,agents:()=>({list:()=>rows}),getConfig:async()=>({availableModelGroups:models}),
    spawn:params=>createDshSessionRuntime(sc).spawn(params),defaultWorkspace:()=>ws};
  const config={selected:true,endpoint,respond:async input=>{
    const r=await (input.pairedMobileTurn ? sendDshMobileTurn(input,deps) : sendDshRelayTurn(input,deps));
    return r.ok ? r : {...r,hostId:"dsh",deliveryId:input.deliveryId};
  }};
  function syntheticRequest(opts,receive){
    const req=new EventEmitter();
    req.destroy=()=>{};
    req.end=bytes=>queueMicrotask(async()=>{
      try{
        const path=opts.path,body=bytes?JSON.parse(Buffer.from(bytes).toString("utf8")):{};
        calls.push({path,body});
        const list=path==="/host/sessions";
        if(!list && path!=="/host/sessions/send")throw Error("unexpected endpoint");
        if(!list)business.push(body);
        const data=list ? {ok:true,hostId:"dsh",sessions:[{id:"original",workspaceDir:ws,...choice}],
          models:models.map(g=>({provider:g.provider,id:choice.model,label:"Equal Label"}))} : await config.respond(body);
        const res=new EventEmitter();res.statusCode=data.ok===false?409:200;res.setEncoding=()=>{};
        receive(res);res.emit("data",JSON.stringify(data));res.emit("end");
      }catch(err){req.emit("error",err);}
    });
    return req;
  }
  const fake=process.env.VITEST ? suite.vi.spyOn(http,"request").mockImplementation(syntheticRequest) :
    t.mock.method(http,"request",syntheticRequest);
  const start=()=>mountSessionRelayRoutes({register:()=>()=>{}},{
    exoHome:home,getConnectedShells:()=>[{hostId:"dsh",hostName:"DSH",connected:true,provides:[
      {id:"session.list",mode:"rpc",endpoint:endpoint.replace("/send","")},
      {id:"session.sendMessage",mode:"rpc",endpoint},
      ...(config.selected?[{id:"session.sendSelected",mode:"rpc",endpoint:config.endpoint}]:[]),
    ]}],
    handoffInbox:{sendHandoff:async input=>{queued.push(input);return {ok:true,noteId:"N-test"};}},
  });
  let relay=start();
  const dispose=()=>{relay.dispose();if(process.env.VITEST)fake.mockRestore();rmSync(home,{recursive:true,force:true,maxRetries:3});};
  if(t.after)t.after(dispose);else t.onTestFinished(dispose);
  const body={targetHostId:"dsh",sessionId:signed.id,workspaceDir:ws,mode:"existing",...choice,
    fromHost:"desktop-ui",idempotencyKey:"selection-1",message:"synthetic",waitForReply:true};
  const send=patch=>relay.sendToSession({...body,...patch});
  const fresh=patch=>send({mode:"new",sessionId:undefined,...patch});
  return {home,ws,other,config,signed,rows,sc,calls,prompts,selections,created,queued,business,send,fresh,body,
    relay:()=>relay,restart(){relay.dispose();relay=start();}};
}
test("DSH selected send requires a matching capability, keeps legacy unselected work and refuses a changed endpoint",async t=>{
  const f=fixture(t);
  f.config.selected=false;
  assert.equal((await f.send({})).ok,false);
  assert.equal((await f.fresh({idempotencyKey:"fresh-old"})).ok,false);
  f.config.selected=true;f.config.endpoint=endpoint+"-different";
  assert.equal((await f.send({idempotencyKey:"wrong-endpoint"})).ok,false);
  assert.equal(f.business.length,0);assert.equal(f.queued.length,0);assert.equal(f.prompts.length,0);
  f.config.selected=false;
  const old=await f.send({idempotencyKey:"old",model:undefined,provider:undefined});
  assert.equal(old.ok,true,JSON.stringify(old));assert.equal(f.prompts.length,1);
});
test("relay to DSH through the normal selected adapter keeps request, selection, reply and read status separate",async t=>{
  const f=fixture(t),r=await f.send({});
  assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.targetSessionId,f.signed.id);
  assert.equal(r.targetHostId,"dsh");assert.equal(r.reply,"direct reply");
  assert.equal(r.delivery.ackStatus,"unacked");assert.ok(!r.readConfirmed);
  assert.equal(f.prompts.length,1);assert.equal(f.created.length,0);assert.equal(f.selections.length,0);
  assert.equal(f.business[0].deliveryId,r.deliveryId);
  assert.equal(f.business[0].model,choice.model);assert.equal(f.business[0].provider,choice.provider);
  assert.ok(!r.actualModel && !r.actualEffort);
  assert.equal(r.execution.selection.verified,true);assert.equal(r.execution.selection.scope,"existing");
  assert.equal(r.execution.requestedModel,choice.model);assert.equal(r.execution.requestedProvider,choice.provider);
  assert.equal(r.execution.actualModel,null);assert.equal(r.execution.actualEffort,null);
  f.restart();
  const replay=await f.send({});
  assert.equal(replay.ok,true);assert.equal(replay.deliveryId,r.deliveryId);
  for(const patch of [{model:"other"},{provider:"provider-a"},{sessionId:"different"},
    {workspaceDir:f.other},{message:"different"},{model:undefined,provider:undefined}])
    assert.equal((await f.send(patch)).ok,false,JSON.stringify(patch));
  assert.equal(f.prompts.length,1);
});
test("a malformed, mismatched or missing selection receipt does not become a successful send",async t=>{
  const f=fixture(t);
  let i=0;
  for(const change of [{verified:false},{scope:"new"},{provider:"provider-a"},{model:"other"},null]){
    f.config.respond=async body=>({ok:true,created:false,sessionId:body.sessionId,workspaceDir:f.ws,
      deliveryId:body.deliveryId,hostId:"dsh",reply:"unverified",
      selection:change?{...choice,scope:"existing",verified:true,...change}:undefined});
    const r=await f.send({idempotencyKey:"malformed-"+(++i)});
    assert.equal(r.ok,false,JSON.stringify(change));assert.ok(!r.reply);
  }
  for(const change of [{deliveryId:"SD-other"},{hostId:"ag"},{workspaceDir:f.other},{sessionId:"wrong"},
      {created:true},{deliveryId:undefined},{hostId:undefined},{workspaceDir:undefined}]){
    f.config.respond=async body=>({ok:true,created:false,sessionId:body.sessionId,workspaceDir:f.ws,
      deliveryId:body.deliveryId,hostId:"dsh",reply:"wrong-target",
      selection:{...choice,scope:"existing",verified:true},...change});
    const r=await f.send({idempotencyKey:"mismatch-"+(++i)});
    assert.equal(r.ok,false,JSON.stringify(change));assert.ok(!r.reply);
  }
});
test("an already-created empty window has an ID, and retrying after selection failure cannot create a second window",async t=>{
  const f=fixture(t);
  f.sc.selectModel=async()=>({ok:false});
  const r=await f.fresh({});
  assert.equal(r.ok,false);
  assert.equal(f.created.length,1);assert.equal(f.prompts.length,0);
  assert.ok(JSON.stringify(r).includes(f.created[0]));
  f.restart();
  assert.equal((await f.fresh({})).ok,false);
  assert.equal(f.created.length,1);assert.equal(f.prompts.length,0);
});
test("new DSH work cannot be duplicated by a concurrent submit, a restart or a changed selection",async t=>{
  const f=fixture(t),submit=f.sc.prompt;
  let release;
  const waiting=new Promise(resolve=>{release=resolve;});
  f.sc.prompt=async input=>{await waiting;return submit(input);};
  const first=f.fresh({});
  await new Promise(r=>setImmediate(r));
  const duplicate=f.fresh({});
  await new Promise(r=>setImmediate(r));
  release();const [a,b]=await Promise.all([first,duplicate]);
  assert.equal(a.ok,true,JSON.stringify(a));assert.equal(f.created.length,1);assert.equal(f.prompts.length,1);
  if(b.ok)assert.equal(b.deliveryId,a.deliveryId);
  f.restart();
  const again=await f.fresh({});
  assert.equal(again.deliveryId,a.deliveryId);assert.equal(f.prompts.length,1);
  assert.equal((await f.fresh({provider:"provider-a"})).ok,false);
  assert.equal(f.created.length,1);
});
test("a paired DSH turn reaches the selected original with its actual attachments and can be reread",async t=>{
  const f=fixture(t);
  const route=()=>createE2eeStreamHandlers({exoHome:f.home,sessionRelay:f.relay()});
  const payload={...choice,hostId:"dsh",sessionId:f.signed.id,workspaceDir:f.ws,requestId:"phone-selected",
    deviceId:"fixture-phone",mode:"existing",text:"fixture message",paired:true,
    attachments:[{name:"fixture.txt",content:"fixture text"},
      {name:"pixel.png",mimeType:"image/png",dataB64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}]};
  const r=await route().onSessionSend(payload);
  assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.reply,"direct reply");
  assert.equal(r.acceptedAttachmentCount,2);assert.equal(r.readConfirmed,false);
  assert.ok(f.business[0].pairedMobileTurn);
  assert.equal(f.business[0].model,choice.model);assert.equal(f.business[0].provider,choice.provider);
  assert.ok(f.prompts[0].content[0].text.includes("fixture.txt"));
  f.restart();
  const query={hostId:"dsh",sessionId:f.signed.id,workspaceDir:f.ws,requestId:payload.requestId,
    deviceId:payload.deviceId,action:"receipt",deliveryId:r.deliveryId,paired:true};
  const receipt=await route().onSessionSend(query);
  assert.equal(receipt.ok,true);assert.equal(receipt.reply,r.reply);assert.equal(receipt.deliveryId,r.deliveryId);
  const repeat=await route().onSessionSend(payload);
  assert.equal(repeat.ok,true);assert.equal(repeat.deliveryId,r.deliveryId);
  assert.equal(f.prompts.length,1);
  assert.equal((await route().onSessionSend({...payload,model:"different"})).ok,false);
  assert.equal(f.prompts.length,1);
  assert.equal(r.execution?.selection?.verified,true,"paired projected selection");
  assert.equal(receipt.execution?.selection?.verified,true,"paired reread selection");
  assert.equal(receipt.execution.actualModel,null);assert.equal(receipt.execution.actualEffort,null);
  assert.equal(receipt.execution.selection.model,choice.model);
  assert.ok(!receipt.note && !r.note);
});
test("a DSH phone selecting a mismatched model is explicitly rejected before send",async t=>{
  const f=fixture(t);
  const route=createE2eeStreamHandlers({exoHome:f.home,sessionRelay:f.relay()});
  const r=await route.onSessionSend({hostId:"dsh",sessionId:f.signed.id,workspaceDir:f.ws,requestId:"phone-invalid",
    deviceId:"fixture-phone",mode:"existing",text:"fixture message",paired:true,provider:"provider-a",model:choice.model});
  assert.equal(r.ok,false);assert.equal(f.prompts.length,0);assert.equal(f.selections.length,0);
  assert.equal(r.reason,"selection_mismatch");assert.equal(r.promptSent,false);assert.equal(r.completed,false);
  f.restart();
  const query={hostId:"dsh",sessionId:f.signed.id,workspaceDir:f.ws,requestId:"phone-invalid",
    deviceId:"fixture-phone",action:"receipt",paired:true};
  const h=createE2eeStreamHandlers({exoHome:f.home,sessionRelay:f.relay()});
  const replay=await h.onSessionSend(query);
  assert.equal(replay.reason,r.reason);assert.equal(replay.state,"failed");assert.equal(replay.promptSent,false);
  for(const patch of [{deviceId:"other"},{workspaceDir:f.other},{sessionId:"other"}]){
    const denied=await h.onSessionSend({...query,...patch});
    assert.equal(denied.ok,false);assert.notEqual(denied.reason,r.reason);
  }
  assert.equal(f.prompts.length,0);assert.equal(f.business.length,1);
});
test("only verified existing choices can be shown on the paired receipt; raw execution claims are never carried",()=>{
  const selection={...choice,scope:"existing",verified:true,note:"not shown"};
  const input={requestedModel:choice.model,requestedProvider:choice.provider,selection,actualModel:"claim",
    actualEffort:"claim",verification:"verified",note:"not shown",debug:"not shown"};
  const evidence=mobileDshEvidence(input);
  assert.equal(evidence.actualModel,null);assert.equal(evidence.actualEffort,null);
  assert.equal(evidence.verification,"not_reported");
  assert.doesNotMatch(JSON.stringify(evidence),/claim|not shown/);
  for(const patch of [{scope:"new"},{verified:false},{model:"other"},{provider:"different"}])
    assert.equal(mobileDshEvidence({...input,selection:{...selection,...patch}}),undefined);
});
test("a provider without selection support is distinct from a lost or malformed result on the phone",async t=>{
  const f=fixture(t),h=createE2eeStreamHandlers({exoHome:f.home,sessionRelay:f.relay()});
  const body={...choice,hostId:"dsh",sessionId:f.signed.id,workspaceDir:f.ws,requestId:"old",
    deviceId:"fixture-phone",mode:"existing",text:"fixture message",paired:true};
  f.config.selected=false;
  const stopped=await h.onSessionSend(body);
  assert.equal(stopped.ok,false);assert.equal(stopped.reason,"selection_unsupported");assert.equal(stopped.promptSent,false);
  assert.equal(f.business.length,0);
  f.config.selected=true;f.config.respond=async()=>({ok:true,reply:"bad receipt"});
  const missing=await h.onSessionSend({...body,requestId:"new"});
  assert.equal(missing.ok,false);assert.equal(missing.state,"unknown");assert.equal(missing.reason,"unconfirmed");
  assert.ok(!missing.reply && !missing.execution);assert.notEqual(missing.promptSent,false);
});


