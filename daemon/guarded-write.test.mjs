import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync,
  symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mountReviewAndGuardRoutes } from "./review-and-guard.mjs";
const {test}=process.env.VITEST?await import("vitest"):await import("node:test");
const digest=x=>createHash("sha256").update(x).digest("hex");
const original="合成原件",incoming="已核对的成品",other="人工手改";
function sample(title,run) {
  test(title,()=>{
    const root=mkdtempSync(join(tmpdir(),"exo-writer-")),home=join(root,"home"),ws=join(root,"ws");
    const filePath="报告.md",file=join(ws,filePath);
    mkdirSync(home);mkdirSync(ws);writeFileSync(file,original);
    const target={workspaceDir:ws,filePath};
    const body={...target,content:incoming,requestId:randomUUID(),expectedVersion:"v1",expectedSha256:digest(original)};
    const key=digest("artifact/save/v1/"+body.requestId);
    const slot=join(ws,".exo-save-"+key.slice(0,28)),old=join(slot,"original"),stage=join(slot,"next");
    const open=(allow=()=>true)=>mountReviewAndGuardRoutes({register:()=>()=>{}},{exoHome:home,allowArtifactWrite:allow});
    const act=()=>open().writeArtifact(body);
    const read=()=>readFileSync(file,"utf8");
    const setup=()=>assert.ok(open().trackArtifact(target).ok);
    const crash=phase=>{
      // Exit a disposable child at real save boundaries without mocking disk operations.
      const context={home,body,slot,stage,phase,guard:new URL("./review-and-guard.mjs",import.meta.url).href,
        writer:new URL("./guarded-write.mjs",import.meta.url).href};
      const code='const {home,body,slot,stage,phase,guard,writer}='+JSON.stringify(context)+';\n'+String.raw`
        import { linkSync } from "node:fs";
        import { join } from "node:path";
        const {mountReviewAndGuardRoutes}=await import(guard),{createGuardedWriter}=await import(writer);
        const api=mountReviewAndGuardRoutes({register:()=>()=>{}},{exoHome:home,allowArtifactWrite:()=>true});
        const base=api.trackArtifact(body).artifact;
        let n=0;
        const save=createGuardedWriter({home,baseline:()=>base,check:api.checkArtifactGuard,
          allowed:()=>{
            ++n;
            if(phase==="probe"&&n===2){linkSync(stage,join(slot,"link-check"));process.exit(71);}
            if(phase==="held"&&n===3)process.exit(71);
            return true;
          },
          track:x=>{
            if(phase==="installed")process.exit(71);
            const out=api.trackArtifact(x);
            if(phase==="tracked")process.exit(71);
            return out;
          }});
        save(body);
      `;
      const env={HOME:home,USERPROFILE:home,EXOSKELETON_HOME:home,EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY:"1",
        EXOSKELETON_ALLOW_LIVE_HOST_DISCOVERY:"0",TMP:root,TEMP:root,TMPDIR:root};
      for(const k of ["SystemRoot","systemdrive","windir"])if(process.env[k])env[k]=process.env[k];
      const r=spawnSync(process.execPath,["--input-type=module","-e",code],{cwd:root,env,windowsHide:true,timeout:10000,encoding:"utf8"});
      assert.equal(r.status,71,r.stderr);
    };
    try{run({root,ws,file,filePath,slot,old,stage,body,setup,open,act,read,crash});}
    finally { if(dirname(root)===tmpdir())rmSync(root,{recursive:true,force:true,maxRetries:3}); }
  });
}
sample("缺少登记依据、无权限、全文超限、无效 UTF-8、同号换稿与换目标均不保存",x=>{
  const {open,setup,act,body,read,ws}=x;
  assert.equal(act().reason,"artifact_untracked");setup();
  assert.equal(open(()=>false).writeArtifact(body).reason,"artifact_blocked");
  for(const patch of [{expectedVersion:""},{expectedSha256:""},{requestId:""},{content:"\0"},{content:"\ud801"},
    {content:"字".repeat(349526)},{filePath:"."},{filePath:"../报告.md"},{filePath:x.file}])
    assert.equal(open().writeArtifact({...body,...patch}).written,false);
  assert.equal(read(),original);
  const large="字".repeat(349525)+"x";
  assert.equal(Buffer.byteLength(large),1024*1024);
  const r=open().writeArtifact({...body,content:large});assert.ok(r.written&&r.current);
  assert.equal(read(),large);
  assert.equal(act().reason,"artifact_request_conflict");
  writeFileSync(join(ws,"旁稿.md"),original);
  assert.equal(open().writeArtifact({...body,filePath:"旁稿.md"}).reason,"artifact_request_conflict");
});
sample("硬链接、跨目录别名、普通目录、二进制和未登记的同名项目拒绝",x=>{
  x.setup();
  const alias=join(x.ws,"副本.md"),b=join(x.root,"乙"),linked=join(x.ws,"另一个目录");
  mkdirSync(b);writeFileSync(join(b,x.filePath),original);
  symlinkSync(b,linked,process.platform==="win32"?"junction":"dir");
  linkSync(x.file,alias);
  const g=x.open(),deny=patch=>assert.equal(g.writeArtifact({...x.body,...patch}).written,false);
  deny({});deny({filePath:"副本.md"});deny({filePath:"另一个目录"});deny({filePath:"另一个目录/报告.md"});deny({workspaceDir:b});
  assert.equal(readFileSync(alias,"utf8"),original);assert.equal(x.read(),original);
  assert.equal(readFileSync(join(b,x.filePath),"utf8"),original);
  const f="二进制.bin",p=join(x.ws,f);writeFileSync(p,Buffer.from([0x80,0xff,0x00]));
  const args={workspaceDir:x.ws,filePath:f};const base=g.trackArtifact(args).artifact;
  deny({filePath:f,expectedSha256:base.currentSha256});
  assert.deepEqual(readFileSync(p),Buffer.from([0x80,0xff,0x00]));
});
sample("在暂存完成与挪走原件之间手改，返回当前 v2 依据，旧版本不再写入",x=>{
  x.setup();let n=0;
  const g=x.open(()=>{if(++n===2)writeFileSync(x.file,other);return true;});
  const r=g.writeArtifact(x.body);
  assert.equal(r.written,false);assert.equal(r.currentVersionId,"v2");assert.equal(r.currentSha256,digest(other));
  assert.equal(x.read(),other);assert.equal(x.act().written,false);assert.equal(x.read(),other);
});
sample("原件已暂存时急停，原稿无损回到原路径",x=>{
  x.setup();let n=0;
  const r=x.open(()=>++n<3).writeArtifact(x.body);
  assert.equal(r.written,false);assert.equal(x.read(),original);assert.equal(existsSync(x.slot),false);
});
sample("另一编辑器在排他安装前抢先保存，保留新稿与两份可区分的来源",x=>{
  x.setup();let n=0;
  const r=x.open(()=>{if(++n===3)writeFileSync(x.file,other);return true;}).writeArtifact(x.body);
  assert.equal(r.written,false);assert.equal(r.reason,"artifact_concurrent_save");
  assert.equal(x.read(),other);assert.equal(readFileSync(join(x.ws,r.recoveryFile),"utf8"),original);
  assert.equal(x.act().written,false);assert.equal(x.read(),other);
});
for(const phase of ["probe","held","installed","tracked"])sample("子进程实际中断后同号恢复，仅保存一次 "+phase,x=>{
  x.crash(phase);
  const r=x.act();
  assert.ok(r.written&&r.current,r.error);
  assert.equal(r.savedVersionId,"v2");assert.equal(x.read(),incoming);
  assert.equal(x.act().replay,true);assert.deepEqual(readdirSync(x.ws),[x.filePath]);
});
sample("恢复时不能把已被外部改变的备份当成原件重新安装",x=>{
  x.crash("held");assert.equal(existsSync(x.file),false);
  writeFileSync(x.old,other);
  const r=x.act();assert.equal(r.written,false);
  assert.equal(existsSync(x.file),false);
  assert.equal(readFileSync(x.old,"utf8"),other);
  assert.equal(join(x.ws,r.recoveryFile),x.old);
});
sample("中断后新稿内容被手改时不重装旧提交，保留人工稿和原稿",x=>{
  x.crash("installed");writeFileSync(x.file,other);
  const r=x.act();assert.equal(r.ok,false);assert.equal(x.read(),other);
  assert.equal(readFileSync(x.old,"utf8"),original);
});
sample("成功保存后文件被移走，原请求仍可核实历史回执，绝不创建新文件",x=>{
  x.setup();const saved=x.act();assert.ok(saved.written);
  unlinkSync(x.file);
  const r=x.act();assert.equal(r.replay,true);assert.equal(r.current,false);
  assert.equal(r.savedVersionId,saved.savedVersionId);assert.equal(r.savedSha256,saved.savedSha256);
  assert.equal(existsSync(x.file),false);
});
sample("重试旧保存时报告当前已知版本和摘要，不能把旧回执当成当前内容",x=>{
  x.setup();assert.ok(x.act().written);writeFileSync(x.file,other);
  const saved=x.open().checkArtifactGuard(x.body);assert.equal(saved.currentVersionId,"v3");
  const prior=x.act();assert.ok(prior.written&&prior.replay&&!prior.current);
  assert.equal(prior.savedVersionId,"v2");assert.equal(prior.currentVersionId,"v3");assert.equal(prior.currentSha256,digest(other));
});
