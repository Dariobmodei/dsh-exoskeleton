import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { chooseModel, createReader, preface, sha } from "./assist-protocol.mjs";
import * as host from "./assist-host.mjs";
const {test}=process.env.VITEST ? await import("vitest") : await import("node:test");

const pick={model:"trial-high",effort:"high"};
const id=randomUUID(), answer="只显示公开答复，正文自述型号不能补证";
function messages(){
  const line=(event,entry)=>({event,conversation_id:id,[event]:entry});
  return [
    line("init",{model:pick.model,permission_mode:"request-review",cwd:"private-dir",tools:[{name:"uninvoked"}]}),
    line("step_update",{step_type:"user_input",text:"private-question"}),
    line("step_update",{step_type:"thinking",text:"private-thought"}),
    line("step_update",{step_type:"system_message",text:"private-meta"}),
    line("step_update",{step_type:"agent_response",text:"not-final"}),
    line("result",{conversation_id:id,status:"SUCCESS",num_turns:1,response:answer,usage:{raw:"private-stats"}}),
  ];
}
const run=(rows,code=0,reason)=>{
  const reader=createReader(pick);
  for(const item of rows)reader.consume(typeof item==="string"?item:JSON.stringify(item));
  return reader.finish(code,reason);
};
function unknown(receipt,label){
  assert.equal(receipt.state,"unknown",label);
  for(const name of ["answer","answerSha256","turns"])assert.equal(Object.hasOwn(receipt,name),false,label);
  assert.equal(receipt.readConfirmed,false);
  assert.equal(receipt.reviewed,false);
  assert.doesNotMatch(JSON.stringify(receipt),/private-|not-final|只显示公开答复/);
}

test("试做目录只认唯一确切型号及档位，不改投",()=>{
  const listing="trial-low\tLite\r\ntrial-high\tExact\r\n";
  assert.deepEqual(chooseModel(pick.model,pick.effort,listing),pick);
  for(const args of [["trial-high","low",listing],["trial","high",listing],["trial-high","high",listing+listing],
    ["trial-high","high","trial-high"],["trial-high","high","trial-high\t  "],["other-high","high",listing],
    ["--trial-high","high",listing],["trial?high","high",listing],["trial-ultra","ultra",listing]])
    assert.throws(()=>chooseModel(...args),String(args[0]));
});

test("单轮成功只给公开结果、选择与独立运行摘要，不能补证执行或签收",()=>{
  const rows=messages();
  const actual=run(rows);
  assert.deepEqual(actual,{state:"answered",reason:"one_public_result",selectedModel:pick.model,selectedEffort:null,
    executionModel:null,executionEffort:null,runRef:sha(id),answer,answerSha256:sha(answer),turns:1,
    readConfirmed:false,reviewed:false});
  rows[0].init.effort=pick.effort;
  assert.equal(run(rows).selectedEffort,pick.effort);
  delete rows[0].init.effort;
  rows.at(-1).result.effort=pick.effort;
  assert.equal(run(rows).selectedEffort,pick.effort);
});

test("非成功、混号、重复、残缺和超时都不采信已有答复",()=>{
  const rows=messages();
  for(const stream of [[...rows,rows.at(-1)],[...rows,"bad"],[...rows,rows[0]],rows.slice(1),rows.slice(0,-1),[],["null"],["{}"]])
    unknown(run(stream));
  for(const [k,v] of Object.entries({model:"other-high",permission_mode:"auto",effort:"low"})){
    const bad=messages();bad[0].init[k]=v;unknown(run(bad),k);
  }
  for(const [k,v] of Object.entries({model:"other-high",conversation_id:randomUUID(),effort:"low",num_turns:2,
    status:"FAILED",response:"x".repeat(10001)})){
    const bad=messages();bad.at(-1).result[k]=v;unknown(run(bad),k);
  }
  for(const value of ["",null,{},"  ","\0","\ud800"]){
    const bad=messages();bad.at(-1).result.response=value;unknown(run(bad));
  }
  for(const code of [1,null])unknown(run(rows,code));
  unknown(run(rows,0,"timeout"));
  for(const mutate of [row=>delete row.conversation_id,row=>row.conversation_id=randomUUID(),row=>row.event="tool_call"]){
    const bad=messages();mutate(bad[1]);unknown(run(bad));
  }
});

test("正文以外的工具调用、其他执行者、冲突选型或隐藏结果不得冒充纯文字成功",()=>{
  for(const k of ["tool_info","subagent_info","tool_name","tool_call","tool_calls","tool_use","subagent_id"]){
    const bad=messages();bad[3].step_update[k]="private-step";unknown(run(bad),k);
  }
  const variants=[
    row=>row.step_update.model="other-high",row=>row.step_update.step_type="command",
    row=>row.step_update.status="FAILED",row=>row.step_update.effort="low"
  ];
  for(const mutate of variants){const bad=messages();mutate(bad[1]);unknown(run(bad));}
  for(const [k,v] of Object.entries({hidden:true,private:true,internal:true,visibility:"private",is_private:true,
    public:false,is_public:false,user_visible:false,redacted:true,role:"tool",phase:"reasoning",tool_info:{payload:"private-tool"},is_error:true})){
    for(const outer of [true,false]){
      const bad=messages(),last=bad.at(-1);(outer?last:last.result)[k]=v;
      unknown(run(bad),k);
    }
  }
});

test("合成子进程按行处理分段 Unicode 及无尾换行，拒绝超时和超量，忽略 stderr",async()=>{
  const options={env:{},cwd:tmpdir(),timeout:5000};
  const launch=(code,opts)=>host.invoke(process.execPath,["-e",code],{...options,...opts});
  const stream=messages().map(x=>JSON.stringify(x)).join("\r\n");
  const reader=createReader(pick);
  const raw=await launch("let bytes=[];process.stdin.on('data',c=>bytes.push(c)).on('end',()=>{const b=Buffer.concat(bytes);process.stderr.write('private-diagnostic');process.stdout.write(b.subarray(0,-7));process.stdout.write(b.subarray(-7))})",
    {input:stream,onLine:reader.consume});
  assert.deepEqual(raw,{exit:0,failure:null});
  assert.equal(reader.finish(raw.exit).answer,answer);
  const large=await launch("process.stdout.write('x'.repeat(2048))",{limit:1024});
  assert.equal(large.failure,"output_limit");
  assert.equal(large.text,undefined);
  for(const bytes of ["[255,10]","[228,184]"]){
    const bad=await launch("process.stdout.write(Buffer.from("+bytes+"))");
    assert.equal(bad.failure,"stream_error");
    assert.equal(bad.text,undefined);
  }
  const timeout=await launch("setTimeout(()=>{},60000)",{timeout:120});
  assert.equal(timeout.failure,"timeout");
  const interrupted=await launch("console.log('private-stream');process.exitCode=1");
  assert.equal(interrupted.exit,1);
  assert.equal(interrupted.text,undefined);
});

test("空工作目录和显式沙箱参数，问句只经标准输入，模型子进程不带任何宿主身份",async()=>{
  const question="换行\n斜杠 /test 和中文，不能作为参数";
  const dirs=[];
  const isolated=host.createTextHost({locate:async()=>process.execPath,run:async(exe,args,opts)=>{
    assert.equal(exe,process.execPath);
    assert.deepEqual(await readdir(opts.cwd),[]);
    dirs.push(opts.cwd);
    assert.ok(Object.keys(opts.env).every(k=>!/^(CODEX|EXOSKELETON|ANTIGRAVITY|DSH|NODE_|VITEST)/i.test(k)));
    if(args[0]==="models")return {exit:0,text:"trial-high\tExact\n"};
    assert.deepEqual(args,["--input-format","stream-json","--output-format","stream-json","--disable-slash-commands",
      "--model","trial-high","--effort","high","--mode","plan","--sandbox","--print-timeout","120s"]);
    assert.deepEqual(JSON.parse(opts.input),{event:"user",message:{content:preface+question}});
    assert.equal(opts.input.trimEnd().split("\n").length,1);
    for(const row of messages())assert.equal(opts.onLine(JSON.stringify(row)),true);
    return {exit:0,failure:null};
  }});
  assert.equal(await isolated.models(),"trial-high\tExact\n");
  const receipt=await isolated.ask({...pick,question});
  assert.equal(receipt.answer,answer);
  assert.equal(new Set(dirs).size,2);
  for(const dir of dirs)await assert.rejects(stat(dir),{code:"ENOENT"});
});
