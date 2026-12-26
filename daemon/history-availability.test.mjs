const {test} = process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import {tmpdir} from "node:os";
import {mkdtemp, mkdir, writeFile, readFile, rm} from "node:fs/promises";
import {join, resolve} from "node:path";
import {createAgVisibleSource} from "./ag-visible-source.mjs";
import {describeDshHistory, historyAvailability, mountHistoryAvailability} from "./history-availability.mjs";
import {getSessionHistory} from "./session-visible-history.mjs";

const cleanup = (t, fn) => t.after ? t.after(fn) : t.onTestFinished(fn);
const onlyStatus = (value,expected) => {
  assert.equal(value.state,expected);
  assert.deepEqual(Object.keys(value).sort(),value.observedAt?["detail","observedAt","state"]:["detail","state"]);
  assert.equal(value.detail,historyAvailability(expected).detail);
  assert.doesNotMatch(value.detail,/未安装|未加载插件|synthetic-secret/);
};
async function fixture(t) {
  const base=await mkdtemp(join(tmpdir(),"t35-"));
  cleanup(t,()=>rm(base,{recursive:true,force:true,maxRetries:3}));
  const exoHome=join(base,"exo"),root=join(base,".gemini"),ws=join(base,"A","same"),other=join(base,"B","same");
  const sid="conv-root-001",product="antigravity",hostId="antigravity";
  const target={hostId,sessionId:sid,workspaceDir:ws};
  const binding={conversationId:sid,hookEvent:"PreInvocation",cwd:ws,historyRef:{sessionId:sid,product,workspaceDir:ws}};
  const logDir=join(root,product,"brain",sid,".system_generated","logs"),path=join(logDir,"transcript.jsonl");
  for(const dir of [exoHome,ws,other,logDir])await mkdir(dir,{recursive:true});
  const dirs=[ws,other],build=()=>createAgVisibleSource({exoHome,root,workspaces:()=>dirs}),source=build();
  const read=(s=source,input=target)=>getSessionHistory(input,{dirs,readAgHistory:s.read,describeHistory:s.describe});
  return {exoHome,root,ws,other,sid,dirs,target,binding,logDir,path,build,source,read};
}

test("AG status separates no signal, an attributable heartbeat, invalid reference, missing record, empty, incomplete and native",async t=>{
  const {source:p,target,binding,other,path,read,exoHome,build}=await fixture(t);
  const beat={...binding,historyRef:undefined};
  onlyStatus(p.describe(target),"unobserved");
  onlyStatus(p.observe({...beat,cwd:undefined}),"heartbeat_only");
  onlyStatus(p.describe(target),"unobserved");
  onlyStatus(p.observe(beat),"heartbeat_only");
  onlyStatus(p.describe(target),"heartbeat_only");
  onlyStatus(p.describe({...target,workspaceDir:other}),"unobserved");
  onlyStatus(p.describe({...target,sessionId:"other"}),"unobserved");
  onlyStatus(build().describe(target),"unobserved");
  onlyStatus(p.observe({...binding,historyRef:{...binding.historyRef,sessionId:"other"}}),"invalid_reference");
  onlyStatus((await read()).historyAccess,"invalid_reference");
  onlyStatus(p.describe({...target,sessionId:"other"}),"unobserved");
  onlyStatus(p.observe(binding),"registered");
  assert.equal(p.remember(binding),true);
  onlyStatus(p.describe(target),"registered");
  onlyStatus((await read()).historyAccess,"waiting");
  for(const [file,state] of [["","no_public_text"],['{"type":"TOOL_CALL","body":"synthetic-secret"}',"no_public_text"],["{invalid","partial_source"]]){
    await writeFile(path,file);
    const page=await read();
    assert.equal(page.scope,"relay");
    assert.deepEqual(page.messages,[]);
    onlyStatus(page.historyAccess,state);
  }
  const visible=[{type:"USER_INPUT",source:"USER_EXPLICIT",content:"问题"},
    {type:"PLANNER_RESPONSE",source:"MODEL",response:"答复",thinking:"synthetic-secret"}];
  await writeFile(path,visible.map(x=>JSON.stringify(x)).join("\n"));
  const page=await read(build());
  assert.equal(page.scope,"native");
  assert.deepEqual(page.messages.map(m=>m.text),["问题","答复"]);
  onlyStatus(page.historyAccess,"native");
  onlyStatus(build().describe(target),"registered");
  const index=await readFile(join(exoHome,"tape","ag-visible-sessions-v1.json"),"utf8");
  assert.doesNotMatch(index,/synthetic-secret|答复|transcript|workspaceDir/);
});

test("a newly mounted project does not retain a false unmounted warning or acquire an old pending reference",async t=>{
  const {dirs,ws,source:p,target,binding,read}=await fixture(t);
  dirs.shift();
  onlyStatus(p.observe(binding),"unknown_workspace");
  onlyStatus(p.describe(target),"unknown_workspace");
  assert.equal((await read()).reason,"unknown_workspace");
  dirs.unshift(ws);
  onlyStatus(p.describe(target),"unobserved");
  onlyStatus((await read()).historyAccess,"unobserved");
  assert.equal(p.remember(binding),true);
  dirs.shift();
  onlyStatus(p.describe(target),"unknown_workspace");
  dirs.unshift(ws);
  onlyStatus(p.describe(target),"registered");
  onlyStatus((await read()).historyAccess,"waiting");
});

test("a conflicting registration quarantines the original on both phone and metadata, including after restart",async t=>{
  const {source:p,binding,other,target,read,build}=await fixture(t);
  assert.equal(p.remember(binding),true);
  onlyStatus(p.observe({...binding,cwd:other,historyRef:{...binding.historyRef,workspaceDir:other}}),"source_changed");
  for (const service of [p,build()]) {
    onlyStatus(service.describe(target),"source_changed");
    const page=await read(service);
    assert.equal(page.ok,false);
    assert.deepEqual(page.messages,[]);
    onlyStatus(page.historyAccess,"source_changed");
    assert.equal(service.remember(binding),false);
  }
});

test("when a newer observation states an incompatible cwd the old registration must not override the warning",async t=>{
  const {binding,source:p,target,read,path,other}=await fixture(t);
  assert.equal(p.remember(binding),true);
  await writeFile(path,JSON.stringify({type:"PLANNER_RESPONSE",source:"MODEL",response:"synthetic-secret"}));
  onlyStatus(p.observe({...binding,cwd:other}),"workspace_mismatch");
  onlyStatus(p.describe(target),"workspace_mismatch");
  const page=await read();
  assert.deepEqual(page.messages,[]);
  onlyStatus(page.historyAccess,"workspace_mismatch");
  assert.equal(p.remember(binding),true);
  onlyStatus((await read()).historyAccess,"native");
});

test("disabled reading, damaged index and rejected identifiers remain distinct; no absolute path in diagnostics",async t=>{
  const {exoHome,source:p,binding,dirs,target,build}=await fixture(t);
  const off=createAgVisibleSource({exoHome,root:null,workspaces:()=>dirs});
  onlyStatus(off.observe(binding),"disabled");
  onlyStatus(off.describe(target),"disabled");
  for (const sessionId of ["../abc","CON","com2","aux.test","name.","UPPER","strm_123","ws:1"]) {
    onlyStatus(p.describe({...target,sessionId}),"invalid_reference");
    assert.equal(p.remember({...binding,conversationId:sessionId,historyRef:{...binding.historyRef,sessionId}}),false);
  }
  await mkdir(join(exoHome,"tape"),{recursive:true});
  await writeFile(join(exoHome,"tape","ag-visible-sessions-v1.json"),"{synthetic-secret");
  onlyStatus(build().describe(target),"index_unavailable");
});

const dsh={hostId:"dsh",sessionId:"demo:a",workspaceDir:resolve("fixtures/demo")};
const declared={hostId:"dsh",connected:true,provides:[{id:"session.list",endpoint:"http://127.0.0.1:1/list"},
  {id:"session.history",endpoint:"http://127.0.0.1:1/list/history"}]};
const dshPage=(shells,reader)=>getSessionHistory(dsh,{dirs:[dsh.workspaceDir],
  describeHistory:()=>describeDshHistory(shells),sessionRelay:{readDshHistory:reader}});

test("DSH distinguishes unsupported, duplicate sources, lost connection, empty visible page and wrong session", async()=>{
  onlyStatus(describeDshHistory([]),"dsh_unavailable");
  onlyStatus(describeDshHistory([{hostId:"dsh",connected:true}]),"dsh_unsupported");
  onlyStatus(describeDshHistory([declared,declared]),"dsh_ambiguous");
  onlyStatus(describeDshHistory([declared,{...declared,connected:false}]),"dsh_declared");
  const none=await dshPage([declared],async()=>null);
  onlyStatus(none.historyAccess,"dsh_unavailable");
  assert.equal(none.scope,"relay");
  onlyStatus((await dshPage([declared],async()=>({ok:true,...dsh,rows:[]}))).historyAccess,"no_public_text");
  const denied=await dshPage([declared],async()=>({ok:false,reason:"session_mismatch"}));
  assert.equal(denied.ok,false);
  onlyStatus(denied.historyAccess,"source_changed");
});

test("metadata status accepts one local mounted target and always projects only the finite vocabulary",async()=>{
  let route,calls=0;
  mountHistoryAvailability({register:r=>{route=r;}},{
    checkAccess:req=>({ok:!req.denied}),readJsonBody:req=>req.input,
    hasWorkspace:dir=>dir===dsh.workspaceDir,
    describe:target=>{calls++;assert.deepEqual(target,dsh);return {...historyAvailability("dsh_declared",123456789),
      detail:"synthetic-secret",raw:"synthetic-secret",messages:["synthetic-secret"]};},
    sendJson:(res,status,data)=>{res.status=status;res.data=data;},
  });
  const call=async(input,patch={})=>{
    const res={setHeader(k,v){this[k]=v;}};
    await route.handler({method:"POST",headers:{"content-type":"application/json"},input,...patch},res);
    assert.equal(res["Cache-Control"],"no-store");
    return res;
  };
  for(const [patch,status] of [[{denied:true},403],[{exoAuthenticatedEnvelope:true},403],[{exoRestrictedIngress:true},403],
    [{method:"GET"},405],[{headers:{}},415]])assert.equal((await call(dsh,patch)).status,status);
  for(const invalid of [null,[],{...dsh,extra:true},{...dsh,hostId:"other"},{...dsh,sessionId:""},{...dsh,workspaceDir:"other"}])
    assert.equal((await call(invalid)).status,400);
  assert.equal(calls,0);
  const res=await call(dsh);
  assert.equal(res.status,200);
  assert.equal(calls,1);
  assert.deepEqual(res.data,{ok:true,historyAccess:historyAvailability("dsh_declared",123456789),contentRead:false});
});

test("T38 notices describe an attributable root only; no notice or conflicting field registers a reader",async t=>{
  const {binding,source:p,target,ws,other,read,path,build,dirs}=await fixture(t);
  const {historyRef,...event}=binding;
  await writeFile(path,JSON.stringify({type:"PLANNER_RESPONSE",source:"MODEL",response:"synthetic-secret"}));
  const notices=["transcript_missing","transcript_mismatch","workspace_uncertain"];
  for(const historyNotice of notices){
    const msg={...event,historyNotice};
    onlyStatus(p.observe({...msg,cwd:undefined}),"unknown_workspace");
    onlyStatus(p.observe({...msg,hookEvent:"ChildInvocation"}),"invalid_reference");
    onlyStatus(p.observe({...msg,conversationId:"../child"}),"invalid_reference");
    dirs.push(join(ws,"nested"));
    onlyStatus(p.observe({...msg,cwd:join(ws,"nested")}),"unknown_workspace");
    dirs.pop();
    onlyStatus(p.observe(msg),historyNotice);
    onlyStatus(p.describe(target),historyNotice);
    assert.equal(p.remember(msg),false);
    onlyStatus(p.describe({...target,workspaceDir:other}),"unobserved");
    onlyStatus(p.describe({...target,sessionId:"unrelated"}),"unobserved");
    onlyStatus(p.observe(event),"heartbeat_only");
    onlyStatus(p.describe(target),historyNotice);
    const page=await read();
    assert.equal(page.scope,"relay");
    assert.deepEqual(page.messages,[]);
    onlyStatus(page.historyAccess,historyNotice);
    assert.doesNotMatch(JSON.stringify(page),/synthetic-secret|transcript\.jsonl/);
    assert.deepEqual(p.merge({sessions:[]}).sessions,[]);
    onlyStatus(build().describe(target),"unobserved");
  }
  for(const historyNotice of [...notices,"registered","synthetic-secret",{raw:"synthetic-secret"},null]){
    onlyStatus(p.observe({...event,historyRef,historyNotice}),"invalid_reference");
    assert.equal(await p.read(target),null);
    assert.deepEqual(p.merge({sessions:[]}).sessions,[]);
  }
});

test("T38 conflicts pause only the matching binding across restart, until the same source is proven again",async t=>{
  const {binding,source:p,target,other,path,read,exoHome,build}=await fixture(t);
  const {historyRef,...event}=binding;
  const otherTarget={...target,workspaceDir:other};
  await writeFile(path,JSON.stringify({type:"PLANNER_RESPONSE",source:"MODEL",response:"synthetic-secret"}));
  assert.equal(p.remember(binding),true);
  const ok=async s=>{
    onlyStatus(s.describe(target),"registered");
    assert.deepEqual((await read(s)).messages.map(m=>m.text),["synthetic-secret"]);
  };
  onlyStatus(p.observe({...event,historyNotice:"transcript_mismatch",cwd:other}),"transcript_mismatch");
  onlyStatus(p.describe(otherTarget),"transcript_mismatch");
  await ok(p);
  onlyStatus(p.observe({...event,historyNotice:"transcript_missing"}),"transcript_missing");
  await ok(p);
  let service=p;
  for(const [notice,state] of [
    [{historyNotice:"transcript_mismatch"},"transcript_mismatch"],
    [{historyNotice:"workspace_uncertain"},"workspace_uncertain"],
    [{historyNotice:"transcript_missing",historyRef},"invalid_reference"]
  ]){
    onlyStatus(service.observe({...event,...notice}),state);
    for(const check of [service,build()]){
      onlyStatus(check.describe(target),state);
      onlyStatus(check.observe(event),"heartbeat_only");
      onlyStatus(check.observe({...event,historyNotice:"transcript_missing"}),"transcript_missing");
      onlyStatus(check.describe(target),state);
      const page=await read(check);
      assert.deepEqual(page.messages,[]);
      assert.doesNotMatch(JSON.stringify(page),/synthetic-secret|transcript\.jsonl/);
      onlyStatus(page.historyAccess,state);
    }
    const data=JSON.parse(await readFile(join(exoHome,"tape","ag-visible-sessions-v1.json"),"utf8"));
    assert.deepEqual(data.entries.map(e=>e.pause),[state]);
    assert.doesNotMatch(JSON.stringify(data),/synthetic-secret|workspaceDir|transcript\.jsonl/);
    service=build();
    assert.equal(service.remember(binding),true);
    await ok(service);
    await ok(build());
  }
  onlyStatus(service.observe({...event,historyNotice:"workspace_uncertain"}),"workspace_uncertain");
  onlyStatus(service.observe({...binding,historyRef:{...historyRef,product:"antigravity-ide"}}),"source_changed");
  assert.equal(build().remember(binding),false);
  onlyStatus(build().describe(target),"source_changed");
});
