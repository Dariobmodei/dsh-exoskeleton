import {spawn, spawnSync} from "node:child_process";
import {tmpdir} from 'node:os';
import {mkdtempSync, mkdirSync, writeFileSync,readFileSync,realpathSync} from "node:fs";
import {rm} from "node:fs/promises";
import {setTimeout as wait} from "node:timers/promises";
import {resolve,join,dirname} from "node:path";
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
// Use a disposable home. This probe never starts a model turn or grants hook trust.
const codex=process.argv[2], mode=process.argv[3]||"direct";
if (!codex || !["plugin","direct","combined"].includes(mode)) throw Error("Usage: node scripts/verify-codex-plugin.mjs <codex.exe path> [direct|plugin|combined] [package root]");
const parent=realpathSync(tmpdir());
const dir=mkdtempSync(join(parent,'客户端 验证-'));
try {
const repo=resolve(process.argv[4]||fileURLToPath(new URL("../",import.meta.url)));
const isNew=mode==="plugin"||mode==="combined";
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|pathext|programfiles.*|systemroot|comspec|temp|tmp|windir|systemdrive|os|processor_architecture|number_of_processors)$/i.test(k)));
for(const name of ['CODEX_HOME','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','EXOSKELETON_HOME']){
 env[name]=join(dir,name);mkdirSync(env[name],{recursive:true});
}
env.USERPROFILE=env.HOME;
env.EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY="1";
env.EXOSKELETON_ALLOW_LIVE_HOST_DISCOVERY="0";
env.EXOSKELETON_RUNTIME_FILE=join(env.EXOSKELETON_HOME,"runtime.json");
env.EXOSKELETON_WORKSPACE=dir;
env.EXOSKELETON_NO_AUTO_START="1";
env.CODEX_DISABLE_NONESSENTIAL_TRAFFIC="1";
env.NO_PROXY="127.0.0.1,localhost,::1";
env.HTTPS_PROXY=env.HTTP_PROXY=env.ALL_PROXY="http://127.0.0.1:1";
const config=join(env.CODEX_HOME,'config.toml');
writeFileSync(config,'[analytics]\nenabled = false\n[features]\napps = false\n');
const replace = s=>s.replaceAll(dir,"<work>").slice(0,620);
function cli(...args){
 const r=spawnSync(codex,args,{encoding:"utf8",cwd:dir,windowsHide:true,env,timeout:30000});
 console.log(args.slice(0,3).join(' '),r.status,replace((r.stdout||'')+(r.stderr||'')));
 if(r.status!==0)throw Error("CLI exited "+(r.error?.message||r.status));
}
cli('--version');
// Probe before any registration. Never retry a possibly mutating operation
// with another shell merely because that operation failed.
const shellOptions={encoding:"utf8",cwd:dir,windowsHide:true,env,timeout:25000};
const flags=["-NoProfile","-NonInteractive"];
const candidates=process.platform==="win32" ? ["pwsh.exe","powershell.exe"] : ["pwsh"];
const shell=candidates.find(bin=>{
 const probe=spawnSync(bin,[...flags,"-Command","$PSVersionTable.PSVersion.ToString()"],shellOptions);
 if(probe.status!==0 || !/^(5\.1\.|[6-9]\.|[1-9]\d+\.)/.test(probe.stdout?.trim())) return false;
 console.log("PowerShell "+probe.stdout.trim());
 return true;
});
if(!shell)throw Error("No usable PowerShell. Install PowerShell 7 or use Windows PowerShell 5.1.");
function register(...extra){
 const script=resolve(repo,"shells/codex/Register.ps1");
 const r=spawnSync(shell,[...flags,"-File",script,"-CodexPath",codex,...extra],shellOptions);
 if(r.status!==0)throw Error(replace(r.stderr||r.error?.message||"registration failed"));
}
if(mode!=="plugin"){
 register();
 const before=readFileSync(config,'utf8');
 register();
 if(before!==readFileSync(config,'utf8'))throw Error("register not idempotent");
 console.log("registration stable");
}
if(isNew) {
 cli('plugin','marketplace','add',repo);
 cli('plugin','add','exoskeleton-codex@exoskeleton-local');
 register("-CheckOnly");
 console.log("plugin entry verified");
}
const child=spawn(codex,["app-server","--listen","stdio://"],{env,cwd:dir,windowsHide:true,stdio:['pipe','pipe','pipe']});
let err="";child.stderr.setEncoding("utf8");child.stderr.on("data",s=>{err+=s});
const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
let id=0;
const pending=new Map();
lines.on("line",line=>{try{const r=JSON.parse(line); if(pending.has(r.id)){pending.get(r.id)(r);pending.delete(r.id);}}catch{}})
const send=x=>child.stdin.write(JSON.stringify(x)+"\n");
async function request(method,params){
 return new Promise((ok,bad)=>{const n=++id;const clock=setTimeout(()=>bad(Error('timeout '+method)),26000);
 pending.set(n,r=>{clearTimeout(clock);r.error?bad(Error(r.error.message)):ok(r.result)});send({id:n,method,params});});
}
try{
 const init=await request('initialize',{clientInfo:{name:"exo_probe",version:"0.9.0"},capabilities:{experimentalApi:true}});
 send({method:'initialized'});
 const status=await request("mcpServerStatus/list",{detail:"full"});
 const names=status.data.map(t=>t.name);
 console.log("mcp",names.filter(n=>n.includes("exo")));
 if(names.filter(n=>n.includes("exo_codex")).length!==1)throw Error("conflicting entries");
 const s=status.data.find(t=>t.name.includes('exo_codex'));
 if(!s)throw Error("mcp registration not discovered");
 const tools=Object.keys(s.tools||{});
 console.log("tools:",tools);
 const missingTools = ["exo_state","exo_organ","exo_open","exo_open_status","exo_send","exo_receipt","exo_inbox","exo_assist"]
   .filter(name=>!tools.includes(name));
 const actions = s.tools.exo_organ?.inputSchema?.properties?.action?.enum || [];
 const missingActions = ["assist_check","request_status","direction","claim","reply","send","wake","review","room_history","room_context","room_send",
   "room_ack","report_devices","report","report_status","report_cancel","artifact_track","artifact_check","artifact_write",
   "seat_plan","seat_send","seat_receipt"].filter(name=>!actions.includes(name));
 const wakes = s.tools.exo_send?.inputSchema?.properties?.wake?.enum;
 const views=s.tools.exo_state?.inputSchema?.properties;
 if (!views?.view?.enum?.includes("catchup") || views?.projectKey?.type!=="string")
   throw Error("project-team 0.9.0 catchup view missing");
 const assist=s.tools.exo_assist?.inputSchema?.properties;
 if (!["plan","status","start"].every(a=>assist?.action?.enum?.includes(a)) ||
     assist?.confirm?.enum?.length!==1 || assist.confirm.enum[0]!=="one_text_turn")
   throw Error("project-team 0.9.0 assist schema incomplete");
 if(missingTools.length || missingActions.length || wakes?.length!==1 || wakes[0]!=="existing")
   throw Error("project-team 0.9.0 tool surface missing "+[...missingTools,...missingActions].join(","));
 console.log("0.9.0 actions discovered",actions.length);
 if(isNew){
 const h=await request("hooks/list",{cwds:[dir]});
 const sk=await request("skills/list",{cwds:[dir],forceReload:true});
 const hooks=h.data.flatMap(x=>x.hooks).filter(x=>JSON.stringify(x).includes('exoskeleton-codex')).map(x=>[x.eventName,x.enabled,x.trustStatus,x.source]);
 const skills=sk.data.flatMap(x=>x.skills).filter(x=>JSON.stringify(x).includes("exoskeleton-team")).map(x=>[x.name,x.enabled]);
 console.log('detected '+JSON.stringify({hooks,skills,hookErrors:h.data.reduce((n,x)=>n+x.errors.length,0)}));
 if(hooks.length!==2) console.log("Hook discovery differs on this client");
 if(skills.length!==1||hooks.length>2)throw Error("unexpected skill or duplicate hooks");
 if(hooks.length!==2||hooks.some(h=>!["trusted","managed"].includes(h[2])))console.log("NOTICE optional reminders not verified active");
 }
 console.log("VERIFIED",mode);
}catch(e){console.log("FAIL",replace(e.message),replace(err.slice(-500)));process.exitCode=1}
finally{
 const stopped=new Promise(done=>child.exitCode!=null||child.signalCode?done():child.once("exit",done));
 child.stdin.end();
 const t=setTimeout(()=>{if(child.exitCode===null)child.kill()},3000);
 await stopped;clearTimeout(t);lines.close();child.stdout.destroy();child.stderr.destroy();child.stdin.destroy();
 if(process.exitCode!==1)process.exitCode=0;
}
} finally {
  // On Windows the native app server may still hold its cwd just after exit.
  await wait(450);
  if(dirname(dir)!==parent || realpathSync(dir)!==dir)throw Error("Unexpected test directory");
  await rm(dir, {recursive:true, force:true, maxRetries:8,retryDelay:220});
}
