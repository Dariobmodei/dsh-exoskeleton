// Temporary kernel, synthetic stdio identities and two same-name projects.
// Never launch an installed host or read user credentials.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { openClient } from "../shells/codex/client.mjs";
import { startExoskeletonDaemon } from "../daemon/server.mjs";
const {test}=process.env.VITEST?await import("vitest"):await import("node:test");
const file=rel=>fileURLToPath(new URL("../"+rel,import.meta.url));
import { coordinate, projectTeam, view } from "./team/coordination.mjs";
const replayNotice=/对齐.*会话.*(status|resume).*needsAlignment.*新.*requestId/;
async function exercise(){
  const root=await realpath(await mkdtemp(join(tmpdir(),"exo-align-")));
  const home=join(root,"home"),a=join(root,"A","同名"),b=join(root,"B","同名");
  const runtime=join(home,"runtime.json"),distDir=join(root,"dist");
  const clients=[],shared=randomUUID();
  let daemon;
  try{
    for(const dir of [a,b,home])await mkdir(dir,{recursive:true});
    await build({entryPoints:[file("core/entry.ts")],outfile:join(distDir,"kernel.mjs"),bundle:true,
      target:"node24",platform:"node",format:"esm",external:["node:*"]});
    const boot=()=>startExoskeletonDaemon({host:"127.0.0.1",port:0,isolated:true,homeDir:home,workspaceDir:a,distDir,
      runtimeFilePath:runtime,legacyEndpointPath:null,discoveryPort:null,allowLiveHostDiscovery:false,
      disableHostProcessDiscovery:true,findCloudflaredFn:()=>null,frpOptions:{findFrpcFn:()=>""}});
    daemon=await boot();
    assert.ok(daemon.isIsolated && daemon.liveHostDiscoveryBlocked);
    assert.equal(new URL(daemon.origin).hostname,"127.0.0.1");
    async function participant(actor,sid){
      const ag=actor==="antigravity";
      const env={...(sid?{[ag?"ANTIGRAVITY_CONVERSATION_ID":"CODEX_THREAD_ID"]:sid}:{}),EXOSKELETON_HOME:home,
        EXOSKELETON_RUNTIME_FILE:runtime,EXOSKELETON_WORKSPACE:a,EXOSKELETON_NO_AUTO_START:"1",
        EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY:"1",EXOSKELETON_ALLOW_LIVE_HOST_DISCOVERY:"0",
        HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,CODEX_HOME:join(home,".codex"),
        TMP:root,TEMP:root,TMPDIR:root,NODE_ENV:"test"};
      for(const k of ["windir","SystemRoot","SystemDrive","COMSPEC","PATHEXT"])if(process.env[k])env[k]=process.env[k];
      const c=await openClient({cwd:root,env,...(ag?{args:[file("shells/antigravity/server/mcp-server.mjs")]}:{})});
      clients.push(c);
      const run=async(action,args={},workspaceDir=a)=>{
        const result=await c.invoke("exo_organ",{op:"call",organId:"project-team",workspaceDir,action,args});
        return result.via==="hot_organ"?result.data:result;
      };
      return run;
    }
    const host=await participant("codex",shared);
    const first=await participant("antigravity",shared);
    const second=await participant("antigravity",randomUUID());
    const old=await participant("antigravity");
    const choose=async(ws,n,replaces)=>{
      const {directionRef}=await host("status",{},ws);
      return host("direction",{directionRef,key:"样例",requestId:"direction-"+n,source:"direct-user",
        quote:"方向"+n,summary:"方向"+n,...(replaces?{replaces}:{})},ws);
    };
    const direction=await choose(a,1),directionRef=direction.directionRef;
    const aligned={requestId:"same-id",directionRef,note:"已阅读本轮方向"};
    const checkMine=async(who,needs,ws=a)=>{
      for(const action of ["status","resume"]){
        const status=await who(action,{},ws);
        assert.equal(status.alignmentScope,"session");
        assert.equal(status.needsAlignment,needs);
      }
    };
    const mine=(who,requestId)=>who("request_status",{operation:"align",requestId});
    await checkMine(first,true);
    await checkMine(second,true);
    const firstReceipt=await first("align",aligned);
    const repeat=await first("align",{note:aligned.note,directionRef,requestId:aligned.requestId});
    assert.equal(repeat.id,firstReceipt.id);
    assert.equal(repeat.replay,true);
    assert.equal(repeat.superseded,false);
    assert.equal((await mine(first,aligned.requestId)).receiptState,"recorded");
    const prior=(await first("status")).lastSeq;
    let oldReplay,refused;
    try{oldReplay=await second("align",aligned)}catch(error){refused=error}
    const own=await second("resume"),rows=(await second("history")).entries;
    const proof={replayed:oldReplay?.replay===true,returnedFirstId:oldReplay?.id===firstReceipt.id,
      needsAlignment:own.needsAlignment,scope:own.alignmentScope,unchanged:prior===own.lastSeq,
      receiptState:(await mine(second,aligned.requestId)).receiptState,
      alignRows:rows.filter(r=>r.action==="align").length};
    assert.deepEqual(proof,{replayed:false,returnedFirstId:false,needsAlignment:true,
      scope:"session",unchanged:true,receiptState:"unknown",alignRows:1});
    assert.match(refused.message,replayNotice);
    assert.equal(refused.message.includes(shared),false);
    await checkMine(first,false);
    await checkMine(second,true);
    await assert.rejects(first("align",{...aligned,note:"改动确认内容"}),/不同内容/);
    await assert.rejects(first("discuss",aligned),/不同内容/);
    await assert.rejects(old("align",aligned),replayNotice);
    await assert.rejects(old("request_status",{requestId:aligned.requestId}),/原写入会话/);
    const legacy={...aligned,requestId:"old-id"};
    const unsigned=await old("align",legacy);
    const unsignedReplay=await old("align",legacy);
    assert.equal(unsignedReplay.replay,true);
    assert.equal(unsigned.id,unsignedReplay.id);
    assert.equal((await old("status")).alignmentScope,"host");
    await assert.rejects(second("align",legacy),replayNotice);
    assert.equal((await mine(second,legacy.requestId)).receiptState,"unknown");
    await checkMine(second,true);
    const ownRequest={...aligned,requestId:"new-id"};
    const independent=await second("align",ownRequest);
    assert.notEqual(independent.id,firstReceipt.id);
    assert.notEqual(independent.id,unsigned.id);
    assert.equal((await mine(second,ownRequest.requestId)).confirmed,true);
    await checkMine(second,false);
    const crossHost=await host("align",aligned);
    assert.notEqual(crossHost.id,firstReceipt.id);
    assert.equal(crossHost.actor,"codex");
    assert.equal((await host("align",aligned)).id,crossHost.id);
    const bDirection=await choose(b,1);
    await checkMine(second,true,b);
    await second("align",{...aligned,directionRef:bDirection.directionRef},b);
    await checkMine(second,false,b);
    await checkMine(first,true,b);
    const changed=await choose(a,2,direction.id);
    await checkMine(first,true);
    await checkMine(second,true);
    assert.equal((await first("align",aligned)).superseded,true);
    await assert.rejects(second("align",aligned),replayNotice);
    await assert.rejects(first("align",{...aligned,directionRef:changed.directionRef}),/不同内容/);
    await assert.rejects(second("align",{...aligned,requestId:"stale-id"}),/方向/);
    await checkMine(first,true);
    await checkMine(second,true);
    const race={...aligned,directionRef:changed.directionRef,requestId:"concurrent-id"};
    const contenders=[first,second];
    const results=await Promise.allSettled(contenders.map(who=>who("align",race)));
    assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
    const winner=results.findIndex(r=>r.status==="fulfilled");
    assert.match(results[1-winner].reason.message,replayNotice);
    await checkMine(contenders[winner],false);
    await checkMine(contenders[1-winner],true);
    const tail=(await host("history")).entries;
    assert.equal(tail.filter(e=>e.action==="align").length,5);
  }finally{
    for(const c of clients)await c.close();
    await daemon?.close();
    await rm(root,{recursive:true,force:true,maxRetries:3});
  }
}
const label="同一宿主两会话必须分别确认，拒绝跨会话重放并能以本人新号恢复";
if(process.env.VITEST)test(label,exercise,100000);
else test(label,{timeout:100000},exercise);

function fixture(){
  const list=[];
  const timeline={readAll:()=>list.slice(),append:record=>{
    const seq=list.length+1;
    const event={...record,id:"ev-"+seq,seq,recordedAt:new Date().toISOString()};
    list.push(event);
    return event;
  }};
  const ws="temporary-project";
  const api={timeline,ws,actor:"dsh",kernel:{getState:()=>({tickets:{columns:{backlog:[{ticketId:"T-0001"}]}}})},
    assertCurrent:()=>{}};
  const team=()=>projectTeam(timeline,ws);
  const run=(sessionId,action,args)=>coordinate({...api,sessionId},team(),action,args);
  const {directionRef}=run("initiator","direction",{directionRef:team().ref,requestId:"direction",source:"direct-user",
    key:"样例",quote:"样例",summary:"样例"});
  return {run,directionRef,team,list};
}
test("无身份的老记录不能替实名 DSH 确认，缺失会话号也不能取走别人的确认",()=>{
  const {run,directionRef,team,list}=fixture();
  const row={directionRef,requestId:"legacy",note:"已读"};
  const legacy=run(undefined,"align",row);
  assert.equal(run("","align",row).id,legacy.id);
  assert.equal(view(team(),"dsh").alignmentScope,"host");
  assert.throws(()=>run("local-a","align",row),replayNotice);
  assert.equal(view(team(),"dsh","local-a").needsAlignment,true);
  const own={...row,requestId:"real"};
  const recorded=run("local-a","align",own);
  assert.equal(run("local-a","align",own).id,recorded.id);
  for(const other of ["local-b",undefined,""])assert.throws(()=>run(other,"align",own),replayNotice);
  assert.equal(view(team(),"dsh","local-b").needsAlignment,true);
  assert.equal(view(team(),"dsh","local-a").needsAlignment,false);
  assert.equal(view(team(),"codex","local-a").needsAlignment,true);
  assert.equal(list.length,3);
});
test("原认领与交还保留原提示，跨会话重放不改变范围和期限",()=>{
  const {run,directionRef,team,list}=fixture();
  const args={directionRef,requestId:"hold",ticketId:"T-0001",scope:"src",minutes:20,note:"临时"};
  const claim=run("owner-A","claim",args);
  assert.equal(run("owner-A","claim",args).until,claim.until);
  const existing=/该认领或交还请求属于另一会话，请按本会话实际认领记录核对/;
  assert.throws(()=>run("owner-B","claim",args),existing);
  assert.throws(()=>run(undefined,"claim",args),existing);
  assert.equal(team().claims.get(claim.id).until,claim.until);
  const release={directionRef,requestId:"release",claimId:claim.id,note:"交还"};
  const receipt=run("owner-A","release",release);
  assert.equal(run("owner-A","release",release).id,receipt.id);
  assert.throws(()=>run("owner-B","release",release),existing);
  assert.throws(()=>run(undefined,"release",release),existing);
  assert.equal(team().claims.size,0);
  assert.equal(list.length,3);
});

