// Local fixtures only. No real session, mobile pairing or network.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMaterialStore, materialLimits as L } from "./session-material.mjs";
const {test}=process.env.VITEST?await import("vitest"):await import("node:test");
const pixel=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
const hash=b=>createHash("sha256").update(b).digest("hex");
const meta=(b,slot=0,name="一像素.png",mimeType="image/png")=>({name,mimeType,slot,sha256:hash(b),size:b.length});
const inline=(b=pixel)=>({name:"小图.png",mimeType:"image/png",dataB64:b.toString("base64")});
const pdf=n=>{const b=Buffer.alloc(n,32);b.write("%PDF-1.7\n");b.write("\n%%EOF",n-6);return b;};
const target=ws=>({hostId:"dsh",sessionId:"session-A",workspaceDir:ws,requestId:randomUUID()});
const part=(t,m,b,offset=0,limit=L.chunk)=>({...t,...m,offset,action:"chunk",dataB64:b.subarray(offset,offset+limit).toString("base64")});
const scenario=(label,run)=>test(label,async()=>{
  const home=mkdtempSync(join(tmpdir(),"exo-material-"));
  let now=Date.now();
  const open=()=>createMaterialStore({exoHome:home,nowFn:()=>now});
  try{await run({open,home,ws:join(home,"project"),s:open(),phone:"http:sandbox-a",advance:ms=>{now+=ms;}})}
  finally{rmSync(home,{recursive:true,force:true,maxRetries:3});}
});
scenario("同一桌面请求绑定收件端和项目，重启后也不换人、换稿或改变顺序",({s,open,ws,home})=>{
  const t=target(ws), a=inline(),b={name:"文稿.md",content:"合成文稿"};
  const req={...t,attachments:[a,b],text:"本次材料"};
  const first=s.prepare(req,"desktop");
  assert.deepEqual(first.receipt,{attachmentsAccepted:true,acceptedAttachmentCount:2,readConfirmed:false});
  assert.deepEqual(open().prepare(req,"desktop"),first);
  for(const patch of [{hostId:"codex"},{sessionId:"session-B"},{workspaceDir:home},{text:"改稿"},
    {attachments:[b,a]},{attachments:[a]},{attachments:[a,{...b,content:"更换"}]}])
    assert.throws(()=>open().prepare({...req,...patch},"desktop"));
});
scenario("HTTP 上传绑定已验证身份和独立批次，逐片重试、断点续传、重启和最终回执一致",({s,open,ws,phone,home})=>{
  const t={...target(ws),uploadId:randomUUID()},m=meta(pixel),first=part(t,m,pixel,0,23),last=part(t,m,pixel,23);
  const done={...t,deviceId:phone,text:"说明",attachments:[m]};
  for(const bad of [undefined,t.requestId,123,"", "invalid"]) assert.throws(()=>s.chunk({...first,uploadId:bad},phone));
  assert.throws(()=>s.chunk(first));assert.throws(()=>s.chunk({...first,deviceId:phone},phone));
  assert.throws(()=>s.chunk(last,phone));
  const r=s.chunk(first,phone);
  assert.equal(r.nextOffset,23);assert.equal(r.complete,false);assert.equal(r.uploadId,t.uploadId);
  assert.deepEqual(open().chunk(first,phone),r);
  assert.throws(()=>s.chunk({...first,dataB64:Buffer.alloc(23).toString("base64")},phone));
  assert.throws(()=>s.prepare(done));
  assert.throws(()=>s.chunk(last,"http:sandbox-b"));
  assert.throws(()=>s.chunk({...last,offset:22},phone));
  for(const patch of [{sessionId:"session-B"},{workspaceDir:home},{hostId:"antigravity"},{uploadId:randomUUID()}])
    assert.throws(()=>s.chunk({...first,...patch},phone));
  // A terminal transfer error must leave the last confirmed offset usable.
  assert.throws(()=>s.chunk({...last,dataB64:Buffer.alloc(pixel.length-23).toString("base64")},phone));
  assert.equal(open().chunk(last,phone).complete,true);
  assert.equal(s.chunk(last,phone).nextOffset,pixel.length);
  for(const patch of [{deviceId:"http:sandbox-b"},{deviceId:undefined},{sessionId:"session-B"},
    {workspaceDir:home},{hostId:"codex"},{uploadId:randomUUID()},{uploadId:undefined},{attachments:[{...m,name:"改名.png"}]}])
    assert.throws(()=>open().prepare({...done,...patch}));
  const ready=s.prepare(done);
  assert.deepEqual(open().prepare(done),ready);
  assert.deepEqual(ready.receipt,{uploadId:t.uploadId,attachmentsAccepted:true,acceptedAttachmentCount:1,readConfirmed:false});
  assert.deepEqual(readFileSync(ready.saved[0].savedPath),pixel);
  assert.throws(()=>s.chunk(part(t,meta(pixel,1),pixel),phone));
  assert.doesNotMatch(ready.message,new RegExp(t.uploadId+"|"+phone));
});
scenario("八份与十万字边界，类型混淆、假图、损坏及混合清单均拒绝",({s,ws})=>{
  const send=attachments=>s.prepare({...target(ws),attachments},"desktop");
  const one={name:"稿件.txt",content:"字".repeat(100000)};
  assert.equal(send([one]).saved[0].bytes,300000);
  const eight=Array.from({length:8},()=>inline());
  assert.equal(send(eight).receipt.acceptedAttachmentCount,8);
  for(const list of [[],[...eight,inline()],[one,{name:"多.txt",content:"字"}],[{...one,content:"\0"}],
    [inline(),inline(Buffer.from("fake-png-bytes-stage2"))],[inline(pixel.subarray(0,-1))],
    [{...inline(),size:pixel.length-1}],[{...inline(),name:"../bad.png"}],[{...inline(),path:"secret"}],
    [{...inline(),mimeType:"image/jpeg"}],[{...inline(),content:"字"}],[{...inline(),dataBase64:"fake"}],
    [{...one,content:"甲",text:"乙"}],[{...one,content:undefined,dataB64:"/w=="}],[inline(),meta(pixel,1)]])
    assert.throws(()=>send(list));
});
scenario("单片 256 KiB、单文件 8 MiB、整批 12 MiB，完整合并后逐字节回读",({s,ws,phone})=>{
  const t={...target(ws),uploadId:randomUUID()}, files=[pdf(L.binary),pdf(L.total-L.binary)];
  const items=files.map((f,i)=>meta(f,i,"稿件"+i+".pdf","application/pdf"));
  assert.throws(()=>s.chunk({...part(t,items[0],files[0]),size:L.binary+1},phone));
  assert.throws(()=>s.chunk(part(t,items[0],files[0],0,L.chunk+1),phone));
  for(const [i,f] of files.entries())for(let p=0;p<f.length;p+=L.chunk){
    const r=s.chunk(part(t,items[i],f,p),phone);
    assert.equal(r.nextOffset,p+L.chunk);assert.equal(r.complete,r.nextOffset===f.length);
  }
  assert.throws(()=>s.chunk(part(t,meta(pixel,2),pixel),phone));
  const prepare=attachments=>s.prepare({...t,deviceId:phone,attachments});
  assert.throws(()=>prepare(items.slice(0,1)));assert.throws(()=>prepare([...items].reverse()));
  const ready=prepare(items);
  assert.equal(ready.receipt.readConfirmed,false);
  ready.saved.forEach((item,i)=>assert.ok(readFileSync(item.savedPath).equals(files[i])));
});
scenario("过期分片不再可提交，已经交给会话的成品保留",({s,ws,phone,advance})=>{
  const start=()=>{
    const t={...target(ws),uploadId:randomUUID()},m=meta(pixel);
    s.chunk(part(t,m,pixel),phone);
    return {...t,deviceId:phone,attachments:[m]};
  };
  const old=start(),current=start(),sent=s.prepare(current);
  advance(26*3600*1000);
  assert.throws(()=>s.prepare(old));assert.deepEqual(s.prepare(current),sent);
  assert.deepEqual(readFileSync(sent.saved[0].savedPath),pixel);
});
