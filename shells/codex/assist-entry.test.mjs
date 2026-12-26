import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { testHostEnv } from "../../scripts/test-support/host-env.mjs";
import { call, tools } from "./adapter.mjs";
import { openClient } from "./client.mjs";
import { projectKey } from "./runtime.mjs";
import { origin } from "./assist-local.mjs";
import { sha } from "./assist-protocol.mjs";
import { assistCall } from "./assist-entry.mjs";
import { toolTimeout } from "./diagnostics.mjs";
import { projectAccessHint } from "../../daemon/project-access.mjs";
import { fileURLToPath } from "node:url";
const {test}=process.env.VITEST ? await import("vitest") : await import("node:test");

async function fixture(run){
  const home=await realpath(await mkdtemp(join(tmpdir(),"exo-assist-entry-")));
  const env=testHostEnv(home,{EXOSKELETON_HOME:home,CODEX_THREAD_ID:randomUUID()});
  const plan={action:"plan",projectKey:projectKey(home),workspaceDir:home,requestId:"try-1",ticketId:"T-0029",
    ticketRef:"1".repeat(24),directionRef:"2".repeat(24),question:"模拟接收争议",model:"example-low",effort:"low"};
  const status={action:"status",projectKey:plan.projectKey,requestId:plan.requestId};
  const operations=[];
  const verify=async input=>{operations.push("check");return {...input,...origin(env),action:"assist_check",
    eligible:true,launched:false,alignmentScope:"session"};};
  const host={async models(){operations.push("models"); return "example-low\tLow\n"},
    async ask(){operations.push("ask");const answer="只看到送达，没有已读";
      return {state:"answered",reason:"one_public_result",selectedModel:plan.model,runRef:sha(randomUUID()),turns:1,
        answer,answerSha256:sha(answer)};}};
  const invoke=(p,context=env,signal)=>assistCall(p,verify,signal,host,context);
  const start=async()=>({...plan,action:"start",planRef:(await invoke(plan)).planRef,confirm:"one_text_turn"});
  try{await run({home,env,plan,status,operations,invoke,start,host,verify})}
  finally{await rm(home,{recursive:true,force:true})}
}

test("原生工具和旧入口均可发现，缺少随包文件时不虚报",async()=>{
  const schema=tools.find(t=>t.name==="exo_assist")?.inputSchema;
  assert.equal(schema.additionalProperties,false);
  assert.deepEqual(schema.properties.action.enum,["plan","start","status"]);
  const p=projectAccessHint(fileURLToPath(new URL("../../scripts/exo-team.mjs",import.meta.url)));
  assert.ok(p.assist.args[0].endsWith("exo-assist.mjs"));
  assert.equal(p.assist.args[1],"plan");
  assert.deepEqual(p.assist.statusFields,["projectKey","requestId"]);
  assert.ok(p.source.args[0].endsWith("exo-source.mjs"));
  assert.equal(projectAccessHint("unknown").assist,undefined);
  await assert.rejects(call("exo_assist",{action:"start",projectKey:"1",requestId:"r",command:"override"}));
});

test("正式 stdio 在中枢离线时按原会话读回本机原号",()=>fixture(async({home,env,status,invoke,start,operations})=>{
  const client=await openClient({env,cwd:home});
  try {
    assert.equal((await client.invoke("exo_assist",status)).state,"not_found");
    const task=await start();
    assert.deepEqual(operations,["check","models"]);
    const r=await invoke(task);
    assert.deepEqual(operations,["check","models","check","models","check","ask"]);
    assert.equal(r.state,"answered");
    const receipt=await client.invoke("exo_assist",status);
    assert.equal(receipt.answer,r.answer);
    assert.equal(receipt.executionEffort,null);
    assert.equal(receipt.reviewed,false);
    assert.equal(receipt.replay,true);
    await assert.rejects(client.invoke("exo_state",{view:"discover"}),/离线/);
  } finally {await client.close()}
}));

test("签发前核对题面、确认、宿主、方向和工单，重复只读取同一结果",()=>fixture(async({env,invoke,start,operations,status})=>{
  const p=await start();
  for(const extra of [{question:"另一题"},{confirm:""},{directionRef:"3".repeat(24)},{ticketRef:"4".repeat(24)},
    {actor:"codex"},{args:["--fake"]},{files:["private"]}]){
    await assert.rejects(invoke({...p,...extra}));
  }
  await assert.rejects(invoke(p,{...env,ANTIGRAVITY_CONVERSATION_ID:randomUUID()}));
  await assert.rejects(invoke(p,{...env,CODEX_THREAD_ID:randomUUID()}));
  assert.ok(!operations.includes("ask"));
  await Promise.all([invoke(p),invoke(p)]);
  assert.equal(operations.filter(x=>x==="ask").length,1);
  assert.equal((await invoke(p)).replay,true);
  await assert.rejects(invoke(status,{...env,CODEX_THREAD_ID:randomUUID()}));
}));

test("核对时取消或方向已变时不调用第二个模型",()=>fixture(async({host,verify,env,invoke,start,status,operations})=>{
  const p=await start(),c=new AbortController();
  await assert.rejects(assistCall(p,async args=>{c.abort();return verify(args)},c.signal,host,env),/取消/);
  let n=0;
  await assert.rejects(assistCall(p,async args=>{
    const v=await verify(args);return ++n===2?{...v,eligible:false}:v;
  },undefined,host,env),/不匹配/);
  assert.equal((await invoke(status)).state,"not_found");
  assert.ok(!operations.includes("ask"));
}));

test("超时回查仅含项目和原号，不泄漏题面也不引导重复发送",()=>fixture(async({plan,status})=>{
  const timeout=action=>toolTimeout("tools/call",{name:"exo_assist",arguments:{...plan,action}}).structuredContent;
  assert.deepEqual(timeout("start").lookup,{tool:"exo_assist",...status});
  assert.ok(!JSON.stringify(timeout("start")).includes(plan.question));
  assert.equal(timeout("plan").writeOutcome,"none");
  assert.equal(timeout("status").writeOutcome,"none");
}));
