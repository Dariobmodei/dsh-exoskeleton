import assert from "node:assert/strict";
import { resolve } from "node:path";
import { sendDshMobileTurn, sendDshRoomTurn } from "../loader/dsh-mobile-turn.js";
import { roomDshResult } from "./project-room-dsh.mjs";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
const sid="dsh-test",ws=resolve("synthetic-room"),deliveryId="SD-test";
const room={mode:"existing",sessionId:sid,workspaceDir:ws,deliveryId,fromHost:"project-room",projectRoomTurn:true,message:"合成通知"};
const mobile={mode:"existing",sessionId:sid,workspaceDir:ws,deliveryId,fromHost:"shellmind",pairedMobileTurn:true,message:"手机信件"};
const session={id:sid,cwd:ws};
const source=fn=>{
  const runtime={prompt:fn};
  return {controller:()=>runtime,agents:()=>({list:()=>[{session}]})};
};
test("DSH 群信与手机私信的来源互斥，不允许标志混用或切换原目录",async()=>{
  let n=0;
  const deps=source(()=>{n++;return {reply:"合成原答复"};});
  for(const [send,body] of [[sendDshRoomTurn,mobile],[sendDshMobileTurn,room],
    [sendDshRoomTurn,{...room,pairedMobileTurn:true}],[sendDshMobileTurn,{...mobile,projectRoomTurn:true}],
    [sendDshRoomTurn,{...room,workspaceDir:resolve("other")}],[sendDshRoomTurn,{...room,mode:"new"}],
    [sendDshRoomTurn,{...room,fromHost:"shellmind"}],[sendDshMobileTurn,{...mobile,fromHost:"project-room"}]])
    assert.equal((await send(body,deps)).ok,false);
  assert.equal(n,0);
  for(const [send,body] of [[sendDshRoomTurn,room],[sendDshMobileTurn,mobile]])
    assert.equal((await send(body,deps)).reply,"合成原答复");
  assert.equal(n,2);
});
test("DSH 只有本次原会话正式可见回复或显式签收才计已读",async()=>{
  const reply="第一段\n第二段，完成本次工作。";
  const d=await sendDshRoomTurn(room,source(({requestId,sessionId})=>({requestId,sessionId,reply})));
  assert.deepEqual(roomDshResult(d,room),{deliveryId,sessionId:sid,state:"replied",reply});
  const ack=await sendDshRoomTurn(room,source(({requestId,sessionId})=>({requestId,sessionId,
    ackedBy:"dsh",ackedSessionId:sid,ackEvidence:"本人读到编号 441",ackStatus:"acknowledged"})));
  assert.deepEqual(roomDshResult(ack,room),{deliveryId,sessionId:sid,state:"acknowledged",summary:"本人读到编号 441"});
  for(const change of [{deliveryId:null},{deliveryId:"SD-other"},{sessionId:"other"},{hostId:"codex"},
    {conversationId:"other"},{sessionId:undefined},{workspaceDir:resolve("other")},{completed:false},
    {state:"in_progress"},{hidden:true},{queued:true},{partial:true},{summaryOnly:true},{phase:"commentary"}])
    assert.ok(!roomDshResult({...d,...change},room).reply);
  for(const result of [{reply,summaryOnly:true},{reply,private:true},{reply,queued:true},{reply,partial:true},
    {reply,internal:true},{reply,hidden:true},{reply,visible:false},{reply,requestId:"other"},{reply,sessionId:"other"},
    {reply,workspaceDir:resolve("other")},{reply,phase:"commentary"},{reply,ackStatus:"in_progress"},
    {reply,ackStatus:"acknowledged"},{reply,ackStatus:"in_progress",state:"in_progress"},
    {ackStatus:"acknowledged",ackEvidence:"仅宿主返回"},{accepted:true}]) {
    const result2=await sendDshRoomTurn(room,source(()=>result));
    const proof=roomDshResult(result2,room);
    assert.ok(!proof.reply&&!proof.summary);
  }
});
