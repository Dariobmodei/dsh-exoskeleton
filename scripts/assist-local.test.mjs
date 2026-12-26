import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { link, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { projectKey } from "../shells/codex/runtime.mjs";
import { origin, runAssist } from "./assist-local.mjs";
import { sha } from "./assist-protocol.mjs";
const {test}=process.env.VITEST ? await import("vitest") : await import("node:test");

const answer="试做的公开答复";
const result=()=>({state:"answered",reason:"one_public_result",selectedModel:"demo-high",selectedEffort:null,
  executionModel:null,executionEffort:null,runRef:sha(randomUUID()),turns:1,answer,answerSha256:sha(answer),
  readConfirmed:false,reviewed:false});
async function fixture(fn){
  const home=await realpath(await mkdtemp(join(tmpdir(),"assist-ledger-")));
  const env={CODEX_THREAD_ID:randomUUID()}, trace=[];
  const p={projectKey:projectKey(home),workspaceDir:home,requestId:"one-42",ticketId:"T-0009",ticketRef:"b".repeat(24),
    directionRef:"a".repeat(24),question:"synthetic-private-question",model:"demo-high",effort:"high"};
  const status={requestId:p.requestId,projectKey:p.projectKey};
  const host={home,env,
    async checkProject(input){
      trace.push("check");
      assert.deepEqual(Object.keys(input).sort(),["directionRef","ticketId","ticketRef","workspaceDir"]);
      return {...input,...origin(env),action:"assist_check",alignmentScope:"session",eligible:true,launched:false};
    },
    async models(){trace.push("models");return "demo-high\tHigh\nother-low\tLow\n";},
    async ask(input){
      trace.push("ask");
      assert.deepEqual(input,{question:p.question,model:p.model,effort:p.effort});
      return result();
    }};
  const read=()=>runAssist("status",status,host);
  const plan=()=>runAssist("plan",p,host);
  const start=async()=>({...p,confirm:"one_text_turn",planRef:(await plan()).planRef});
  const dir=join(home,"tape","assist-v1");
  try{await fn({p,host,read,trace,status,plan,start,dir});}
  finally{await rm(home,{recursive:true,force:true,maxRetries:3});}
}

test("只能用唯一原宿主身份，拒绝继承父会话的子任务",()=>{
  const id=randomUUID(), ag={ANTIGRAVITY_CONVERSATION_ID:id};
  assert.deepEqual(origin(ag),{actor:"antigravity",actorRef:sha(JSON.stringify(["antigravity",id]))});
  assert.equal(origin({CODEX_THREAD_ID:id}).actor,"codex");
  for(const env of [{},{CODEX_THREAD_ID:"local"},{...ag,CODEX_THREAD_ID:id},
    ...["PARENT_CONVERSATION_ID","PARENT_SESSION_ID","PARENT_AGENT_ID","SUBAGENT_ID","SUBAGENT_SESSION_ID","SUBAGENT_TYPE",
      "SUBAGENT_ROLE","IS_SUBAGENT"].map(k=>({...ag,["ANTIGRAVITY_"+k]:"1"}))])assert.throws(()=>origin(env));
});

test("参数与确认必须严格对应，不允许身份、路径、命令、换题、换号或改档",()=>fixture(async({p,host,start,trace})=>{
  const go=await start();
  trace.length=0;
  for(const delta of [{actor:"codex"},{sessionId:host.env.CODEX_THREAD_ID},{filename:"a.txt"},{command:"none"},
    {workspaceDir:"."},{projectKey:"a".repeat(16)},{ticketRef:"new"},{directionRef:"f".repeat(24)},{ticketId:"T-0002"},
    {question:"different"},{question:" "},{question:"\x00"},{question:"\ud800"},{question:"x".repeat(6001)},{model:"other-low",effort:"low"},
    {requestId:"a/b"},{requestId:"new"},{confirm:true},{planRef:"0".repeat(64)}])
    await assert.rejects(runAssist("start",{...go,...delta},host));
  await assert.rejects(runAssist("start",p,host));
  await assert.rejects(runAssist("execute",go,host));
  assert.deepEqual(trace,[]);
}));

test("未授权项目、错会话和错工单不接触模型目录，目录核对期间项目变化不执行",()=>fixture(async({p,host,start,trace,read})=>{
  const go=await start(), original=host.checkProject;
  for(const delta of [{eligible:false},{ticketRef:"f".repeat(24)},{launched:true},{actor:"antigravity"},
    {action:"resume"},{actorRef:"e".repeat(64)},{alignmentScope:"host"},{directionRef:"f".repeat(24)}]){
    trace.length=0;
    host.checkProject=async input=>({...await original(input),...delta});
    await assert.rejects(runAssist("plan",p,host));assert.deepEqual(trace,["check"]);
  }
  trace.length=0;
  host.checkProject=async input=>({...await original(input),eligible:!trace.includes("models")});
  await assert.rejects(runAssist("start",go,host));
  assert.deepEqual(trace,["check","models","check"]);
  const st=await read();
  assert.equal(st.state,"not_found");
  assert.equal(st.launched,false);
}));

test("同号并发单次调用，断开前有意图，成功后可原号回读且不再调用目录",()=>fixture(async({p,host,start,read,status,trace,dir})=>{
  const go=await start();
  let release,entered;
  const wait=new Promise(resolve=>release=resolve), inside=new Promise(resolve=>entered=resolve);
  const real=host.ask;
  host.ask=async input=>{const value=await real(input);entered();await wait;return value;};
  const first=runAssist("start",go,host);
  try{
    await inside;
    const pending=await read();
    assert.equal(pending.state,"unconfirmed");
    assert.equal(pending.automaticRetry,false);
    assert.equal(pending.launched,false);
    const duplicates=await Promise.all(Array.from({length:5},()=>runAssist("start",go,host)));
    assert.ok(duplicates.every(v=>v.state==="unconfirmed" && v.replay===true && v.launched===false));
  }finally{release();}
  const response=await first;
  assert.equal(response.answer,answer);
  assert.equal(response.launched,true);
  const saved=[...trace];
  const receipt=await read();
  assert.equal(receipt.actorRef,undefined);
  assert.equal(receipt.launched,false);
  assert.equal(receipt.state,"answered");
  assert.equal(receipt.readConfirmed,false);
  assert.equal(receipt.reviewed,false);
  assert.deepEqual(await runAssist("start",go,host),receipt);
  for(const delta of [{question:"different"},{model:"other-low",effort:"low"},{ticketId:"T-0010"},
    {ticketRef:"c".repeat(24)},{directionRef:"e".repeat(24)}])
    await assert.rejects(runAssist("plan",{...p,...delta},host),/凭据与请求不符/);
  await assert.rejects(runAssist("status",status,{...host,env:{CODEX_THREAD_ID:randomUUID()}}));
  await assert.rejects(runAssist("status",status,{...host,env:{ANTIGRAVITY_CONVERSATION_ID:host.env.CODEX_THREAD_ID}}));
  assert.equal(trace.filter(x=>x==="ask").length,1);
  assert.deepEqual(trace,saved);
  const files=await readdir(dir);
  assert.equal(files.length,2);
  for(const f of files){
    const data=await readFile(join(dir,f),"utf8");
    for(const s of [go.question,host.home,host.env.CODEX_THREAD_ID,"private-"])assert.equal(data.includes(s),false);
  }
}));

test("同时抢同一号也只有一次，重开后的待定状态永不重投",()=>fixture(async({host,start,read,trace,dir})=>{
  const go=await start();
  const batch=await Promise.allSettled(Array.from({length:8},()=>runAssist("start",go,host)));
  assert.equal(trace.filter(x=>x==="ask").length,1);
  assert.equal(batch.filter(x=>x.value?.launched===true).length,1);
  assert.ok(batch.every(x=>x.status==="fulfilled" && ["answered","unconfirmed"].includes(x.value.state)),JSON.stringify(batch.map(x=>x.reason?.message)));
  const f=(await readdir(dir)).find(x=>x.endsWith(".receipt.json"));
  await unlink(join(dir,f));
  for(const item of [await read(),await runAssist("start",go,{...host})])assert.equal(item.state,"unconfirmed");
  assert.equal(trace.filter(x=>x==="ask").length,1);
}));

test("在原子登记后中止合成宿主进程，另一个进程按原编号只读回查，禁止再次执行",()=>fixture(async({host,start,dir})=>{
  const go=await start();
  const source=[
    "import {runAssist,origin} from "+JSON.stringify(new URL("./assist-local.mjs",import.meta.url).href)+";",
    "import {appendFile} from 'node:fs/promises';",
    "let data='';process.stdin.setEncoding('utf8');for await(const chunk of process.stdin)data+=chunk;",
    "const {home,env,go}=JSON.parse(data);",
    "const host={home,env,models:async()=>'demo-high\\tHigh\\n',",
    "checkProject:async p=>({...p,...origin(env),action:'assist_check',eligible:true,launched:false,alignmentScope:'session'}),",
    "ask:async()=>{await appendFile('attempts.txt','1');process.exit(73)}};",
    "const result=await runAssist('start',go,host);",
    "if(result.state!=='unconfirmed'||result.launched!==false||!result.replay)process.exitCode=2;"
  ].join("\n");
  const invoke=()=>new Promise((resolve,reject)=>{
    const c=spawn(process.execPath,["--input-type=module","-e",source],{
      env:{},cwd:host.home,windowsHide:true,stdio:["pipe","ignore","ignore"],timeout:10000});
    c.once("error",reject);
    c.once("close",resolve);
    c.stdin.end(JSON.stringify({go,home:host.home,env:host.env}));
  });
  assert.equal(await invoke(),73);
  assert.equal(await invoke(),0);
  assert.equal(await readFile(join(host.home,"attempts.txt"),"utf8"),"1");
  assert.equal((await readdir(dir)).filter(f=>f.endsWith(".intent.json")).length,1);
  assert.equal((await readdir(dir)).filter(f=>f.endsWith(".receipt.json")).length,0);
}));

test("两次相同入口同时换正文或换身份，只有原号胜者可以回读",()=>fixture(async({p,host,start,read,status,trace})=>{
  const first=await start();
  const other={...p,question:"other question"},alt={...host,env:{ANTIGRAVITY_CONVERSATION_ID:randomUUID()}};
  alt.checkProject=async params=>({...params,...origin(alt.env),action:"assist_check",alignmentScope:"session",eligible:true,launched:false});
  alt.ask=async()=>{trace.push("ask");return result();};
  const second={...other,planRef:(await runAssist("plan",other,alt)).planRef,confirm:"one_text_turn"};
  const attempts=await Promise.allSettled([runAssist("start",first,host),runAssist("start",second,alt)]);
  assert.equal(attempts.filter(x=>x.status==="fulfilled" && x.value.state==="answered").length,1);
  assert.equal(attempts.filter(x=>x.status==="rejected").length,1);
  const reads=await Promise.allSettled([read(),runAssist("status",status,alt)]);
  assert.deepEqual(reads.map(x=>x.status),attempts.map(x=>x.status));
  assert.equal(trace.filter(x=>x==="ask").length,1);
}));

test("断线、超时、回执不完整和无效答复不改投，原始错误和多余字段不落盘",async()=>{
  const variants=[()=>{throw Error("private-exception")},()=>({state:"unknown",reason:"timeout",diagnostic:"private-stream"}),
    ()=>({...result(),answerSha256:sha("other")}),()=>({...result(),selectedModel:"different"}),
    ()=>({...result(),executionModel:"not-proven",executionEffort:"low",question:"private-question",raw:"private-stream"}),
    ()=>({state:"unknown",reason:"private-diagnostic",answer:"private-text"}),()=>undefined,
    ()=>({...result(),private:true}),()=>({...result(),tool_info:{name:"private-tool"}})];
  for(const [i,variant] of variants.entries())await fixture(async({host,start,read,dir})=>{
    const go=await start();let n=0;
    host.ask=async()=>{n++;return variant();};
    const saved=await runAssist("start",go,host);
    const st=await read();
    assert.deepEqual(st,await runAssist("start",go,host));
    assert.equal(n,1);
    assert.equal(saved.automaticRetry,false);
    assert.equal(saved.executionModel,null);
    assert.equal(saved.executionEffort,null);
    assert.equal(saved.state,i===4?"answered":"unknown");
    if(i!==4)assert.equal(saved.answer,undefined);
    if(i===1)assert.equal(st.reason,"timeout");
    assert.doesNotMatch(JSON.stringify(saved),/private-|not-proven/);
    for(const f of await readdir(dir))assert.doesNotMatch(await readFile(join(dir,f),"utf8"),/private-|not-proven/);
  });
});

test("篡改绑定字段、回执或意图损坏均不返回伪证，不重跑",()=>fixture(async({host,start,read,dir,trace})=>{
  const go=await start();
  await runAssist("start",go,host);
  for(const f of await readdir(dir)){
    const path=join(dir,f),original=await readFile(path,"utf8"),rec=JSON.parse(original);
    for(const v of ["{",JSON.stringify({...rec,ticketId:"T-0010"}),JSON.stringify({...rec,actor:"antigravity"}),
      JSON.stringify({...rec,directionRef:"c".repeat(24)}),JSON.stringify({...rec,questionSha256:"0".repeat(64)}),
      JSON.stringify({...rec,raw:"private-extra"}),...(f.endsWith(".receipt.json")?
        [JSON.stringify({...rec,answer:"different"}),JSON.stringify({...rec,executionModel:"unsupported-claim"})]:[])]){
      await writeFile(path,v);
      await assert.rejects(read());
      await assert.rejects(runAssist("start",go,host));
    }
    await writeFile(path,original);
    const duplicate=path+".link";
    await link(path,duplicate);
    await assert.rejects(read());
    await unlink(duplicate);
  }
  assert.equal(trace.filter(x=>x==="ask").length,1);
}));
