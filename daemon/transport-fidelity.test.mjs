const {test}=process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import { createE2eeStreamHandlers } from "./e2ee-stream-handlers.mjs";
import { mountBorrowRoutes } from "./borrow-routes.mjs";
import { explicitHostReply, validateStreamSelection } from "./host-execution.mjs";

const route={hostId:"antigravity",requestId:"job-1",mode:"new",text:"synthetic",deviceId:"one",paired:true};
test("stream refuses unsupported selectors before transport, no automatic fallback",async ()=>{
  let calls=0;
  const handlers=createE2eeStreamHandlers({materialStore:{},sessionRelay:{
    listAllSessions:async()=>({sessions:[],hosts:[]}),
    sendToSession:async()=>{calls++;return {ok:false,reason:"no_target_host"};}
  },dispatchInternalPostJson:async()=>{calls++;throw Error("unexpected secondary target");}});
  for(const patch of [{effort:"low"},{tier:"high"},{generationConfig:{thinkingConfig:{budget:10}}},
    {model:"x".repeat(81)},{model:"a",sessionId:"existing"},{provider:"other"},
    {hostId:"auto",model:"b"},{hostId:"codex",model:"a"},{hostId:"dsh",model:"a",action:"receipt"}]){
    const r=await handlers.onSessionSend({...route,...patch});
    assert.equal(r.ok,false,JSON.stringify(patch));
  }
  assert.equal(calls,0);
  assert.equal(validateStreamSelection({model:"flash"},{hostId:"antigravity",requestId:"generated"}).ok,false);
  assert.equal(validateStreamSelection({model:"x",provider:"local"},{hostId:"dsh"}),null);
});
test("acceptance gives a status, never a token, fake answer, generated artifact or completion",async ()=>{
  const deltas=[],sent=[];
  const handlers=createE2eeStreamHandlers({materialStore:{},sessionRelay:{
    listAllSessions:async()=>({sessions:[],hosts:[{hostId:"antigravity",supportsCreateLive:true}]}),
    sendToSession:async p=>{
      sent.push(p);
      return {ok:true,targetHostId:p.targetHostId,targetSessionId:"new-id",deliveryStatus:"created_live",
        message:"accepted status",deliveryId:"synthetic-1",execution:{requestedModel:p.model,actualModel:null}};
    }
  }});
  const result=await handlers.onSessionSend({...route,model:"choose-me",emitDelta:d=>deltas.push(d)});
  assert.equal(sent.length,1);assert.equal(sent[0].model,"choose-me");
  assert.equal(sent[0].requireNativeCreation,true);
  assert.equal(result.ok,true);assert.equal(result.completed,false);assert.equal(result.reply,undefined);
  assert.equal(result.execution.requestedModel,"choose-me");
  assert.equal(result.sessionId,"new-id");
  assert.equal(deltas.at(-1).stage,"accepted");
  assert.ok(deltas.every(d=>d.kind!=="token" && !d.artifact));
});
test("an explicit model on a supported host never falls back to a timeline or another host",async()=>{
  let fallback=0;
  const h=createE2eeStreamHandlers({materialStore:{},sessionRelay:{
    listAllSessions:async()=>({sessions:[],hosts:[]}),
    sendToSession:async()=>({ok:false,reason:"no_target_host",error:"offline"})
  },dispatchInternalPostJson:async()=>{fallback++;}});
  const v=await h.onSessionSend({...route,hostId:"dsh",model:"exact"});
  assert.equal(v.ok,false);assert.equal(fallback,0);
});
test("borrowed RPC and command responses do not substitute a provider message for a reply",async()=>{
  for(const mode of ["rpc","command"]){
    const url="http://127.0.0.1:8088/mock",sessions=[],calls=[];
    const capability=mode==="rpc"?"demo.echo":"host.delegate";
    let payload={ok:true,summary:"summary",message:"accepted"};
    mountBorrowRoutes({register(r){sessions.push(r);return ()=>{};}},{
      getConnectedShells:()=>[{hostId:"fixture",hostName:"test",connected:true,callbackUrl:url,
        capabilities:[capability],provides:[{id:capability,endpoint:url,mode}]}],
      resolveLoopbackCommandUrl:()=>url,
      readJsonBody:async req=>req.body,
      postLocalCommand:async(_url,input)=>{calls.push(input);return {status:200,data:payload};},
      sendJson:(res,status,body)=>Object.assign(res,{status,body})
    });
    const send=async patch=>{
      const out={};
      await sessions.find(x=>x.path.endsWith("bus/borrow")).handler(
        {method:"POST",body:{capability,task:"synthetic",targetHostId:"fixture",fromHost:"test",...patch}},out);
      return out.body;
    };
    for(const patch of [{model:"requested"},{thinkingLevel:"low"},{effort:"high"}])
      assert.equal((await send(patch)).reason,"selection_unsupported");
    assert.equal(calls.length,0);
    const accepted=await send({});
    assert.equal(accepted.ok,true);assert.equal(accepted.reply,undefined);
    assert.equal(accepted.replyConfirmed,false);assert.equal(accepted.data.message,"accepted");
    payload={ok:true,reply:"explicit"};
    assert.equal((await send({})).reply,"explicit");
  }
  for(const patch of [{summaryOnly:true},{partial:true},{private:true},{internal:true},{state:"in_progress"},
    {completed:false},{queued:true},{ackStatus:"in_progress"},{ok:false}])
    assert.equal(explicitHostReply({reply:"unverified",...patch}),"");
});
