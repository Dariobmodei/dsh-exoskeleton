import {spawn} from "node:child_process";
import {isAbsolute, join} from "node:path";
import {lstat, mkdtemp, realpath, rmdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {must,createReader,preface} from "./assist-protocol.mjs";

const allowEnv=/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|USERNAME|HOMEDRIVE|HOMEPATH|PROGRAMFILES(\(X86\))?|PROGRAMDATA|APPDATA|LOCALAPPDATA|HOME|LANG|ALLUSERSPROFILE|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|NO_COLOR|HTTPS?_PROXY|NO_PROXY|SYSTEMDRIVE)$/i;
const safeEnv=()=>Object.fromEntries(Object.keys(process.env).filter(k=>allowEnv.test(k)).map(k=>[k,process.env[k]]));
async function installed() {
  const app=process.env.LOCALAPPDATA;
  must(process.platform==="win32" && !!app && isAbsolute(app) && !process.env.VITEST &&
    !process.env.NODE_TEST_CONTEXT && process.env.NODE_ENV!=="test","只允许在本机正式客户端使用此入口。");
  const file=join(app,"agy","bin","agy.exe");
  const stat=await lstat(file).catch(()=>null);
  must(stat?.isFile() && !stat.isSymbolicLink() && (await realpath(file)).toLowerCase()===file.toLowerCase(),
    "未找到本机正式反重力客户端。");
  return file;
}

// Never use a shell. Keep metadata, tool steps, host diagnostics and private
// context out of the receipt, including when a child exits unexpectedly.
export function invoke(exe,args,{env,cwd,timeout,input="",onLine,limit=1024*1024}) {
  return new Promise(resolve=>{
    let text="",failure=null,closed=false,size=0;
    const child=spawn(exe,args,{stdio:["pipe","pipe","ignore"],cwd,env,windowsHide:true,shell:false});
    const stop=error=>{
      if(closed||failure)return;
      failure=error;
      try{child.kill()}catch{}
    };
    const timer=setTimeout(()=>stop("timeout"),timeout);
    child.on("error",()=>stop("host_error"));
    child.stdin.on("error",()=>stop("write_error"));
    const decoder=new TextDecoder("utf-8",{fatal:true});
    child.stdout.on("error",()=>stop("stream_error"));
    child.stdout.on("data",chunk=>{
      if(failure)return;
      size+=chunk.byteLength;
      if(size>limit)return stop("output_limit");
      try { text+=decoder.decode(chunk,{stream:true}) } catch { return stop("stream_error") }
      if(onLine){
        let i;
        while((i=text.indexOf("\n"))>=0){
          const line=text.slice(0,i).replace(/\r$/,"");
          text=text.slice(i+1);
          if(!onLine(line))return stop("unexpected_stream");
        }
      }
    });
    child.on("close",exit=>{
      closed=true;
      clearTimeout(timer);
      if(!failure)try { text+=decoder.decode() } catch { failure="stream_error" }
      if(onLine&&text&&!failure&&!onLine(text))failure="unexpected_stream";
      resolve({exit,failure,...(!onLine&&!failure&&exit===0?{text}:{})});
    });
    child.stdin.end(input);
  });
}

async function isolated(use) {
  const cwd=await mkdtemp(join(tmpdir(),"exo-one-question-"));
  try { return await use(cwd) } finally {
    // Never recurse into a directory populated by another program.
    await rmdir(cwd).catch(()=>{});
  }
}
// Dependencies are supplied only by the local caller. The CLI never accepts
// executable paths, environment overrides or substitutions in its JSON input.
export function createTextHost({locate=installed,run=invoke}={}) {
  async function models() {
    const exe=await locate();
    const r=await isolated(cwd=>run(exe,["models"],{env:safeEnv(),cwd,timeout:20000}));
    must(r.exit===0 && !r.failure && r.text,"未核对本机正式模型目录，未启动试做。");
    return r.text;
  }
  async function ask({model,effort,question}) {
    const exe=await locate(), reader=createReader({model,effort});
    const args=["--input-format","stream-json","--output-format","stream-json",
      "--disable-slash-commands","--model",model,"--effort",effort,
      "--mode","plan","--sandbox","--print-timeout","120s"];
    const input=JSON.stringify({event:"user",message:{content:preface+question}})+"\n";
    const r=await isolated(cwd=>run(exe,args,{env:safeEnv(),cwd,timeout:139000,input,onLine:reader.consume}));
    return reader.finish(r.exit,r.failure==="unexpected_stream"?undefined:r.failure);
  }
  return {models,ask};
}
export const {models,ask}=createTextHost();
