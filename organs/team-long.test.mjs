// Isolated CLI and stdio regression. A temporary HOME contains a fresh copy
// of the Antigravity stdio adapter, never a real profile or live command.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { build } from "esbuild";
import { openClient } from "../shells/codex/client.mjs";
import { startExoskeletonDaemon } from "../daemon/server.mjs";
import { coordinate, projectTeam } from "./team/coordination.mjs";

const {test,before,after,beforeAll,afterAll}=process.env.VITEST?await import("vitest"):await import("node:test");
const scenario=(name,run)=>process.env.VITEST?test(name,run,45000):test(name,{timeout:45000},run);
const file=name=>fileURLToPath(new URL("../"+name,import.meta.url));
const parent=await realpath(tmpdir()), root=await mkdtemp(join(parent,"exo-long-"));
const home=join(root,"home"), exo=join(root,"exo"), dist=join(root,"dist"), runtime=join(exo,"runtime.json");
const entry=join(home,".gemini/config/plugins/exoskeleton-shell/server/mcp-server.mjs");
const a=join(root,"a","同名"), b=join(root,"b","同名"), work=join(root,"claims");
const clients=[],env={EXOSKELETON_HOME:exo,EXOSKELETON_RUNTIME_FILE:runtime,EXOSKELETON_WORKSPACE:a,
  EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY:"1",EXOSKELETON_ALLOW_LIVE_HOST_DISCOVERY:"0",EXOSKELETON_NO_AUTO_START:"1",
  HOME:home,USERPROFILE:home,CODEX_HOME:join(home,".codex"),APPDATA:join(home,"app"),LOCALAPPDATA:join(home,"local"),
  TMPDIR:root,TEMP:root,TMP:root};
for (const [k,v] of Object.entries(process.env)) if(/^(SystemRoot|SystemDrive|ComSpec|Path|PATHEXT|windir)$/i.test(k)) env[k]=v;
const identity=(ag,sid=randomUUID())=>({...env,[ag?"ANTIGRAVITY_CONVERSATION_ID":"CODEX_THREAD_ID"]:sid});
const cenv=identity(false),aenv=identity(true);
let core,codex,ag,another,anonymous;
const boot=()=>startExoskeletonDaemon({host:"127.0.0.1",port:0,homeDir:exo,runtimeFilePath:runtime,
  workspaceDir:a,distDir:dist,isolated:true,legacyEndpointPath:null,discoveryPort:null,
  disableHostProcessDiscovery:true,allowLiveHostDiscovery:false,findCloudflaredFn:()=>null});
async function client(vars,isAg=false){
  const c=await openClient({cwd:root,env:vars,...(isAg?{args:[entry]}:{})});
  clients.push(c);
  return c;
}
(beforeAll??before)(async()=>{
  await Promise.all([a,b,work,exo,dirname(entry)].map(path=>mkdir(path,{recursive:true})));
  await copyFile(file("shells/antigravity/server/mcp-server.mjs"),entry);
  await build({entryPoints:[file("core/entry.ts")],bundle:true,platform:"node",format:"esm",target:"node24",
    external:["node:*"],outfile:join(dist,"kernel.mjs")});
  core=await boot();
  assert.ok(core.isIsolated&&core.liveHostDiscoveryBlocked);
  codex=await client(cenv);
  ag=await client(aenv,true);
  another=await client(identity(false));
  anonymous=await client(env);
});
(afterAll??after)(async()=>{
  await Promise.allSettled(clients.map(c=>c.close()));
  await core?.close();
  if(dirname(root)===parent) await rm(root,{recursive:true,force:true,maxRetries:3});
});
async function team(c,dir,action,args={}){
  const r=await c.invoke("exo_organ",{op:"call",organId:"project-team",workspaceDir:dir,action,args});
  return r.via==="hot_organ"?r.data:r;
}
const cli=(vars,action,args)=>new Promise((resolve,reject)=>{
  const p=spawn(process.execPath,[file("scripts/exo-team.mjs"),action],
    {cwd:root,env:vars,stdio:["pipe","pipe","pipe"],windowsHide:true,timeout:12000});
  let out="",error="";
  p.stdout.setEncoding("utf8"); p.stderr.setEncoding("utf8");
  p.stdout.on("data",s=>out+=s); p.stderr.on("data",s=>error+=s);
  p.stdin.on("error",()=>{});p.on("error",reject);
  p.on("close",code=>resolve({code,out,error}));
  p.stdin.end(JSON.stringify(args));
});
const direction=(dir,directionRef,key)=>team(codex,dir,"direction",{directionRef,key,
  requestId:randomUUID(),quote:"不在错误里抄录方向全文",summary:"合成项目",source:"direct-user"});
async function send(host,sid,dir=a){
  const payload={targetSessionId:sid,workspaceDir:dir,message:"不可转抄的合成定向正文"+randomUUID()};
  const r=host==="codex"?await ag.invoke("exo_bus",{...payload,op:"send_session",mode:"existing",
    targetHostId:host,idempotencyKey:randomUUID()}):await codex.invoke("exo_send",{...payload,requestId:randomUUID(),wake:"existing"});
  const id=r.deliveryId||r.data?.deliveryId;
  assert.ok(id);
  return id;
}

scenario("不同项目及同宿主不同会话的来信隔离，两套 stdio 与旧聊天入口均显示过期提示",async()=>{
  const prior=await direction(a,(await team(codex,a,"status")).directionRef,"旧主题");
  const latest="新方向主题";
  const owners={codex:cenv.CODEX_THREAD_ID,antigravity:aenv.ANTIGRAVITY_CONVERSATION_ID};
  const ignored=[],messages={};
  for(const [host,sid] of Object.entries(owners)){
    ignored.push(await send(host,sid,b),await send(host,randomUUID()));
    const deliveryId=await send(host,sid),client=host==="codex"?codex:ag;
    const d=(await team(client,a,"inbox",{deliveryId})).delivery;
    const ack=await team(client,a,"ack",{directionRef:prior.directionRef,deliveryId,
      messageSha256:d.messageSha256,summary:"已收之前一封"});
    assert.ok(ack.acknowledged);
    ignored.push(deliveryId);
    messages[host]=[await send(host,sid),await send(host,sid)];
  }
  const updated=await direction(a,prior.directionRef,latest);
  await direction(b,(await team(codex,b,"status")).directionRef,"乙的主题");
  for(const [host,target,vars,other] of [["codex",codex,cenv,ag],["antigravity",ag,aenv,codex]]){
    const discussion=await team(other,a,"discuss",{directionRef:updated.directionRef,to:host,
      requestId:randomUUID(),note:"不要在错误中复制正文"});
    const ids=messages[host];
    const verify=visible=>{
      assert.match(visible,/方向/);
      assert.match(visible,/unreadCount=2\b/);
      for(const id of [...ids,updated.id,discussion.id,latest]) assert.ok(visible.includes(id),visible);
      for(const id of [...ignored,...messages[host==="codex"?"antigravity":"codex"]]) assert.ok(!visible.includes(id));
      assert.doesNotMatch(visible,/不在错误里|不可转抄|不要在错误中|乙的主题/);
    };
    const status=await team(target,a,"status");
    assert.equal(status.unreadCount,2);
    assert.deepEqual(status.attention.directed,ids.slice().reverse());
    assert.equal(status.attention.directionId,updated.id);
    assert.equal(status.attention.topic,latest);
    assert.equal(status.attention.discussionId,discussion.id);
    const d=(await team(target,a,"inbox",{deliveryId:ids[0]})).delivery;
    for (const [action,extra] of [["discuss",{requestId:randomUUID(),note:"过期评论"}],
      ["draft",{summary:"过期草稿"}],["ack",{deliveryId:ids[0],messageSha256:d.messageSha256,summary:"过期签收"}]]){
      await assert.rejects(team(target,a,action,{directionRef:prior.directionRef,...extra}),e=>{verify(e.message);return true;});
    }
    const old=await cli(vars,"discuss",{workspaceDir:a,requestId:randomUUID(),note:"旧窗口",directionRef:prior.directionRef});
    assert.equal(old.code,1);
    verify(old.error);
    const r=await team(target,a,"resume");
    assert.equal(r.unreadCount,2);
    assert.equal(r.openDrafts.length,0);
    assert.deepEqual(r.attention,status.attention);
    assert.equal(r.lastSeq,status.lastSeq);
  }
  for (const other of [another,anonymous]){
    const status=await team(other,a,"status");
    assert.equal(status.unreadCount,0);
    assert.deepEqual(status.attention.directed,[]);
  }
  const ledger=messages.codex;
  for(let i=0;i<30;i++) ledger.push(await send("codex",owners.codex));
  const large=await team(codex,a,"status");
  assert.equal(large.unreadCount,32);
  assert.equal(large.unread.length,30);
  assert.deepEqual(large.attention.directed,ledger.slice(-8).reverse());
});

async function prepare(dir){
  const {directionRef}=await team(codex,dir,"status");
  const {nodeRef}=await team(codex,dir,"commit",{directionRef,whyChanged:"合成分工",
    node:{id:"n",title:"核对项目",summary:"模拟分工"}});
  const make=title=>team(codex,dir,"dispatch",{nodeId:"n",nodeRef,title,task:"核对文件",directionRef});
  return {first:await make("甲"),second:await make("乙"),directionRef};
}

scenario("目录原子收窄只属于同项目同单的实际认领会话，历史、期限、重试与重开一致",async()=>{
  const {first,second,directionRef}=await prepare(work);
  const ticketId=first.ticketId;
  const held=await team(codex,work,"claim",{ticketId,scope:"src",minutes:42,note:"先接目录",requestId:"hold",directionRef});
  const update=await direction(work,directionRef,"重新协商");
  const claim=(c,opts={})=>team(c,work,"claim",{ticketId,scope:"src/ui",requestId:randomUUID(),
    replacesClaimId:held.id,note:"收窄",directionRef:update.directionRef,...opts});
  const status=()=>team(ag,work,"status");
  const before=await status();
  assert.equal(before.activeClaims[0].id,held.id);
  const different=join(root,"second-claims");
  await mkdir(different);
  const elsewhere=await prepare(different);
  assert.equal(elsewhere.first.ticketId,ticketId);
  await assert.rejects(team(codex,different,"claim",{ticketId,replacesClaimId:held.id,scope:"src/ui",
    directionRef:elsewhere.directionRef,note:"其他项目",requestId:randomUUID()}));
  assert.deepEqual((await team(codex,different,"status")).activeClaims,[]);
  for(const [who,fields] of [[another,{}],[ag,{}],[anonymous,{}],[codex,{directionRef}],
      [codex,{scope:"src"}],[codex,{scope:"srcx/a"}],[codex,{scope:"src/../other"}],
      [codex,{scope:"src/.workbench/notes"}],[codex,{ticketId:second.ticketId}],[codex,{minutes:0}]]){
    await assert.rejects(claim(who,fields));
    const r=await status();
    assert.deepEqual(r.activeClaims,before.activeClaims);
    assert.equal(r.lastSeq,before.lastSeq);
  }
  const fresh={requestId:"smaller"};
  const [child,repeat]=await Promise.all([claim(codex,fresh),claim(codex,fresh)]);
  assert.equal(child.id,repeat.id);
  assert.ok(child.replay||repeat.replay);
  assert.equal(child.until,held.until);
  assert.equal(child.previousScope,"src");
  assert.equal(child.scope,"src/ui");
  assert.equal(child.replacesClaimId,held.id);
  assert.ok((await claim(codex,fresh)).active);
  await assert.rejects(claim(another,fresh),/另一会话/);
  await assert.rejects(claim(anonymous,fresh),/另一会话/);
  const after=await status();
  assert.equal(after.lastSeq,before.lastSeq+1);
  assert.deepEqual(after.activeClaims.map(x=>x.id),[child.id]);
  await assert.rejects(claim(codex,{requestId:"smaller",scope:"src/other"}));
  await assert.rejects(claim(codex,{scope:"src/new"}));
  const release=(client,claimId,requestId=randomUUID())=>team(client,work,"release",{
    claimId,note:"交回",requestId,directionRef:update.directionRef});
  await assert.rejects(release(codex,held.id));
  await assert.rejects(release(another,child.id));
  await assert.rejects(claim(ag,{scope:"src/ui/page.mjs",replacesClaimId:undefined}));
  const other=await claim(ag,{scope:"src/data",replacesClaimId:undefined});
  assert.equal(other.actor,"antigravity");
  const own=await claim(ag,{scope:"src/data/test.mjs",replacesClaimId:other.id});
  assert.equal(own.until,other.until);
  await assert.rejects(release(ag,other.id));
  const history=(await team(codex,work,"history")).entries.filter(x=>x.action==="claim");
  assert.deepEqual(history.map(x=>x.id),[held.id,child.id,other.id,own.id]);
  assert.equal(history[0].scope,"src");
  assert.equal(history[1].previousScope,"src");
  await core.close();
  core=await boot();
  assert.deepEqual((await status()).activeClaims.map(x=>x.id),[child.id,own.id]);
  assert.ok((await claim(codex,fresh)).replay);
  await release(codex,child.id,"returned");
  assert.ok((await release(codex,child.id,"returned")).replay);
  await assert.rejects(release(another,child.id,"returned"),/另一会话/);
  const prior=await claim(codex,fresh);
  assert.ok(prior.replay);
  assert.equal(prior.active,false);
  assert.deepEqual((await status()).activeClaims.map(x=>x.id),[own.id]);
  // Replaying somebody else's exact request cannot prove a right to work.
  await assert.rejects(claim(another,fresh));
  await assert.rejects(claim(anonymous,fresh));
});

scenario("新认领期满或被交还，不恢复旧长时限。过期原认领不允许收窄",async()=>{
  const events=[], ws=work, timeline={readAll:()=>events,
    append:ev=>{const row={...ev,id:"test-"+events.length,seq:events.length+1,recordedAt:new Date().toISOString()};events.push(row);return row;}};
  const ticketId="T-0010";
  const api={actor:"codex",sessionId:randomUUID(),timeline,ws,assertCurrent(){},
    kernel:{getState:()=>({tickets:{columns:{backlog:[{ticketId,nodeId:"n"}]}}})}};
  const team=()=>projectTeam(timeline,ws);
  const claim=(view,fields)=>coordinate(api,view,"claim",{ticketId,requestId:randomUUID(),note:"演练",directionRef:view.ref,...fields});
  const prior=claim(team(),{scope:"data",minutes:120});
  const next=claim(team(),{scope:"data/item",minutes:1,replacesClaimId:prior.id});
  const atExpiry=projectTeam(timeline,ws,Date.parse(next.until)+1);
  assert.equal(atExpiry.claims.size,0);
  assert.throws(()=>claim(atExpiry,{scope:"data/item/version",replacesClaimId:next.id}));
  assert.throws(()=>claim(atExpiry,{scope:"data/new",replacesClaimId:prior.id}));
  assert.equal(events.length,2);
});
