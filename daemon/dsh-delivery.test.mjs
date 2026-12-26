const {test}=process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createServer} from "node:http";
import {mountSessionRelayRoutes} from "./session-relay.mjs";
import {validateStreamSelection} from "./host-execution.mjs";

async function lab(t,handle,{capability=true}={}) {
  const home=mkdtempSync(join(tmpdir(),"dsh-relay-selection-")),calls=[];
  const host=createServer(async (req,res)=>{
    let data=""; for await(const c of req)data+=c;
    const msg=JSON.parse(data);
    calls.push(msg);
    const response=await handle(msg,{ok:true,sessionId:msg.sessionId||"created",hostId:"dsh",
      workspaceDir:home,deliveryId:msg.deliveryId,created:!msg.sessionId,
      selection:{model:"mini",provider:"a",scope:msg.sessionId?"existing":"new",verified:true}});
    res.setHeader("content-type","application/json");res.end(JSON.stringify(response));
  });
  await new Promise(resolve=>host.listen(0,"127.0.0.1",resolve));
  const cleanup=async()=>{
    host.closeAllConnections?.();await new Promise(r=>host.close(r));rmSync(home,{recursive:true,force:true,maxRetries:2});
  };
  if (t.after)t.after(cleanup);else t.onTestFinished(cleanup);
  const endpoint="http://127.0.0.1:"+host.address().port+"/send";
  const provides=[{id:"session.sendMessage",endpoint,mode:"rpc"}];
  if (capability)provides.push({id:"session.sendSelected",endpoint,mode:"rpc"});
  const boot=()=>mountSessionRelayRoutes({register:()=>()=>{}},{exoHome:home,getConnectedShells:()=>[{hostId:"dsh",provides}]});
  const message={targetHostId:"dsh",fromHost:"codex",fromSessionId:"source",workspaceDir:home,
    idempotencyKey:"id1",message:"synthetic",model:"mini",provider:"a",mode:"new"};
  return {calls,message,boot};
}
test("a model-aware host records selection separately from execution, even on replay",async t=>{
  const {boot,calls,message}=await lab(t,(m,data)=>({...data,reply:"answer",model:"claimed",actualEffort:"high"}));
  const relay=boot(), first=await relay.sendToSession(message);
  assert.equal(first.ok,true);assert.equal(first.model,"mini");assert.equal(first.reply,"answer");
  assert.equal(first.execution.selection.provider,"a");
  assert.equal(first.execution.actualModel,null);assert.equal(first.execution.actualEffort,null);
  assert.equal(first.readConfirmed,false);
  const second=await boot().sendToSession(message);
  assert.equal(second.deliveryId,first.deliveryId);assert.deepEqual(second.execution,first.execution);
  for(const extra of [{fromSessionId:"other"},{provider:"q"},{model:"m"},{model:undefined,provider:undefined}])
    assert.equal((await relay.sendToSession({...message,...extra})).ok,false);
  assert.equal(calls.length,1);
});
test("a failed choice identifies the unused session without inventing delivery, reply or acknowledgement",async t=>{
  const {boot,calls,message}=await lab(t,(m,data)=>({...data,ok:false,promptSent:false,reason:"selection_failed",error:"hidden",reply:"no"}));
  const r=boot(),one=await r.sendToSession(message),two=await boot().sendToSession(message);
  for (const answer of [one,two]) {
    assert.equal(answer.ok,false);assert.equal(answer.createdSessionId,"created");
    assert.equal(answer.promptSent,false);assert.equal(answer.readConfirmed,false);assert.equal(answer.reply,undefined);
    assert.doesNotMatch(answer.error,/hidden/);
  }
  assert.equal((await r.ackDelivery({deliveryId:one.deliveryId,actor:"dsh",sessionId:"created"})).ok,false);
  assert.equal(calls.length,1);
});
test("wrong workspace, identity, scope, model or missing proof cannot pass a selected prompt",async t=>{
  let patch;
  const {boot,message,calls}=await lab(t,(m,data)=>({...data,...patch,reply:"unrelated"}));
  const api=boot();
  for (const invalid of [{selection:null},{hostId:"other"},{sessionId:"wrong"},{created:true},
      {workspaceDir:join(message.workspaceDir,"other")},{deliveryId:"wrong"},
      {selection:{provider:"a",model:"mini",scope:"new",verified:true}},
      {selection:{provider:"a",model:"mini-long",scope:"existing",verified:true}}]) {
    patch=invalid;
    const req={...message,idempotencyKey:"call-"+calls.length,sessionId:"session",mode:"existing"};
    const answer=await api.sendToSession(req);
    assert.equal(answer.ok,false);assert.equal(answer.reply,undefined);assert.equal(answer.reason,"selection_unconfirmed");
    assert.equal((await api.sendToSession(req)).idempotent,true);
  }
  assert.equal(calls.length,8);
});
test("an older host without strict selection never receives a selected message",async t=>{
  const {boot,calls,message}=await lab(t,()=>({}),{capability:false});const r=boot();
  for (const extra of [{},{queueOnly:true},{model:" near"},{sessionMode:"persistent"},{effort:"low"},
    {workspaceDir:"x".repeat(500)},{provider:"not".repeat(30)}])
    assert.equal((await r.sendToSession({...message,...extra})).ok,false);
  assert.equal(calls.length,0);
  for (const extra of [{accountScope:"shared"},{sessionMode:"persistent"}])
    assert.equal(validateStreamSelection(extra,{hostId:"dsh"}).reason,"use_verified_open");
});
test("a retry pending a DSH response cannot deliver an additional copy",async t=>{
  let emit,finish;
  const seen=new Promise(r=>{emit=r}), gate=new Promise(r=>{finish=r});
  const {boot,message,calls}=await lab(t,async (m,d)=>{emit();await gate;return d;});
  const r=boot(),future=r.sendToSession(message);await seen;
  const second=await r.sendToSession(message);
  finish();const first=await future;
  assert.equal(first.ok,true);assert.equal(second.ok,false);assert.equal(second.deliveryId,first.deliveryId);
  assert.equal(calls.length,1);
});
