const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { renderCockpitScript } from "./cockpit-script.mjs";
import { mountSessionRelayRoutes } from "./session-relay.mjs";

// Run the emitted browser controller without boot, real user state or a host.
// Rendering deliberately replaces inputs, just as the cockpit's innerHTML does.
function windowFixture({host="dsh", session="__new__", model="", mode="direct"}={}) {
  const calls=[], status=[], fields={};
  const select=value=>({value,options:[{}],selectedIndex:0});
  const ctx={window:{},document:{documentElement:{getAttribute(){}},getElementById:id=>fields[id]},
    redraw(){Object.assign(fields,{peekMsgInput:{value:""},peekSessionSelect:select("__new__"),
      peekModelSelect:select(""),peekHandoffTitle:{value:""}});},
    notify:s=>status.push(s), send(url,input){
      const body=JSON.parse(input.body);
      calls.push({url,body});
      return ctx.pending=ctx.respond(url,body);
    }};
  const source=renderCockpitScript().replace("  boot();\n})();",
    "  globalThis.api={state,sendPeekMessage}; renderSidePeek=redraw; showToast=notify; fetchJson=send; refreshWorkbenchState=refreshMobileHosts=function(){};\n})();");
  runInNewContext(source,ctx,{timeout:1000});
  const {state,sendPeekMessage}=ctx.api;
  Object.assign(state,{peekMode:"session",peekRelayMode:mode,peekHostId:host,selectedWorkspaceDir:"/synthetic"});
  async function submit(response,text="synthetic question"){
    ctx.pending=null;
    ctx.respond=typeof response==="function"?response:async()=>({ok:true,data:response});
    Object.assign(fields,{peekMsgInput:{value:text},peekSessionSelect:select(session),
      peekModelSelect:select(model),peekHandoffTitle:{value:"custom title"}});
    sendPeekMessage();
    await ctx.pending;
  }
  return {state,calls,status,submit};
}
function route(t,extras={}) {
  const exoHome=mkdtempSync(join(tmpdir(),"cockpit-quick-"));
  const clean=()=>rmSync(exoHome,{recursive:true,force:true,maxRetries:3});
  if(t.after)t.after(clean);else t.onTestFinished(clean);
  const handlers=new Map();
  mountSessionRelayRoutes({register(r){handlers.set(r.path,r.handler);return ()=>{};}},{
    ...extras,exoHome,readJsonBody:async req=>req.body,
    sendJson:(out,status,data)=>Object.assign(out,{ok:status>=200&&status<300,status,data})});
  return async (url,body)=>{
    const out={};
    await handlers.get(url)({method:"POST",body},out);
    return out;
  };
}

test("cockpit selected model and original session reach the loopback DSH recipient unchanged",async t=>{
  const received=[];
  const server=createServer(async(req,res)=>{
    let text="";for await(const chunk of req)text+=chunk;
    const p=JSON.parse(text);received.push(p);
    res.setHeader("Content-Type","application/json");
    res.end(JSON.stringify({ok:true,created:p.mode==="new",sessionId:p.sessionId,hostId:"dsh",deliveryId:p.deliveryId,
      workspaceDir:p.workspaceDir,selection:{model:p.model,provider:p.provider,scope:p.mode,verified:true},
      state:"replied",completed:true,reply:"recipient result"}));
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  try{
    const endpoint="http://127.0.0.1:"+server.address().port+"/host/sessions/send";
    const relay=route(t,{getConnectedShells:()=>[{hostId:"dsh",capabilities:["session.sendMessage","session.sendSelected"],
      provides:[{id:"session.sendMessage",endpoint},{id:"session.sendSelected",endpoint}]}]});
    const c=windowFixture({session:"dsh-two",model:"first::model-B"});
    await c.submit(async(url,body)=>{await relay(url,body);return {ok:false,status:0};});
    assert.equal(c.state.hostReplies.length,0);
    assert.ok(c.calls[0].body.idempotencyKey);
    assert.match(c.state.peekDraft.issue.summary,/请求号/);
    await c.submit(relay);
    assert.equal(c.calls.length,2);
    assert.deepEqual(c.calls[0],c.calls[1]);
    assert.equal(c.state.peekDraft.issue,null);
    assert.equal(received.length,1);
    const {sessionId,mode,model,provider}=received[0];
    assert.deepEqual({sessionId,mode,model,provider},{sessionId:"dsh-two",mode:"existing",provider:"first",model:"model-B"});
    assert.equal(c.state.hostReplies[0].reply,"recipient result");
    assert.match(c.state.hostReplies[0].reference,/会话设置 first \/ model-B/);
    assert.match(c.state.hostReplies[0].reference,/实际推理型号和思考档未核实/);
  }finally{server.close();await once(server,"close");}
});
test("native creation retries use the same ID and never present returned summaries as execution proof",async t=>{
  const received=[];
  const relay=route(t,{getAntigravityApi:()=>({hasCredentials:()=>true,createConversation:async input=>{
    received.push(input);
    return {ok:true,conversationId:"ag-new",runState:"RUN_STATE_IDLE",summary:"not an answer",model:"different",reply:"not an answer"};
  }})});
  const c=windowFixture({host:"antigravity",model:"requested"});
  await c.submit(async(url,body)=>{await relay(url,body);return {ok:false,status:0};});
  assert.equal(c.state.hostReplies.length,0);
  await c.submit(relay);
  assert.equal(received.length,1);
  assert.equal(received[0].model,"requested");
  assert.deepEqual(c.calls[0],c.calls[1]);
  assert.equal(c.calls[0].body.requireNativeCreation,true);
  const row=c.state.hostReplies[0];
  assert.equal(row.reply,"");
  assert.match(row.status,/未收到正式答复/);
  assert.match(row.reference,/requested/);
  assert.match(row.reference,/实际型号和思考档未核实/);
});
test("an existing AG session, an unsupported provider or an automatic host cannot silently receive a new model",async()=>{
  for(const input of [{host:"antigravity",session:"ag-old",model:"model-A"},{host:"antigravity",model:"p::model-A"},
    {host:"auto",model:"model-A"},{host:"auto",session:"specific"},{host:"",model:"studio::model-B"}]){
    const c=windowFixture(input);
    await c.submit({ok:true});
    assert.equal(c.calls.length,0);assert.ok(c.status.length>0);
  }
});
test("passive legacy request still uses the unselected mobile path, genuine replies and memory references",async()=>{
  for(const host of ["","auto"]){
    const c=windowFixture({host});
    await c.submit({ok:true,hostId:"dsh",completed:true,reply:"passive answer",memoryRefs:["fixture"]});
    assert.deepEqual(c.calls,[{url:"/api/exoskeleton/mobile/chat",body:{targetHostId:"auto",text:"synthetic question"}}]);
    assert.equal(c.state.hostReplies[0].reply,"passive answer");
    assert.equal(c.state.hostReplies[0].memoryRefs[0],"fixture");
  }
});
test("no message, receipt, idle result, in-progress text or private text substitutes for a formal reply",async()=>{
  const base={ok:true,targetHostId:"dsh",targetSessionId:"dsh-one",deliveryStatus:"sent_live",deliveryId:"DS-1",message:"status only"};
  for (const patch of [{},{reply:""},{reply:"  "},{reply:"status",deliveryStatus:"queued_in_inbox"},
    ...[{partial:true},{queued:true},{private:true},{internal:true},{completed:false},{state:"in_progress"},
      {summaryOnly:true},{pending:true},{visible:false},{ackStatus:"in_progress"}].map(e=>({...e,reply:"not final"}))]){
    const c=windowFixture({session:"dsh-one"});
    await c.submit({...base,...patch});
    assert.equal(c.state.hostReplies[0].reply,"",JSON.stringify(patch));
    assert.doesNotMatch(c.state.hostReplies[0].status,/status only/);
  }
  for(const wrong of [null,{}, {ok:false}, {targetSessionId:"dsh-two"},{sessionId:"dsh-two"},{hostId:"antigravity"},
    {workspaceDir:"/another"},{delivery:{deliveryId:"another"}},{deliveryId:""}]){
    const c=windowFixture({session:"dsh-one"});
    await c.submit(wrong && Object.keys(wrong).length?{...base,...wrong}:wrong);
    assert.equal(c.state.hostReplies.length,0,JSON.stringify(wrong));
    assert.equal(c.state.peekDraft.direct,"synthetic question");
  }
});
test("a DSH rejection preserves the requested draft, delivery number and any already created empty session",async()=>{
  const c=windowFixture({model:"first::model-B"});
  const failure={ok:false,status:409,deliveryId:"dsh-delivery",targetHostId:"dsh",error:"selection incomplete"};
  await c.submit({...failure,deliveryStatus:"selection_rejected",createdSessionId:"empty-1",promptSent:false});
  const rejection=c.state.peekDraft.issue.summary;
  for(const mark of ["selection_rejected","empty-1","正文未发送","dsh-delivery",c.calls[0].body.idempotencyKey]) assert.ok(rejection.includes(mark));
  await c.submit({...failure,deliveryStatus:"selection_unconfirmed"});
  const uncertain=c.state.peekDraft.issue.summary;
  assert.match(uncertain,/selection_unconfirmed/);assert.doesNotMatch(uncertain,/正文未发送/);
  assert.equal(c.calls[0].body.idempotencyKey,c.calls[1].body.idempotencyKey);
  assert.equal(c.state.hostReplies.length,0);
  await c.submit(failure,"changed");
  assert.notEqual(c.calls[0].body.idempotencyKey,c.calls[2].body.idempotencyKey);
});
test("handoff preserves title and chosen target and only presents a receipt",async()=>{
  const c=windowFixture({mode:"handoff",session:"target"});
  await c.submit({ok:true,noteId:"n-1",note:{targetSessionId:"target"},message:"handoff accepted"});
  assert.equal(c.calls[0].url,"/api/exoskeleton/bus/handoff");
  assert.equal(c.calls[0].body.title,"custom title");
  assert.equal(c.calls[0].body.targetSessionId,"target");
  assert.equal(c.state.hostReplies[0].reply,"");
});