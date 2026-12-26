const {test}=process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import {resolve} from "node:path";
import {sendDshRelayTurn,sendDshRoomTurn,sendDshMobileTurn} from "./dsh-mobile-turn.js";
import {createDshSessionRuntime} from "./host-config.js";

const cwd=resolve("example");
function fixture() {
  let calls=[];
  const row={session:{id:"old",cwd,model:{model:"flash-1",provider:"p"}}};
  const rows=[row];
  const groups=[{provider:"p",models:[{id:"flash-1",name:"Flash"}]},
    {provider:"q",models:[{id:"flash-1",name:"Flash"}]}];
  const sc={
    async create({cwd:dir}){calls.push("create");assert.equal(dir,cwd);rows.push({session:{id:"new",cwd}});return {sessionId:"new"};},
    async selectModel({model,provider,sessionId}){calls.push("select");assert.equal(sessionId,"new");rows.at(-1).session.model={model,provider};return {ok:true};},
    async prompt(r){calls.push("prompt:"+r.sessionId);return {sessionId:r.sessionId,requestId:r.requestId,completed:true,reply:"final answer"};},
    async wait(){throw new Error("a later turn cannot identify this answer");}
  };
  const deps={agents:()=>({list:()=>rows}),controller:()=>sc,spawn:opts=>createDshSessionRuntime(sc).spawn(opts),
    getConfig:()=>({availableModelGroups:groups}),defaultWorkspace:()=>cwd};
  const body={workspaceDir:cwd,fromHost:"codex",deliveryId:"SD-test-1",mode:"existing",sessionId:"old",
    model:"flash-1",provider:"p",message:"Test"};
  const fresh={...body,sessionId:undefined,mode:"new"};
  return {row,rows,groups,sc,calls,deps,body,fresh};
}
test("existing session uses one exact model, provider, project and origin; no changes",async()=>{
  const {body,deps,calls,row,rows}=fixture();
  for (const extra of [{provider:"q"},{model:"flash"},{model:"Flash"},{workspaceDir:resolve("elsewhere")},
    {model:" flash-1 "},{provider:"q".repeat(81)},{thinkingLevel:"low"},{sessionId:"old "},{targetSessionId:"another"}]) {
    assert.equal((await sendDshRelayTurn({...body,...extra},deps)).ok,false);
  }
  rows.push(row);
  assert.equal((await sendDshRelayTurn(body,deps)).ok,false);rows.pop();
  row.session.header={cwd:resolve("other")};
  assert.equal((await sendDshRelayTurn(body,deps)).ok,false);
  row.session.header={model:{provider:"q",model:"flash-1"}};
  assert.equal((await sendDshRelayTurn(body,deps)).ok,false);delete row.session.header;
  assert.deepEqual(calls,[]);
  const result=await sendDshRelayTurn(body,deps);
  assert.equal(result.reply,"final answer");
  assert.deepEqual(result.selection,{provider:"p",model:"flash-1",verified:true,scope:"existing"});
  assert.deepEqual(calls,["prompt:old"]);
});
test("new selection never picks a partial label, first provider or default",async()=>{
  const {fresh,deps,calls,sc}=fixture();
  for (const extra of [{provider:undefined},{model:undefined},{model:"Flash"},{model:"flash"},
    {provider:"absent"},{effort:"low"},{modelId:"unavailable"}])
    assert.equal((await sendDshRelayTurn({...fresh,...extra},deps)).ok,false);
  delete sc.selectModel;
  assert.equal((await sendDshRelayTurn(fresh,deps)).ok,false);
  assert.deepEqual(calls,[]);
});
test("the new session must acknowledge an exact choice and display it before prompting",async()=>{
  for (const response of [false,{accepted:false},{ok:false},{model:"other"},{provider:"q"},{sessionId:"old"},null]) {
    const {fresh,sc,calls,deps}=fixture();
    sc.selectModel=async()=>response;
    const result=await sendDshRelayTurn(fresh,deps);
    assert.equal(result.ok,false);
    assert.equal(result.sessionId,"new");
    assert.equal(result.promptSent,false);
    assert.deepEqual(calls,["create"]);
  }
  const {fresh,calls,deps}=fixture();
  const res=await sendDshRelayTurn(fresh,deps);
  assert.deepEqual(res.selection,{provider:"p",model:"flash-1",verified:true,scope:"new"});
  assert.deepEqual(calls,["create","select","prompt:new"]);
});
test("an old ID on create cannot change an existing session",async()=>{
  const {fresh,sc,calls,deps}=fixture();
  sc.create=async()=>({sessionId:"old"});
  const result=await sendDshRelayTurn(fresh,deps);
  assert.equal(result.ok,false);assert.deepEqual(calls,[]);
});
test("mobile and project-room keep their original target and reject a conflicting choice",async()=>{
  const {body,sc,deps,calls}=fixture();
  for(const [route,extra] of [[sendDshMobileTurn,{pairedMobileTurn:true,fromHost:"shellmind"}],
                             [sendDshRoomTurn,{projectRoomTurn:true,fromHost:"project-room"}]]) {
    const b={...body,...extra};
    assert.equal((await route({...b,model:"other"},deps)).ok,false);
    assert.equal((await route({...b,model:undefined,provider:undefined},deps)).reply,"final answer");
  }
  assert.deepEqual(calls,["prompt:old","prompt:old"]);
  sc.prompt=async()=>({reply:"not a final",pending:true});
  assert.equal((await sendDshRelayTurn(body,deps)).reply,undefined);
});
