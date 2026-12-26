#!/usr/bin/env node
// Explicit local selections only. This module is not a daemon endpoint.
// A source receipt does not give a remote caller access to the selected root.
import {createHash} from "node:crypto";
import {lstat,open,realpath} from "node:fs/promises";
import {basename,isAbsolute,join,parse,relative,resolve} from "node:path";
import {fileURLToPath} from "node:url";
const schema="exo.source-set.v1";
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const exact=(o,fields)=>check(o&&typeof o==="object"&&!Array.isArray(o)&&
  Object.keys(o).length===fields.length&&fields.every(k=>Object.hasOwn(o,k)),"参数或清单字段不符合格式。");
const digest=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const ordered=(a,b)=>a<b?-1:a>b?1:0;
// Reject invisible direction/format controls and malformed scalar values. The
// bytes of a selected file are opaque and may use any encoding.
const hiddenText=value=>/[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\uFFFD]/u.test(value);
const validName=value=>typeof value==="string"&&value.length>0&&value.length<=460&&
  value.normalize("NFC")===value&&!hiddenText(value)&&!/[<>:"\\|?*]/u.test(value)&&
  value.split("/").every(c=>c&&c.trim()===c&&!c.startsWith(".")&&!c.endsWith(".")&&
    !/^(?:CON|AUX|NUL|PRN|COM\d|LPT\d)(?:\.|$)/i.test(c)&&
    !/^(?:node_modules|secrets?|credentials?|id_rsa|local\.properties|gradle\.properties|key\.properties)(?:\.|$)/i.test(c))&&
  /\.(?:m?ts|tsx|jsx?|mjs|cjs|java|aidl|gradle|kt[s]?|xml|html?|css|md|txt|py|json|cs|cc|c|h|cpp|rs|go|dart|swift|png|svg|webp|apk)$/i.test(value);
function selection(values) {
  check(Array.isArray(values)&&values.length>=1&&values.length<=512&&values.every(validName)&&
    new Set(values.map(v=>v.toLowerCase())).size===values.length,
    "请选择 1 至 512 个互异的普通工程文件，使用相对路径和正斜杠，禁止隐藏目录或绕出根目录。");
  return [...values].sort(ordered);
}
const same=(a,b)=>relative(a,b)==="";
const sameFile=(a,b)=>["ino","dev","size","mtimeNs","ctimeNs","nlink","mode"].every(k=>a[k]===b[k]);
const stat=file=>lstat(file,{bigint:true});
async function folder(value) {
  check(typeof value==="string"&&isAbsolute(value)&&!hiddenText(value)&&!basename(resolve(value)).startsWith(".")&&!/^[\\/]{2}/.test(value)&&
    (process.platform!=="win32"||/^[A-Za-z]:[\\/][^:]+$/.test(value))&&
    !value.split(/[\\/]/).some(v=>v===".."||/^(?:\.ssh|\.codex|\.git|\.exoskeleton|\.aws|\.workbench|\.gnupg)$/i.test(v)),
    "只接受明确指定的本机普通工程目录。");
  const path=resolve(value),info=await stat(path);
  check(path!==parse(path).root&&info.isDirectory()&&!info.isSymbolicLink()&&same(path,await realpath(path)),
    "请核对工程目录，不能选择链接或磁盘根。");
  return path;
}
async function checked(root,file) {
  let path=root,info;
  const parts=file.split("/");
  for(let i=0;i<parts.length;i++){
    path=join(path,parts[i]);
    info=await stat(path);
    check(!info.isSymbolicLink()&&(i<parts.length-1?info.isDirectory():
      info.isFile()&&info.nlink===1n&&info.size<=128n*1024n*1024n),"请选择普通文件，大小不超过 128 MiB。");
  }
  check(same(await realpath(path),path),"所选文件已移动。");
  return {path,info};
}
async function fingerprint(root,file) {
  const {path,info}=await checked(root,file);
  const fd=await open(path,"r");
  const hash=createHash("sha256");
  try{
    check(sameFile(info,await fd.stat({bigint:true})),"文件已变化。");
    const chunk=Buffer.alloc(64*1024);
    let pos=0;
    while(pos<Number(info.size)){
      const {bytesRead}=await fd.read(chunk,0,Math.min(chunk.length,Number(info.size)-pos),pos);
      check(bytesRead>0,"读取未完成。");
      hash.update(chunk.subarray(0,bytesRead));pos+=bytesRead;
    }
    check(sameFile(info,await fd.stat({bigint:true})),"文件已变化。");
  }finally{await fd.close()}
  return {path:file,size:Number(info.size),sha256:hash.digest("hex"),info};
}
function verifyDocument(doc) {
  exact(doc,["schema","version","files","sha256"]);
  check(doc.schema===schema&&Array.isArray(doc.files),"请使用当前版本生成的完整清单。");
  const paths=selection(doc.files.map(row=>row?.path));
  const rows=doc.files.map((r,i)=>{
    exact(r,["path","size","sha256"]);
    check(paths[i]===r.path&&Number.isSafeInteger(r.size)&&r.size>=0&&r.size<=128*1024*1024&&
      typeof r.sha256==="string"&&/^[a-f0-9]{64}$/.test(r.sha256),"清单条目无效。");
    return {path:r.path,size:r.size,sha256:r.sha256};
  });
  check(doc.sha256===digest([schema,doc.version,rows]),"清单内容与摘要不符，请先回读工单原件。");
  return paths;
}
export async function sources(action,input){
  check(action==="freeze"||action==="verify","请使用 freeze 或 verify。");
  const verifying=action==="verify";
  exact(input,verifying?["root","receipt"]:["root","version","files"]);
  const version=verifying?input.receipt?.version:input.version;
  check(typeof version==="string"&&/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(version),"请输入明确的版本号。");
  const files=verifying?verifyDocument(input.receipt):selection(input.files);
  const root=await folder(input.root),rows=[];
  for(const file of files){
    try{rows.push(await fingerprint(root,file))}
    catch(e){rows.push({path:file,state:e.code==="ENOENT"?"missing":"unreadable"})}
  }
  for(const row of rows){
    if(!row.info)continue;
    try{
      if(!sameFile(row.info,(await checked(root,row.path)).info))row.state="unstable";
    }catch{row.state="unstable"}
    delete row.info;
  }
  if(!verifying){
    check(!rows.some(row=>row.state),"存在缺失、读取期间发生改变或不符合范围的文件，未冻结。");
    return {schema,version,files:rows,sha256:digest([schema,version,rows])};
  }
  const results=rows.map((row,i)=>{
    const source=input.receipt.files[i];
    return {path:row.path,state:row.state||(source.size===row.size&&source.sha256===row.sha256?"matched":"changed")};
  });
  const matched=results.filter(r=>r.state==="matched").length;
  return {version,ok:matched===files.length,checked:files.length,matched,results,sha256:input.receipt.sha256,
    note:"只核对清单所列文件的本次读数。请另核对工单来源、完整性、方向和独立验收。"};
}
async function main(){
  const action=process.argv[2];
  if(!action||action==="--help")return {freeze:["root","version","files"],verify:["root","receipt"],
    help:"在本机将 UTF-8 JSON 对象传入标准输入。freeze 输出按相对路径排序的清单，将其登记在工单的 deliverables。verify 的 receipt 填入该清单对象，root 为要比对的本机工程。返回码 0 全部相同，2 存在差异，1 未完成。"};
  check(process.argv.length===3,"命令行只接受动作名。");
  let text="";
  const utf8=new TextDecoder("utf-8",{fatal:true});
  let input;
  try{
    for await(const chunk of process.stdin){
      text+=utf8.decode(chunk,{stream:true});
      check(text.length<=1048576,"输入过长。");
    }
    input=JSON.parse(text+utf8.decode());
  }catch(error){
    if(error?.message==="输入过长。") throw error;
    throw Error("请输入有效的 UTF-8 JSON。");
  }
  return sources(action,input);
}
if(process.argv[1]&&same(resolve(process.argv[1]),fileURLToPath(import.meta.url))){
  try {const result=await main();console.log(JSON.stringify(result));if(result.ok===false)process.exitCode=2}
  catch(e){console.error(e.code?"本机文件不可用，未完成核对。":e.message);process.exitCode=1}
}
