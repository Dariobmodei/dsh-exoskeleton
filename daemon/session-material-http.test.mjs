// Only a disposable daemon and synthetic local RPC server. No real devices or hosts.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decryptE2eeEnvelope, encryptE2eeEnvelope } from "./remote-tunnel.mjs";
import { startExoskeletonDaemon } from "./server.mjs";
const {test}=process.env.VITEST?await import("vitest"):await import("node:test");
const digest=data=>createHash("sha256").update(data).digest("hex");
const pixel=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");

async function run() {
  const root=await mkdtemp(join(tmpdir(),"exo-d18-http-"));
  const ws=join(root,"甲"),other=join(root,"乙"),home=join(root,"home");
  const received=[];
  let core,server,wrong=false;
  try {
    await Promise.all([ws,other,home].map(p=>mkdir(p)));
    server=createServer(async(req,res)=>{
      const finish=data=>{res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify(data));};
      if(req.method==="GET"&&req.url==="/list")return finish({ok:true,sessions:[
        {id:"selected",title:"合成项目",workspaceDir:ws},{id:"second",title:"第二会话",workspaceDir:ws}]});
      if(req.method==="POST"&&req.url==="/send"){
        let raw="";req.setEncoding("utf8");for await(const bytes of req)raw+=bytes;
        const body=JSON.parse(raw);received.push(body);
        await new Promise(r=>setTimeout(r,60));
        return finish({ok:true,sessionId:wrong?"second":body.sessionId,reply:"合成回信"});
      }
      res.writeHead(404);res.end();
    });
    await new Promise(r=>server.listen(0,"127.0.0.1",r));
    const base="http://127.0.0.1:"+server.address().port;
    core=await startExoskeletonDaemon({host:"127.0.0.1",port:0,isolated:true,homeDir:home,workspaceDir:ws,
      runtimeFilePath:join(home,"runtime.json"),legacyEndpointPath:null,discoveryPort:null,
      allowLiveHostDiscovery:false,disableHostProcessDiscovery:true,findCloudflaredFn:()=>null,frpOptions:{findFrpcFn:()=>""}});
    assert.ok(core.isIsolated&&core.liveHostDiscoveryBlocked);
    assert.equal(new URL(core.origin).hostname,"127.0.0.1");
    const post=(path,obj,headers={})=>fetch(core.origin+path,{method:"POST",headers:{"content-type":"application/json",...headers},
      redirect:"error",body:JSON.stringify(obj)});
    assert.equal((await post(new URL(core.apiBase + "/shell/register").pathname,{hostId:"dsh",hostName:"模拟收件",callbackUrl:base,
      provides:[{id:"session.list",mode:"rpc",endpoint:base+"/list"},{id:"session.sendMessage",mode:"rpc",endpoint:base+"/send"}]})).status,200);
    const local=await (await fetch(core.origin+"/api/workbench-v2/mobile/pair-uri")).json();
    const options={keyId:local.keyId,keyBuf:Buffer.from(local.e2eeKey,"base64")};
    const auth={authorization:"Bearer "+local.token};
    const mobile=async (name,body)=>{
      const env=encryptE2eeEnvelope({...options,ts:Date.now(),nonce:randomUUID(),
        plaintextObj:{path:"/api/exoskeleton/mobile/"+name,method:name.startsWith("sessions?")?"GET":"POST",body}});
      const res=await post("/api/exoskeleton/v1/e2ee",env,{...auth,"x-exo-enc":"aes-256-gcm-v1","x-exo-key-id":options.keyId});
      assert.equal(res.status,200);
      return decryptE2eeEnvelope({...options,isResponse:true,envelope:await res.json()});
    };
    const file=(b,slot,name,mimeType)=>({slot,name,mimeType,sha256:digest(b),size:b.length});
    const text=Buffer.from("字".repeat(100000)),files=[pixel,text];
    const items=[file(pixel,0,"图.png","image/png"),file(text,1,"说明.md","text/markdown")];
    const requestId=randomUUID(),uploadId=randomUUID();
    const target={hostId:"dsh",sessionId:"selected",workspaceDir:ws,requestId,uploadId};
    const part=(slot,offset=0)=>({...target,...items[slot],action:"chunk",offset,
      dataB64:files[slot].subarray(offset,offset+262144).toString("base64")});
    const first=part(0),last=part(1,262144);
    const finish={...target,hostId:undefined,targetHostId:"dsh",mode:"existing",action:"send",
      idempotencyKey:requestId,text:"核对图和说明",attachments:items};
    const reject=async(name,body)=>{
      const r=await mobile(name,body);assert.ok(r.status>=400);assert.equal(r.data?.ok,false);
      assert.equal(r.data?.attachmentsAccepted,undefined);
    };
    // A local browser and ordinary HTTP are not the paired, authenticated envelope.
    assert.equal((await post("/api/exoskeleton/mobile/material",first,auth)).status,403);
    assert.equal((await post("/api/exoskeleton/mobile/chat",finish,auth)).status,400);
    for(const change of [{uploadId:undefined},{uploadId:requestId},{deviceId:"forged"},{offset:1},{name:"../图.png"}])
      await reject("material",{...first,...change});
    const start=await mobile("material",first);
    assert.equal(start.status,200);assert.equal(start.data.uploadId,uploadId);
    assert.equal(start.data.nextOffset,pixel.length);assert.equal(start.data.complete,true);
    assert.equal(start.data.sha256,items[0].sha256);
    for(const change of [{uploadId:randomUUID()},{sessionId:"second"},{hostId:"codex"},{workspaceDir:other}])
      await reject("material",{...first,...change});
    const mid=await mobile("material",part(1));
    assert.equal(mid.data.nextOffset,262144);assert.equal(mid.data.complete,false);
    await reject("chat",finish);
    assert.deepEqual((await mobile("material",part(1))).data,mid.data);
    assert.equal((await mobile("material",last)).data.nextOffset,files[1].length);
    for(const change of [{uploadId:undefined},{uploadId:randomUUID()},{attachments:[]},{mode:"new"},{queueOnly:true},
      {action:"history"},{targetHostId:"codex"},{sessionId:"second"},{sessionId:"missing"},{workspaceDir:other},
      {targetSessionId:"second"},{idempotencyKey:"other"},{attachments:[items[1],items[0]]},{attachments:[items[0]]}])
      await reject("chat",{...finish,...change});
    assert.equal(received.length,0);
    const [one,two]=await Promise.all([mobile("chat",finish),mobile("chat",finish)]);
    assert.equal(one.status,200,one.data.error);
    assert.equal(two.status,200,two.data.error);
    const receipt=one.data;
    assert.ok(receipt.deliveryId);assert.equal(two.data.deliveryId,receipt.deliveryId);
    assert.equal((await mobile("chat",finish)).data.deliveryId,receipt.deliveryId);
    assert.equal(received.length,1);
    for(const [k,v] of Object.entries({ok:true,hostId:"dsh",sessionId:"selected",workspaceDir:ws,
      requestId,uploadId,attachmentsAccepted:true,acceptedAttachmentCount:2,readConfirmed:false,reply:"合成回信"}))
      assert.equal(receipt[k],v,k);
    assert.equal(receipt.data,undefined);
    assert.equal(received[0].sessionId,"selected");assert.equal(received[0].workspaceDir,ws);
    const paths=received[0].message.split("\n").filter(v=>v.startsWith(join(home,"tape","mobile-attachments")));
    assert.equal(paths.length,2);
    for(const [i,path] of paths.entries())assert.ok((await readFile(path)).equals(files[i]));
    await reject("chat",{...finish,text:"同号换稿"});
    assert.equal(received.length,1);
    const plain=await mobile("chat",{targetHostId:"dsh",sessionId:"selected",workspaceDir:ws,
      requestId:randomUUID(),text:"普通文字",mode:"existing"});
    assert.equal(plain.status,200);assert.equal(plain.data.attachmentsAccepted,undefined);
    assert.equal(received.length,2);
    wrong=true;
    const altered={requestId:randomUUID(),uploadId:randomUUID()};
    assert.equal((await mobile("material",{...first,...altered})).status,200);
    await reject("chat",{...finish,...altered,idempotencyKey:altered.requestId,attachments:[items[0]]});
    assert.equal(received.length,3);
    wrong=false;
    // Two installations share a computer pairing, a request number, a file
    // name and an upload number. Neither may complete or read the other's turn.
    const listing=await mobile("sessions?hostId=dsh");
    assert.equal(listing.data.receiptSupported,true);
    const readBase={targetHostId:"dsh",sessionId:"selected",workspaceDir:ws};
    const history=await mobile("chat",{...readBase,action:"history"});
    assert.equal(history.data.receiptSupported,true);
    const sharedId=randomUUID(),batchId=randomUUID(),scopeA=digest("phone_a"),scopeB=digest("phone_b");
    const data=[Buffer.from("甲机原件"),Buffer.from("乙机原件")];
    const packets=[scopeA,scopeB].map((receiptScope,i)=>{
      const item=file(data[i],0,"样本.md","text/markdown");
      const ids={requestId:sharedId,uploadId:batchId,receiptScope};
      return {
        part:{...target,...item,...ids,action:"chunk",offset:0,dataB64:data[i].toString("base64")},
        send:{...finish,...ids,idempotencyKey:sharedId,attachments:[item]},
        lookup:{...readBase,requestId:sharedId,receiptScope,action:"receipt"},
      };
    });
    const [a,b]=packets;
    assert.equal((await mobile("material",a.part)).status,200);
    await reject("chat",{...a.send,receiptScope:scopeB});
    const secondUpload=await mobile("material",b.part);
    assert.equal(secondUpload.status,200,secondUpload.data.error);
    const [firstTurn,secondTurn]=await Promise.all([mobile("chat",a.send),mobile("chat",b.send)]);
    assert.notEqual(firstTurn.data.deliveryId,secondTurn.data.deliveryId);
    for(const [i,turn] of [firstTurn,secondTurn].entries()){
      assert.equal(turn.status,200,turn.data.error);
      for(const [k,v] of Object.entries({...readBase,targetHostId:undefined,hostId:"dsh",conversationId:"selected",
        requestId:sharedId,receiptSupported:true,completed:true,state:"replied",reply:"合成回信",
        readConfirmed:false,attachmentsAccepted:true,acceptedAttachmentCount:1})) assert.equal(turn.data[k],v,k);
      const result=await mobile("chat",packets[i].lookup);
      assert.equal(result.data.deliveryId,turn.data.deliveryId);
      assert.equal(result.data.reply,turn.data.reply);
      assert.equal(result.data.completed,true);
      const page=await mobile("chat",{...readBase,action:"history",receiptScope:packets[i].send.receiptScope,
        requestIds:[sharedId]});
      assert.equal(page.data.scope,"relay");
      const identified=page.data.messages.filter(m=>m.deliveryId);
      assert.equal(identified.length,1);
      assert.equal(identified[0].role,"user");
      assert.equal(identified[0].deliveryId,turn.data.deliveryId);
      assert.ok(!JSON.stringify(page.data).includes(packets[i].send.receiptScope));
      assert.equal((await mobile("chat",packets[i].send)).data.deliveryId,turn.data.deliveryId);
      assert.ok(!JSON.stringify([turn,result,received]).includes(packets[i].send.receiptScope));
    }
    for(const bad of [{receiptScope:undefined},{receiptScope:"bad"},{deliveryId:secondTurn.data.deliveryId},
      {sessionId:"second"},{workspaceDir:other},{targetHostId:"antigravity"},{text:"不要投递"}])
      await reject("chat",{...a.lookup,...bad});
    assert.equal(received.length,5);
    const saved=received.slice(-2).map(r=>r.message.split("\n").at(-1));
    assert.notEqual(saved[0],saved[1]);
    const contents=await Promise.all(saved.map(path=>readFile(path,"utf8")));
    assert.deepEqual(contents.sort(),data.map(d=>d.toString()).sort());
  } finally {
    await core?.close();
    if(server?.listening){server.closeAllConnections();await new Promise(r=>server.close(r));}
    await rm(root,{recursive:true,force:true,maxRetries:3});
  }
}
const name="配对 HTTP 两片合并、原件、重复、并发、错目标和失败回执，兼容既有纯文本";
if(process.env.VITEST)test(name,run,60000);else test(name,{timeout:60000},run);
