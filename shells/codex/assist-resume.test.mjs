// Only local records and synthetic identities. No installed host or live daemon.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runAssist } from "../../scripts/assist-local.mjs";
import { testHostEnv } from "../../scripts/test-support/host-env.mjs";
import { assistCall } from "./assist-entry.mjs";
import { origin } from "./assist-local.mjs";
import { sha } from "./assist-protocol.mjs";
import { openClient } from "./client.mjs";
import { projectKey } from "./runtime.mjs";
const {test}=process.env.VITEST ? await import("vitest") : await import("node:test");

const cli=fileURLToPath(new URL("../../scripts/exo-assist.mjs",import.meta.url));
const sample=(name,fn)=>test(name,async()=>{
  const home=await realpath(await mkdtemp(join(tmpdir(),"assist-cold-")));
  const env=testHostEnv(home,{CODEX_THREAD_ID:randomUUID()});
  const id={projectKey:projectKey(home),requestId:"parallel.1"};
  const p={...id,workspaceDir:home,directionRef:"a".repeat(24),ticketRef:"b".repeat(24),ticketId:"T-0027",
    model:"example-low",effort:"low",question:"只发送这个合成问题，不留题面。"};
  let calls=0;
  const answer="一次公开答复";
  const host={home,env,
    checkProject:async args=>({...args,...origin(env),action:"assist_check",eligible:true,launched:false,alignmentScope:"session"}),
    models:async()=>"example-low\tLow\n",
    ask:async()=>{calls++;return {state:"answered",reason:"one_public_result",selectedModel:p.model,runRef:sha(randomUUID()),
      turns:1,answer,answerSha256:sha(answer),readConfirmed:true,reviewed:true,extra:"not-for-output"};}};
  const native=(action,args)=>assistCall({action,...args},host.checkProject,undefined,host,env);
  const plan=await native("plan",p);
  const start={...p,confirm:"one_text_turn",planRef:plan.planRef};
  const status=()=>native("status",id);
  try {await fn({host,p,id,start,status,native,answer,calls:()=>calls});}
  finally {await rm(home,{recursive:true,force:true,maxRetries:4});}
});

sample("独立入口和命令行共用本机原件。等待中可查，晚到结果不重复发送",async f=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const ask=f.host.ask;
  f.host.ask=async args=>{started.resolve();await release.promise;return ask(args);};
  const first=f.native("start",f.start);
  try {
    await Promise.race([started.promise,first.then(()=>assert.fail("未启动合成接收端"))]);
    const during=await runAssist("start",f.start,f.host);
    assert.equal(during.state,"unconfirmed");
    assert.equal(during.automaticRetry,false);
    assert.equal((await f.status()).state,"unconfirmed");
  } finally {release.resolve();}
  const answer=await first;
  assert.equal(answer.answer,f.answer);assert.equal(f.calls(),1);
  assert.equal(answer.reviewed,false);assert.equal(answer.readConfirmed,false);
  const again=await runAssist("start",f.start,f.host);
  assert.equal(again.replay,true);assert.equal(again.launched,false);assert.equal(f.calls(),1);
  const ledger=join(f.host.home,"tape","assist-v1");
  const files=await readdir(ledger);assert.equal(files.length,2);
  for(const file of files) {
    const content=await readFile(join(ledger,file),"utf8");
    assert.ok(!content.includes(f.p.question)&&!content.includes(f.host.env.CODEX_THREAD_ID));
    assert.doesNotMatch(content,/not-for-output/);
  }
});

sample("独立客户端离线冷启。命令行与 MCP 互读，其他原会话不能冒领",async f=>{
  const saved=await runAssist("start",f.start,f.host);
  const {home,env}=f.host;
  const client=await openClient({env,cwd:home});
  try {
    const result=await client.invoke("exo_assist",{action:"status",...f.id});
    assert.equal(result.answer,saved.answer);assert.equal(result.automaticRetry,false);
    assert.equal(result.replay,true);assert.equal(result.executionEffort,null);
    await assert.rejects(client.invoke("exo_state",{view:"discover"}),/离线/);
    const status=extra=>spawnSync(process.execPath,[cli,"status"],{
      env:{...env,...extra},cwd:home,windowsHide:true,encoding:"utf8",timeout:8000,input:JSON.stringify(f.id)});
    const own=status({});
    assert.equal(own.status,0);assert.equal(JSON.parse(own.stdout).answer,saved.answer);
    for(const extra of [{CODEX_THREAD_ID:randomUUID()},{ANTIGRAVITY_CONVERSATION_ID:randomUUID()},
        {CODEX_THREAD_ID:"",ANTIGRAVITY_CONVERSATION_ID:randomUUID()}]){
      const other=status(extra);
      assert.equal(other.status,1);assert.ok(!(other.stdout+other.stderr).includes(saved.answer));
    }
    assert.equal(f.calls(),1);
  } finally {await client.close();}
});

sample("已登记的未知结果不会因换入口、恢复在线或修改题面再次启动",async f=>{
  let turns=0;
  f.host.ask=async()=>{turns++;throw Error("simulated interruption");};
  const saved=await runAssist("start",f.start,f.host);
  assert.equal(saved.state,"unknown");
  f.host.checkProject=async()=>assert.fail("重放不可再发起项目核对");
  const retry=await f.native("start",f.start);
  assert.equal(retry.replay,true);assert.equal(retry.state,"unknown");
  assert.equal(retry.answer,undefined);
  await assert.rejects(f.native("start",{...f.start,question:"替换问题"}));
  assert.equal((await f.status()).state,"unknown");assert.equal(turns,1);
});

sample("同一计划必须来自原会话，陈旧工单或不再有效的范围都不能登记",async f=>{
  const check=f.host.checkProject;
  for(const drift of [{actorRef:"0".repeat(64)},{ticketRef:"0".repeat(24)},{alignmentScope:"actor"},{eligible:false}]){
    let round=0;
    f.host.checkProject=async args=>({...await check(args),...(++round===2?drift:{})});
    await assert.rejects(f.native("start",f.start),/不匹配/);
    assert.equal((await f.status()).state,"not_found");assert.equal(f.calls(),0);
  }
});
