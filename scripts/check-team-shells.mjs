// Independent native-plugin acceptance, only loopback core in disposable fixture.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,realpath,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {tmpdir,homedir} from 'node:os';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
const repo=fileURLToPath(new URL("../",import.meta.url));
const installed=join(homedir(),".gemini","config","plugins","exoskeleton-shell");
const stage=await realpath(await mkdtemp(join(tmpdir(),'paired-qa-'))),home=join(stage,'home'),ws=join(stage,"例子");
const root=process.argv.includes('--installed')?installed:join(repo,'shells','antigravity'),runtime=join(home,'runtime.json');
Object.assign(process.env, { HOME:home, USERPROFILE:home, EXOSKELETON_HOME:home, EXOSKELETON_RUNTIME_FILE:runtime,
 EXOSKELETON_WORKSPACE:ws, EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY:"1", EXOSKELETON_ALLOW_LIVE_HOST_DISCOVERY:"0",
 ANTIGRAVITY_LS_ADDRESS:"",ANTIGRAVITY_CSRF_TOKEN:"",ANTIGRAVITY_CONVERSATION_ID:"",CODEX_THREAD_ID:"" });
const {startExoskeletonDaemon}=await import(pathToFileURL(resolve(repo,'daemon/server.mjs')).href);
const {openClient}=await import(pathToFileURL(resolve(repo,'shells/codex/client.mjs')).href);
const agServer=join(root,'server','mcp-server.mjs'),agHook=join(root,'hooks','exo-hook.mjs');
const env={...process.env,HOME:home,USERPROFILE:home,EXOSKELETON_HOME:home,EXOSKELETON_RUNTIME_FILE:runtime,
 EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY:"1",EXOSKELETON_ALLOW_LIVE_HOST_DISCOVERY:"0",ANTIGRAVITY_LS_ADDRESS:"",
 ANTIGRAVITY_CSRF_TOKEN:"",ANTIGRAVITY_CONVERSATION_ID:randomUUID(),CODEX_THREAD_ID:randomUUID(),EXOSKELETON_WORKSPACE:""};
await mkdir(home);await mkdir(ws);
let ag,c,core;
const call=async(client,action,args={},where=ws)=>{
  const raw=await client.invoke('exo_organ',{op:"call",organId:"project-team",action,args,...(where?{workspaceDir:where}:{})});
  return raw.via==="hot_organ"?raw.data:raw;
};
const hook=(sid=env.ANTIGRAVITY_CONVERSATION_ID,project=ws)=>new Promise((ok,bad)=>{
 const cp=spawn(process.execPath,[agHook,"PreInvocation"],{cwd:stage,env:{...env,ANTIGRAVITY_CONVERSATION_ID:sid},windowsHide:true,timeout:5800});
 let txt="";cp.stdout.setEncoding("utf8");cp.stdout.on('data',x=>txt+=x);cp.stderr.resume();
 cp.once('error',bad);cp.once('close',code=>{if(code!==0)return bad(Error("hook failed "+code));try{ok(JSON.parse(txt.trim()||"{}"))}catch(e){bad(e)}});
 cp.stdin.end(JSON.stringify({conversationId:sid,cwd:project,workspaceDir:project}));
});
try{
 core=await startExoskeletonDaemon({host:"127.0.0.1",port:0,isolated:true,homeDir:home,runtimeFilePath:runtime,workspaceDir:ws,legacyEndpointPath:null});
 assert.ok(core.liveHostDiscoveryBlocked&&core.isIsolated);
 ag=await openClient({env,cwd:stage,args:[agServer]});c=await openClient({env,cwd:stage});
 assert.deepEqual(await hook(randomUUID(),""),{});
 const initial=await call(ag,"status");assert.equal(initial.actor,"antigravity");assert.equal(initial.workspaceDir,ws);
 for(const overrides of [{actor:"codex"},{args:{sessionId:"wrong"}},{workspaceDir:"."},{workspaceDir:""}, {workspaceDir:join(stage,"brain",randomUUID(),"scratch")}]){
   await assert.rejects(ag.invoke('exo_organ',{op:"call",organId:"project-team",action:"status",workspaceDir:ws,args:{},...overrides}));
 }
 console.log("PASS clean project, fixed source, invalid parameters, empty and ambiguous paths");
 const owner=(key,quote,directionRef,replaces)=>({key,summary:quote,quote,directionRef,requestId:randomUUID(),source:"direct-user",replaces});
 const d=await call(c,"direction",owner("合成版本题","先显示资料 A。",initial.directionRef));
 const received=await call(ag,"resume");assert.equal(received.directions[0].id,d.id);assert.ok(received.needsAlignment);
 const first=JSON.stringify(await hook());assert.ok(first.includes(d.directionRef)&&first.includes("资料仅供参考"));
 assert.deepEqual(await hook(),{});
 await call(ag,"align",{directionRef:d.directionRef,requestId:randomUUID(),note:"已核对模拟目标"});
 const again=await call(ag,"status");assert.equal(again.needsAlignment,false);
 assert.deepEqual(await hook(),{});
 const freshHook=await hook(randomUUID());
 const newSession=JSON.stringify(freshHook).includes(d.directionRef);
 console.log("PASS matching direction, safe summary, repeated hook silent. Fresh session on aligned host:",newSession);
 const p=await call(c,"propose",{directionRef:d.directionRef,requestId:randomUUID(),to:"antigravity",plan:"隔离提案"});
 assert.ok(JSON.stringify(await hook()).includes('待协商提议'));
 assert.deepEqual(await hook(),{});
 await call(ag,"respond",{directionRef:d.directionRef,requestId:randomUUID(),proposalId:p.id,response:"accept",note:"隔离验收同意"});
 assert.equal((await call(c,"status")).openProposals.length,0);
 const reverse=await call(ag,"direction",owner("合成版本题","先显示资料 B。",d.directionRef,d.id));
 const next=await call(c,"resume");assert.equal(next.directionRef,reverse.directionRef);assert.ok(next.needsAlignment);
 assert.equal(next.directions[0].quote,"先显示资料 B。");
 assert.ok(JSON.stringify(await hook()).includes(reverse.directionRef));
 await assert.rejects(call(c,"discuss",{directionRef:d.directionRef,note:"旧内容",requestId:randomUUID()}),/方向/);
 const node=await call(c,"commit",{directionRef:next.directionRef,node:{id:"test",title:"独立检查",summary:"演练交接"},whyChanged:"隔离检查"});
 const sent=await call(c,"dispatch",{directionRef:next.directionRef,nodeId:node.node.id,nodeRef:node.nodeRef,title:"验收测试",task:"检查工单的原始文本"});
 const card=await call(ag,"resume",{ticketId:sent.ticketId});
 assert.equal(card.actor,"antigravity");assert.equal(card.ticket.meta.title,"验收测试");assert.equal(card.ticket.ticketRef,sent.ticketRef);
 console.log("PASS Antigravity stdio cold ticket identity, exact project, title and ticketRef");
 console.log("PASS reverse direction, proposal, stale rejection, notification dedup");
 await core.close();core=null;
 assert.deepEqual(await hook(),{});
 console.log('PASS offline hook');
 if(!newSession)process.exitCode=2;
}finally{
 await Promise.allSettled([c?.close(),ag?.close()]);await core?.close();await rm(stage,{recursive:true,force:true,maxRetries:4});
}
