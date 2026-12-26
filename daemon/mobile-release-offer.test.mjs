const {test}=process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createServer} from "node:http";
import {fileURLToPath} from "node:url";
import {once} from "node:events";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {mkdtemp,mkdir,writeFile,rm,readFile} from "node:fs/promises";
import {releaseDir,packageName,createMobileUpdate} from "./mobile-update.mjs";
import {createOfferReader,releaseCard} from "./mobile-release-offer.mjs";
import {mountMobileRelayRoutes} from "./mobile-relay.mjs";

const sha=x=>createHash("sha256").update(x).digest("hex");
const cleanup=(t,fn)=>t.after?t.after(fn):t.onTestFinished(fn);
const devices={action:"devices"};
const first="synthetic-first",second="synthetic-second";
const source={hostId:"codex",sessionId:"synthetic-actor",workspaceDir:"synthetic-project"};
const route="/api/exoskeleton/mobile/report-desk",raw="/api/exoskeleton/mobile/report";
const phone=id=>"phone-"+sha(id).slice(0,20);
const query=(reportId,deviceId=phone(first))=>({deviceId,reportId});
const message=(reportId,update={},extra={})=>({action:"queue",...query(reportId),title:"已交卷",text:"仅向所选手机汇报",
  ...(update.sha256?{updateSha256:update.sha256}:{}),...extra});
const waitFor=async check=>{
  for(let i=0;i<100;i++){if(await check())return;await new Promise(ok=>setTimeout(ok,10));}
  assert.fail("mock phone did not receive the expected report");
};
async function fixture(t){
  const exoHome=await mkdtemp(join(tmpdir(),"synthetic-offer-")),dir=releaseDir(exoHome);
  await mkdir(dir,{recursive:true});
  const publish=async(code=40,patch={})=>{
    const bytes=Buffer.from(("synthetic package "+code+"\n").repeat(200));
    const card={packageName,versionCode:code,versionName:"4.2."+String(code-36),size:bytes.length,sha256:sha(bytes)};
    const release={...card,certificateSha256:sha("synthetic"),signatureVerified:true,notes:"synthetic-note",...patch};
    await writeFile(join(dir,card.sha256+".apk"),bytes);
    await writeFile(join(dir,"current.json"),JSON.stringify(release));
    return card;
  };
  let time=Date.now(),api;
  const online=new Map(),sent=[],routes=new Map();
  const transport={
    getStatus(){return {devices:[...online.values()]};},
    isPairedDevice:id=>online.has(id),
    async sendRelayCommand(id,cmd){
      const {commandId,payload}=cmd;
      sent.push({id,...structuredClone(cmd)});
      return {commandId,deviceId:id,ok:true,completed:true,acked:true,result:{reportId:payload.reportId,
        received:true,stored:true,notified:false,displayed:false}};
    }
  };
  const restart=()=>{
    api?.dispose();online.clear();routes.clear();
    api=mountMobileRelayRoutes({register(r){routes.set(r.path,r.handler);return ()=>routes.delete(r.path);}},{
      exoHome,getE2eeStream:()=>transport,nowFn:()=>time,
      checkLocalAccess:req=>({ok:req.socket.remoteAddress==="127.0.0.1"}),
      readJsonBody:async req=>{let s="";for await(const c of req)s+=c;return JSON.parse(s);},
      sendJson:(res,status,data)=>{res.statusCode=status;res.setHeader("content-type","application/json");res.end(JSON.stringify(data));}
    });
  };
  restart();
  const http=createServer((req,res)=>routes.get(req.url)(req,res));
  http.listen(0,"127.0.0.1");await once(http,"listening");
  const origin="http://127.0.0.1:"+http.address().port;
  cleanup(t,async()=>{
    api.dispose();const done=once(http,"close");http.close();http.closeAllConnections();await done;
    await rm(exoHome,{recursive:true,force:true,maxRetries:3});
  });
  const post=async(input,path=route)=>{
    const result=await fetch(origin+path,{method:"POST",headers:{"content-type":"application/json",origin},
      body:JSON.stringify(input),signal:AbortSignal.timeout(4000)});
    return {statusCode:result.status,...await result.json()};
  };
  const connect=(id=first,version="4.2.3")=>{
    online.set(id,{deviceId:id,appVersion:version,connected:true,entry:"restricted",lastVerifiedAt:new Date(time).toISOString()});
    api.reportConnected(id,version,"stream");
  };
  const disconnect=(id=first)=>{online.delete(id);api.reportConnected(id,undefined,"disconnected");};
  const run=(input,actor=source)=>api.reportDesk(input,actor);
  return {exoHome,dir,publish,connect,disconnect,sent,post,run,restart,transport,stop:()=>api.dispose(),advance:ms=>{time+=ms;},
    opened:(...args)=>api.reportOpened(...args)};
}

test("a card uses only a validated current manifest, with a canonical bounded public shape",async t=>{
  const {exoHome,publish,dir,post}=await fixture(t);
  const offer=createOfferReader(exoHome);
  assert.equal(await offer(),null);
  const current=await publish();
  assert.deepEqual(await offer(),current);
  assert.deepEqual((await post(devices)).release,current);
  assert.equal(releaseCard({...current,url:"synthetic-secret"}),null);
  assert.equal(releaseCard({...current,filePath:"synthetic-secret"}),null);
  assert.equal(releaseCard({...current,versionCode:2100000001}),null);
  for(const patch of [{packageName:"other"},{versionCode:1},{versionName:"bad name"},{signatureVerified:false},
    {certificateSha256:"missing"},{size:1},{sha256:sha("other")}]){
    await publish(40,patch);assert.equal(await offer(),null);
  }
  await publish();
  await writeFile(join(dir,current.sha256+".apk"),Buffer.alloc(current.size,65));
  assert.equal(await offer(),null);
  assert.equal((await post(devices)).release,null);
});

test("the selected phone gets the exact release once, no signature metadata, and opens the original receipt",async t=>{
  const {connect,publish,sent,post,opened}=await fixture(t);
  connect();connect(second);
  const card=await publish(),request=message("test",card);
  const results=await Promise.all([post(request),post(request)]);
  for(const result of results){
    assert.equal(result.statusCode,200);assert.equal(result.status,"received");
    assert.equal(result.readConfirmed,false);assert.equal(result.opened,false);assert.deepEqual(result.update,card);
  }
  assert.equal(sent.length,1);
  const {id,payload,commandType}=sent[0];
  assert.equal(id,first);assert.equal(commandType,"progress_report");
  assert.deepEqual(payload.update,card);
  assert.match(payload.text,/旧版.*检查更新/);assert.ok(payload.text.includes(card.sha256.slice(0,12)));
  assert.doesNotMatch(JSON.stringify(payload),/certificateSha256|synthetic-note|\.apk|:\/\//);
  assert.equal(await opened(second,payload.reportId),false);
  assert.equal(await opened(first,payload.reportId),true);
  const status=await post({action:"status",...query("test")});
  assert.equal(status.opened,true);
  assert.equal(status.readConfirmed,false);
  assert.deepEqual(status.update,card);
  const list=await post(devices);
  assert.deepEqual(list.reports[0].update,card);
  assert.equal(list.reports[0].opened,true);
  assert.doesNotMatch(JSON.stringify(list),/synthetic-first|仅向所选|synthetic-note|certificateSha256/);
  for(const change of [{deviceId:phone(second)},{text:"different"},{title:"different"},{updateSha256:undefined},
    {updateSha256:sha("unknown")},{update:card},{url:"unused"},{hostId:"other"}]){
    assert.equal((await post({...request,...change})).ok,false);
  }
  assert.equal(sent.length,1);
});

test("offline restart, a release change and an older phone keep the pending digest without silently attaching the new one",async t=>{
  const {exoHome,connect,disconnect,restart,run,post,publish,sent}=await fixture(t);
  connect();disconnect();
  const before=await publish(),input=message("rerun",before),result=await run(input);
  assert.equal(result.status,"queued");
  assert.deepEqual(result.update,before);
  restart();
  const after=await publish(41);
  assert.deepEqual((await run(devices)).release,after);
  assert.equal((await run(message("new-with-old",before))).ok,false);
  assert.equal((await run({...input,updateSha256:after.sha256})).ok,false);
  const replay=await run(input);
  assert.equal(replay.replay,true);assert.deepEqual(replay.update,before);
  assert.equal((await run({action:"status",...query("rerun")},{...source,sessionId:"other"})).ok,false);
  const desktop=await post(devices);
  assert.equal(desktop.reports[0].own,false);assert.equal(desktop.reports[0].canCancel,false);
  assert.deepEqual(desktop.reports[0].update,before);
  assert.equal((await post({action:"cancel",...query("rerun")})).ok,false);
  connect(second);connect(first,"4.2.0");
  assert.equal((await run({action:"status",...query("rerun")})).reason,"needs_update");
  assert.equal(sent.length,0);
  connect(first,"4.2.1");
  await waitFor(()=>sent.length===1);
  assert.equal(sent[0].id,first);
  assert.deepEqual(sent[0].payload.update,before);
  assert.match(sent[0].payload.text,/检查更新/);
  assert.equal(sent[0].payload.sessionId,source.sessionId);
  const channel=createMobileUpdate({exoHome});
  const stale=await channel.run({action:"chunk",sha256:before.sha256,offset:0,length:1});
  assert.equal(stale.status,409);
  await waitFor(async()=>!!(await run({action:"status",...query("rerun")})).stored);
  restart();connect();
  const found=await run(input);
  assert.equal(found.received,true);assert.equal(found.replay,true);assert.deepEqual(found.update,before);
  assert.equal(sent.length,1);
});

test("cancelled, expired and plain reports preserve normal semantics; unavailable updates cannot be newly attached",async t=>{
  const {exoHome,connect,disconnect,restart,sent,post,advance,publish}=await fixture(t);
  connect();disconnect();
  const card=await publish();
  const cancel=message("cancel",card),expire=message("expire",card);
  for(const q of [cancel,expire])assert.ok((await post(q)).queued);
  assert.equal((await post({action:"cancel",...query("cancel")})).status,"cancelled");
  advance(48*3600*1000+1);restart();
  assert.equal((await post(expire)).status,"expired");
  assert.equal((await post(cancel)).status,"cancelled");
  connect();
  assert.equal(sent.length,0);
  const originalIndex=JSON.parse(await readFile(join(exoHome,"tape","report-index.json"),"utf8"));
  assert.doesNotMatch(JSON.stringify(originalIndex),/仅向所选/);
  await publish(40,{signatureVerified:false});
  assert.equal((await post(message("old",card))).ok,false);
  const plain=await post(message("ordinary"));
  assert.equal(plain.received,true);assert.equal(plain.update,undefined);
  assert.equal(sent.length,1);assert.equal(sent[0].payload.update,undefined);
  assert.equal(sent[0].payload.text,"仅向所选手机汇报");
  assert.ok((await post(message("ordinary"))).replay);
  assert.equal(sent.length,1);
});

test("legacy report and generic phone command cannot attach a card directly; ordinary local reports remain valid",async t=>{
  const {connect,publish,sent,post}=await fixture(t);connect();
  const update=await publish();
  const direct=message("legacy",{}, {action:"send",deviceId:first});
  for(const patch of [{update},{updateSha256:update.sha256}])assert.equal((await post({...direct,...patch},raw)).statusCode,400);
  assert.equal(sent.length,0);
  for(const patch of [{update},{updateSha256:update.sha256}]){
    const result=await post({deviceId:first,commandType:"progress_report",payload:{reportId:"raw",title:"a",text:"b",...patch}},
      "/api/exoskeleton/mobile/relay/dispatch");
    assert.equal(result.statusCode,400);
  }
  assert.equal(sent.length,0);
  assert.equal((await post(direct,raw)).received,true);
  assert.equal(sent.length,1);
});

test("both original-session stdio clients and local HTTP share the assigned card and on-disk receipt after a simulated reconnect",async t=>{
  const {startExoskeletonDaemon}=await import("./server.mjs");
  const {openClient}=await import("../shells/codex/client.mjs");
  const {exoHome,connect,disconnect,stop,restart,publish,post,sent,opened}=await fixture(t);
  const dir=join(exoHome,"workspace"),home=join(exoHome,"isolated"),runtime=join(exoHome,"runtime.json");
  await mkdir(dir);await mkdir(home);
  connect(first);connect(second);disconnect(first);disconnect(second);stop();
  const initial=await publish();
  const env={HOME:home,USERPROFILE:home,EXOSKELETON_HOME:exoHome,EXOSKELETON_RUNTIME_FILE:runtime,
    EXOSKELETON_WORKSPACE:dir,EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY:"1",EXOSKELETON_ALLOW_LIVE_HOST_DISCOVERY:"0",
    EXOSKELETON_NO_AUTO_START:"1",APPDATA:join(home,"app"),LOCALAPPDATA:join(home,"local"),
    TMPDIR:home,TEMP:home,TMP:home,CODEX_HOME:join(home,".codex")};
  for(const k of ["SystemRoot","windir","SystemDrive","ComSpec","Path","PATH","PATHEXT"])if(process.env[k])env[k]=process.env[k];
  const clients=[],requests=[];
  const start=()=>startExoskeletonDaemon({host:"127.0.0.1",port:0,isolated:true,homeDir:exoHome,workspaceDir:dir,
    runtimeFilePath:runtime,discoveryPort:null,legacyEndpointPath:null,allowLiveHostDiscovery:false,
    disableHostProcessDiscovery:true,findCloudflaredFn:()=>null});
  let daemon=await start();
  const http=async payload=>(await fetch(daemon.origin+route,{method:"POST",headers:{"content-type":"application/json"},
      signal:AbortSignal.timeout(6000),body:JSON.stringify(payload)})).json();
  const invoke=async(client,action,args={})=>{
    const data=await client.invoke("exo_organ",{op:"call",organId:"project-team",action,workspaceDir:dir,args});
    return data.via==="hot_organ"?data.data:data;
  };
  try {
    assert.ok(daemon.isIsolated && daemon.liveHostDiscoveryBlocked);
    const available=await http(devices);
    assert.equal(available.devices.length,2);assert.deepEqual(available.release,initial);
    for(const host of ["codex","antigravity"]){
      const ag=host==="antigravity",sid=ag?"22222222-2222-4222-8222-222222222222":"11111111-1111-4111-8111-111111111111";
      const client=await openClient({cwd:dir,env:{...env,[ag?"ANTIGRAVITY_CONVERSATION_ID":"CODEX_THREAD_ID"]:sid},
        ...(ag?{args:[fileURLToPath(new URL("../shells/antigravity/server/mcp-server.mjs",import.meta.url))]}:{})});
      clients.push(client);
      const directionRef=(await invoke(client,"status")).directionRef;
      const list=(await invoke(client,"report_devices")).report;
      assert.deepEqual(list.release,initial);
      assert.deepEqual(list.reports,[]);
      const {action,...params}=message("request-"+host,initial);
      const args={...params,directionRef};
      for(const patch of [{update:initial},{updateSha256:sha("unpublished")},{url:"other"},{deviceId:"auto"},
          {sessionId:"33333333-3333-4333-8333-333333333333"}])
        await assert.rejects(invoke(client,"report",{...args,...patch}),host+" should reject "+Object.keys(patch)[0]);
      const firstReport=(await invoke(client,"report",args)).report;
      assert.equal(firstReport.status,"queued");
      assert.deepEqual(firstReport.update,initial);
      assert.equal(firstReport.readConfirmed,false);
      assert.ok((await invoke(client,"report",args)).report.replay);
      const check=query(params.reportId);
      const desktop=(await http(devices)).reports.find(r=>r.reportId===params.reportId);
      assert.deepEqual(desktop.update,initial);assert.equal(desktop.own,false);assert.equal(desktop.source,"project");
      assert.equal((await http({action:"cancel",...check})).ok,false);
      requests.push({client,args,check,host,sid});
    }
    await assert.rejects(invoke(clients[1],"report_status",requests[0].check));
    await assert.rejects(invoke(clients[0],"report_status",requests[1].check));
    const newer=await publish(41);
    assert.deepEqual((await http(devices)).release,newer);
    for(const {client,args} of requests){
      await assert.rejects(invoke(client,"report",{...args,reportId:"unbound"}));
      assert.deepEqual((await invoke(client,"report",args)).report.update,initial);
    }
    await daemon.close();daemon=null;
    restart();connect(second);assert.equal(sent.length,0);
    connect(first);await waitFor(()=>sent.length===2);
    for(const {host,sid} of requests){
      const delivery=sent.find(d=>d.payload.hostId===host);
      assert.equal(delivery.id,first);assert.deepEqual(delivery.payload.update,initial);assert.equal(delivery.payload.sessionId,sid);
      await waitFor(async()=>await opened(first,delivery.payload.reportId));
    }
    const received=(await post(devices)).reports;
    assert.ok(received.length===2 && received.every(r=>r.stored && r.opened && !r.readConfirmed));
    stop();
    daemon=await start();
    for(const {client,check,args} of requests){
      const current=(await invoke(client,"report_status",check)).report;
      assert.equal(current.opened,true);assert.equal(current.readConfirmed,false);assert.deepEqual(current.update,initial);
      assert.equal((await invoke(client,"report",args)).report.replay,true);
    }
    assert.equal(sent.length,2);
  } finally {
    for(const c of clients)await c.close();
    await daemon?.close();
  }
},45000);

function pairForContinuation(f,update) {
  const send={deviceId:first,reportId:"progress-1",title:"第一轮",text:"先记录原始进展",
    hostId:"codex",sessionId:"first-thread",workspaceDir:f.exoHome};
  const next={...send,action:"followup",priorReportId:send.reportId,reportId:"progress-2",
    updateSha256:update.sha256,title:"已可升级",text:"本次更新已完成同签验证"};
  const query=action=>f.post({action,deviceId:first,reportId:next.reportId},raw);
  return {send:{...send,action:"queue"},next,query};
}

test("followup pins one authorized progress update after restart without inventing a phone", async t=>{
  const f=await fixture(t), card=await f.publish();
  const {send,next,query}=pairForContinuation(f,card);
  assert.equal((await f.post(send,raw)).queued,true);
  const original=await f.post({action:"status",deviceId:first,reportId:send.reportId},raw);
  f.restart();
  const batch=await Promise.all([f.post(next,raw),f.post(next,raw)]);
  assert.ok(batch.every(x=>x.queued && !x.received && x.update?.sha256===card.sha256));
  assert.equal(batch.filter(x=>x.replay).length,1);
  assert.equal((await f.run(devices)).devices.length,0);
  assert.equal((await f.run(devices)).reports.length,0);
  assert.equal((await f.post({action:"status",deviceId:first,reportId:send.reportId},raw)).at,original.at);
  f.restart();
  const changed=await f.publish(41);
  assert.equal((await f.post(next,raw)).update.versionCode,card.versionCode);
  for(const patch of [{text:"different"},{deviceId:second},{priorReportId:"another"},{hostId:"antigravity"},{updateSha256:changed.sha256}])
    assert.equal((await f.post({...next,...patch},raw)).statusCode,409);
  f.connect(second);
  f.connect(first,"4.2.0");
  assert.equal((await query("status")).received,false);
  assert.equal(f.sent.length,0);
  f.disconnect();f.connect(first,"4.2.5");
  await waitFor(()=>f.sent.length===2);
  assert.deepEqual(f.sent.map(x=>x.id),[first,first]);
  const older=f.sent.find(x=>x.payload.reportId===send.reportId), current=f.sent.find(x=>x.payload.reportId===next.reportId);
  assert.equal(older.payload.text,send.text);
  assert.equal(older.payload.update,undefined);
  assert.deepEqual(current.payload.update,card);
  assert.ok(current.payload.text.startsWith(next.text));
  assert.equal(current.payload.priorReportId,undefined);
  assert.equal((await query("status")).stored,true);
  assert.equal(await f.opened(first,next.reportId),true);
  assert.equal((await query("status")).opened,true);
  assert.equal((await f.post(next,raw)).replay,true);
  assert.equal(f.sent.length,2);
});
test("followup requires the same still pending device, host, session, workspace and validated release",async t=>{
  const f=await fixture(t),card=await f.publish();
  const {send,next}=pairForContinuation(f,card);
  assert.equal((await f.post(next,raw)).statusCode,409);
  await f.post(send,raw);
  for(const patch of [
    {deviceId:second},{sessionId:"another"},{hostId:"antigravity"},{workspaceDir:join(f.exoHome,"other")},
    {deviceId:"auto"},{reportId:send.reportId},{priorReportId:"missing"},{text:" "},{title:""},{hostId:"unknown"},
    {update:card},{url:"https://example.invalid/"},{updateSha256:"missing"},{workspaceDir:"relative"},
    {updateSha256:"f".repeat(64)},{timeoutMs:1},{workspaceDir:undefined},{sessionId:undefined},{action:"queue"},
  ]) assert.ok((await f.post({...next,...patch},raw)).statusCode>=400,JSON.stringify(patch));
  const fresh=await f.publish(41);
  assert.equal((await f.post(next,raw)).statusCode,409);
  await f.post({action:"cancel",reportId:send.reportId,deviceId:first},raw);
  assert.equal((await f.post({...next,updateSha256:fresh.sha256},raw)).statusCode,409);
  assert.equal(f.sent.length,0);
});
test("followup has its own cancellation and refuses stale, damaged and already dispatched parents",async t=>{
  const f=await fixture(t),card=await f.publish();
  const {send,next,query}=pairForContinuation(f,card);
  await f.post(send,raw);
  await f.post(next,raw);
  assert.equal((await query("cancel")).status,"cancelled");
  assert.equal((await f.post(next,raw)).status,"cancelled");
  assert.equal((await f.post({action:"status",deviceId:first,reportId:send.reportId},raw)).queued,true);
  f.advance(49*3600000);
  assert.equal((await f.post({...next,reportId:"after-expiry"},raw)).statusCode,409);
  const parent={...send,reportId:"bad-source"};
  await f.post(parent,raw);
  const file=join(f.exoHome,"tape","outgoing-reports",sha(parent.reportId)+".pending");
  const row=JSON.parse(await readFile(file,"utf8"));
  row.payload.text="tampered";
  await writeFile(file,JSON.stringify(row));
  assert.equal((await f.post({...next,reportId:"after-damage",priorReportId:parent.reportId},raw)).statusCode,503);
  f.connect(first,"4.2.5");
  assert.equal((await f.post({...send,reportId:"done"},raw)).stored,true);
  assert.equal((await f.post({...next,reportId:"after-dispatch",priorReportId:"done"},raw)).statusCode,409);
  assert.equal(f.sent.length,1);
});

test("followup compares source directory literally, rejects malformed spellings, and retains legal spaces",async t=>{
  const f=await fixture(t),card=await f.publish();
  const {send,next}=pairForContinuation(f,card);
  const workspaceDir=join(f.exoHome,"并未挂载","演示 甲");
  const parent={...send,workspaceDir};
  assert.equal((await f.post(parent,raw)).queued,true);
  const file=join(f.exoHome,"tape","outgoing-reports",sha(parent.reportId)+".pending");
  const original=await readFile(file);
  const alias=workspaceDir+"/../演示 甲";
  for(const value of [workspaceDir+"/",workspaceDir+"/.",alias,workspaceDir+" ",workspaceDir+"\t",workspaceDir+"/\n内层"])
    assert.ok((await f.post({...next,workspaceDir:value},raw)).statusCode>=400);
  const malformed=[workspaceDir+" ",workspaceDir+"/.",alias,workspaceDir+"/\n内层"];
  for(const [i,value] of malformed.entries()) {
    const id="legacy-odd-"+i;
    assert.equal((await f.post({...parent,workspaceDir:value,reportId:id},raw)).queued,true);
    assert.equal((await f.post({...next,workspaceDir:value,reportId:id+"-child",priorReportId:id},raw)).statusCode,400);
  }
  assert.equal((await f.post({...next,workspaceDir},raw)).queued,true);
  assert.deepEqual(await readFile(file),original);
});

test("a damaged parent clock cannot seed another report or block unrelated pending deliveries",async t=>{
  const f=await fixture(t),card=await f.publish();
  const {send,next}=pairForContinuation(f,card);
  for(const id of ["lost-time","wrong-time","too-long"]) {
    assert.equal((await f.post({...send,reportId:id},raw)).queued,true);
    const path=join(f.exoHome,"tape","outgoing-reports",sha(id)+".pending");
    const row=JSON.parse(await readFile(path,"utf8"));
    if(id==="lost-time")delete row.at;
    else if(id==="wrong-time")row.at="not a timestamp";
    else row.expires+=7*24*3600*1000;
    const content=JSON.stringify(row);
    await writeFile(path,content);
    assert.ok((await f.post({...next,priorReportId:id,reportId:id+"-next"},raw)).statusCode>=400);
    assert.equal(await readFile(path,"utf8"),content);
  }
  await f.post({...send,reportId:"still-healthy"},raw);
  f.connect(first,"4.2.5");
  await waitFor(()=>f.sent.some(item=>item.payload.reportId==="still-healthy"));
  assert.deepEqual(f.sent.map(item=>item.payload.reportId),["still-healthy"]);
});

test("a concurrent different continuation cannot reuse the winning number",async t=>{
  const f=await fixture(t),card=await f.publish();
  const {send,next}=pairForContinuation(f,card);
  assert.equal((await f.post(send,raw)).queued,true);
  const attempts=[next,{...next,text:"另一版进展"}];
  const responses=await Promise.all(attempts.map(request=>f.post(request,raw)));
  assert.deepEqual(responses.map(r=>r.statusCode).sort(),[202,409]);
  const index=responses.findIndex(r=>r.statusCode===202);
  f.restart();
  assert.equal((await f.post(attempts[index],raw)).replay,true);
  assert.equal((await f.post(attempts[1-index],raw)).statusCode,409);
  f.connect(first,"4.2.5");
  await waitFor(()=>f.sent.length===2);
  const result=f.sent.filter(item=>item.payload.reportId===next.reportId);
  assert.equal(result.length,1);
  assert.ok(result[0].payload.text.startsWith(attempts[index].text));
});
