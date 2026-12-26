// No real phone, host, or installed plugin. Verify the production request
// envelope against a loopback-only temporary daemon and two local stdio clients.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { openClient } from "../shells/codex/client.mjs";
import { decryptE2eeEnvelope, encryptE2eeEnvelope } from "./remote-tunnel.mjs";
import { startExoskeletonDaemon } from "./server.mjs";
const {test}=process.env.VITEST?await import("vitest"):await import("node:test");
const file=rel=>fileURLToPath(new URL("../"+rel,import.meta.url));
const ref=t=>({ticketId:t.ticketId,ticketRef:t.ticketRef});
const lines=p=>p.messages.map(row=>row.text).join("\n");
const check=(ok,where)=>assert.equal(ok,true,where);
async function exercise(){
  const root=await realpath(await mkdtemp(join(tmpdir(),"exo-activity-")));
  const home=join(root,"home"),work=join(root,"left","同名项目"),other=join(root,"right","同名项目");
  const runtime=join(home,"runtime.json"),distDir=join(root,"dist"),clients=[];
  const sid=randomUUID(),second=randomUUID();
  let core;
  try{
    for(const path of [work,other,home])await mkdir(path,{recursive:true});
    await build({entryPoints:[file("core/entry.ts")],outfile:join(distDir,"kernel.mjs"),bundle:true,
      target:"node24",platform:"node",format:"esm",external:["node:*"]});
    core=await startExoskeletonDaemon({host:"127.0.0.1",port:0,isolated:true,homeDir:home,workspaceDir:work,distDir,
      runtimeFilePath:runtime,legacyEndpointPath:null,discoveryPort:null,allowLiveHostDiscovery:false,
      disableHostProcessDiscovery:true,findCloudflaredFn:()=>null,frpOptions:{findFrpcFn:()=>""}});
    assert.ok(core.isIsolated && core.liveHostDiscoveryBlocked);
    assert.equal(new URL(core.origin).hostname,"127.0.0.1");
    const post=(path,body,headers={})=>fetch(core.origin+path,{method:"POST",redirect:"error",
      headers:{"content-type":"application/json",...headers},body:JSON.stringify(body)});
    const pair=await (await fetch(core.origin+"/api/workbench-v2/mobile/pair-uri",{redirect:"error"})).json();
    const key={keyId:pair.keyId,keyBuf:Buffer.from(pair.e2eeKey,"base64")};
    const history={action:"history",mode:"existing",targetHostId:"antigravity",workspaceDir:work,sessionId:sid};
    assert.equal((await post("/api/exoskeleton/mobile/chat",history)).status,403);
    const mobile=async(delta={})=>{
      const env=encryptE2eeEnvelope({...key,ts:Date.now(),nonce:randomUUID(),
        plaintextObj:{path:"/api/exoskeleton/mobile/chat",method:"POST",body:{...history,...delta}}});
      const reply=await post("/api/exoskeleton/v1/e2ee",env,{authorization:"Bearer "+pair.token,
        "x-exo-enc":"aes-256-gcm-v1","x-exo-key-id":pair.keyId});
      assert.equal(reply.status,200);
      return decryptE2eeEnvelope({...key,isResponse:true,envelope:await reply.json()});
    };
    const page=async(delta={})=>{
      const r=await mobile(delta);
      assert.equal(r.status,200,r.data.reason||r.data.error);
      assert.equal(r.data.scope,"relay");
      assert.equal(r.data.hostId,delta.targetHostId||history.targetHostId);
      assert.equal(r.data.sessionId,delta.sessionId||history.sessionId);
      assert.equal(r.data.workspaceDir,delta.workspaceDir||work);
      return r.data;
    };
    const wrong=async delta=>{
      const r=await mobile(delta);
      assert.ok(r.status>=400 && !r.data.ok);
      assert.ok(!r.data.messages?.length);
    };
    await wrong({workspaceDir:other});
    await wrong({hostId:"dsh"});
    await wrong({targetSessionId:second});
    await wrong({mode:"new"});
    await wrong({cursor:"invalid-cursor"});
    async function ag(id){
      const env={ANTIGRAVITY_CONVERSATION_ID:id,EXOSKELETON_HOME:home,EXOSKELETON_RUNTIME_FILE:runtime,
        EXOSKELETON_WORKSPACE:work,EXOSKELETON_NO_AUTO_START:"1",EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY:"1",
        EXOSKELETON_ALLOW_LIVE_HOST_DISCOVERY:"0",HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,
        CODEX_HOME:join(home,".codex"),TMP:root,TEMP:root,TMPDIR:root,NODE_ENV:"test"};
      for(const k of ["windir","SystemRoot","SystemDrive","COMSPEC","PATHEXT"])if(process.env[k])env[k]=process.env[k];
      const c=await openClient({cwd:root,env,args:[file("shells/antigravity/server/mcp-server.mjs")]});
      clients.push(c);
      return async(action,args={},workspaceDir=work)=>{
        const r=await c.invoke("exo_organ",{op:"call",organId:"project-team",workspaceDir,action,args});
        check(r.ok,action);
        return r.data;
      };
    }
    const creator=await ag(sid),peer=await ag(second);
    // The DSH peer has the exact same identifier as the primary AG actor.
    const reviewer=async(action,args={},workspaceDir=work)=>{
      const res=await post("/api/exoskeleton/organ/call",{organId:"project-team",action,workspaceDir,args,
        actor:"dsh",sessionId:sid});
      const r=await res.json();
      assert.equal(r.ok,true,r.error||action);
      return r.data;
    };
    const direction=await creator("direction",{key:"隔离",source:"direct-user",summary:"合成机主方向",
      quote:"合成机主方向",requestId:"direction-a",directionRef:(await creator("status")).directionRef});
    const directionRef=(await creator("status")).directionRef;
    assert.ok(directionRef && direction);
    const act=(who,action,args={})=>who(action,{directionRef,...args});
    const step=(who,ticket,action,args)=>act(who,action,{...ref(ticket),...args});
    await act(peer,"align",{requestId:"second-align",note:"同宿主另一会话"});
    await act(reviewer,"align",{requestId:"review-align",note:"另一宿主同编号"});
    await act(creator,"discuss",{requestId:"design-note",note:"本会话讨论 C:\\Test Folder\\hidden-file.md"});
    const initial=await page();
    assert.match(lines(initial),/合成机主方向/);
    assert.match(lines(initial),/本会话讨论.*本机路径已省略/);
    assert.doesNotMatch(lines(initial),/同宿主另一会话|另一宿主同编号|hidden-file/);
    assert.match(initial.notice,/项目工作/);
    await act(creator,"commit",{node:{id:"activity",title:"隔离工作记录",summary:"演练"},whyChanged:"合成项目"});
    const {nodeRef}=await creator("resume",{nodeId:"activity"});
    const task=await act(creator,"dispatch",{requestId:"issued",nodeId:"activity",nodeRef,title:"同名",task:"合成用例"});
    const started=await step(creator,task,"start",{requestId:"started"});
    const claim=await act(creator,"claim",{ticketId:started.ticketId,requestId:"mine",scope:"demo",note:"只改演练文件"});
    await act(creator,"release",{claimId:claim.id,requestId:"release",note:"演练完成"});
    const filePath=join(work,"demo.txt");
    const deliver=async(t,v,extra={})=>{
      await writeFile(filePath,v);
      return step(creator,t,"submit",{deliveryVersion:v,usageGuide:"仅供验收端的说明",deliverables:["demo.txt"],...extra});
    };
    const verdict=(v,value)=>({testedVersion:v,verdict:value,environment:"合成项目",report:"限定验收原文",
      blueprintCheck:"依照蓝图复查交付文件",operations:["只读原件"],coveredScope:["演练功能"],missingBlocks:[],uncoveredScope:[]});
    const sent=await deliver(started,"v1");
    await act(reviewer,"finding",{...ref(sent),requestId:"finding-1",testedVersion:"v1",
      stage:"observed",summary:"只显示公开初步发现"});
    const failed=await step(reviewer,sent,"review",verdict("v1","fail"));
    const fixing=await step(creator,failed,"rework",{requestId:"fix",reason:"按证据操作"});
    const secondVersion=await deliver(fixing,"v2",{requestId:"new-submit"});
    assert.equal((await deliver(fixing,"v2",{requestId:"new-submit"})).replay,true);
    const pass={...verdict("v2","pass"),requestId:"new-review"};
    const done=await step(reviewer,secondVersion,"review",pass);
    assert.equal(done.column,"done");
    assert.equal((await step(reviewer,secondVersion,"review",pass)).replay,true);
    const marker=await creator("status");
    const personal=await page();
    const mine=lines(personal);
    for(const part of ["派发工单","开始施工","认领范围","交还范围","开始返工"])
      assert.ok(mine.includes(part),part);
    assert.equal((mine.match(/提交验收/g)||[]).length,2);
    assert.match(mine,/提交验收.*v1/);assert.match(mine,/提交验收.*v2/);
    assert.doesNotMatch(mine,/独立验收|初步发现|限定验收原文|仅供验收端|另一宿主|另一会话/);
    assert.ok(personal.messages.every(m=>m.role==="assistant"&&m.phase==="commentary"));
    const theirs=await page({sessionId:second});
    assert.equal(theirs.messages.length,1);
    assert.match(lines(theirs),/同宿主另一会话/);
    const dsh=await page({targetHostId:"dsh"});
    const theirsText=lines(dsh);
    assert.equal((theirsText.match(/独立验收/g)||[]).length,2);
    assert.match(theirsText,/另一宿主同编号/);
    assert.match(theirsText,/只显示公开初步发现/);
    assert.match(theirsText,/v1】\n未通过.*当时判定/);
    assert.match(theirsText,/v2】\n通过.*当时判定/);
    assert.doesNotMatch(theirsText,/提交验收|限定验收原文|同宿主另一会话|本会话讨论/);
    assert.equal((await page({sessionId:randomUUID()})).messages.length,0);
    assert.deepEqual((await page()).messages,personal.messages);
    assert.equal((await creator("status")).lastSeq,marker.lastSeq);
    const otherRef=(await peer("status",{},other)).directionRef;
    await peer("discuss",{requestId:"second-project",directionRef:otherRef,note:"同名目录的另一项目"},other);
    const swapped=await page({sessionId:second,workspaceDir:other});
    assert.equal(swapped.messages.length,1);
    assert.match(lines(swapped),/同名目录的另一项目/);
    assert.deepEqual((await page({sessionId:second})).messages,theirs.messages);
    assert.equal((await page({workspaceDir:other})).messages.length,0);
    for(let n=0;n<26;n++)await act(peer,"discuss",{requestId:"page-"+n,note:"第"+n+"条记录"});
    const latest=await page({sessionId:second});
    assert.equal(latest.messages.length,24);
    assert.ok(latest.nextCursor);
    await act(peer,"discuss",{requestId:"late",note:"翻页之后才写入"});
    const older=await page({sessionId:second,cursor:latest.nextCursor});
    assert.equal(older.messages.length,3);
    assert.equal(older.nextCursor,undefined);
    const joined=[...older.messages,...latest.messages];
    assert.equal(new Set(joined.map(m=>m.id)).size,27);
    assert.deepEqual(joined.slice(1).map(m=>m.text.split("\n").at(-1)),
      Array.from({length:26},(_,n)=>"第"+n+"条记录"));
    await wrong({sessionId:second,workspaceDir:other,cursor:latest.nextCursor});
    await wrong({sessionId:sid,cursor:latest.nextCursor});
    await wrong({sessionId:second,targetHostId:"dsh",cursor:latest.nextCursor});
  }finally{
    for(const c of clients)await c.close();
    await core?.close();
    await rm(root,{recursive:true,force:true,maxRetries:3});
  }
}
const label="临时双会话和同号异宿主项目工作，旧版与带号提交和验收经真实配对回环仍只属于本人";
if(process.env.VITEST)test(label,exercise,100000);
else test(label,{timeout:100000},exercise);
