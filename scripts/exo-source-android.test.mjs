import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtemp, mkdir, writeFile, link, symlink, rename, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {sources} from "./exo-source.mjs";

const {test}=process.env.VITEST ? await import("vitest") : await import("node:test");
const command=fileURLToPath(new URL("./exo-source.mjs",import.meta.url));
const cli=(action,input)=>spawnSync(process.execPath,[command,action],
  {input,encoding:"utf8",windowsHide:true,timeout:15000});
const freeze=(root,...files)=>sources("freeze",{root,version:"4.2.7",files});
function sample(name,run){
  test(name,async()=>{
    const root=await mkdtemp(join(tmpdir(),"exo-receipt-"));
    try{await run(root)}finally{await rm(root,{recursive:true,force:true})}
  });
}
sample("ordinary Android sources sort deterministically and verify original binary bytes",async root=>{
  const bytes=Buffer.from([0,0x80,0xfe,0xff,0,13,10]);
  const files=["乙.aidl","Z.gradle","a.apk","甲.java"];
  for(const f of files)await writeFile(join(root,f),bytes);
  const receipt=await freeze(root,...files);
  assert.deepEqual(receipt.files.map(f=>f.path),["Z.gradle","a.apk","乙.aidl","甲.java"]);
  assert.equal(receipt.files[0].sha256,createHash("sha256").update(bytes).digest("hex"));
  assert.deepEqual(receipt,await freeze(root,...files.reverse()));
  assert.equal((await sources("verify",{root,receipt})).matched,4);
  await assert.rejects(sources("verify",{root,receipt:{...receipt,files:[...receipt.files].reverse()}}));
});
sample("CLI accepts one JSON BOM, rejects an invalid byte and a truncated UTF-8 sequence",async root=>{
  await writeFile(join(root,"中文.md"),"text");
  await writeFile(join(root,"o\ufffd.md"),"other");
  const json=file=>Buffer.from(JSON.stringify({root,version:"1",files:[file]}));
  const valid=json("中文.md");
  assert.equal(cli("freeze",Buffer.concat([Buffer.from([239,187,191]),valid])).status,0);
  const bad=json("ox.md");bad[bad.lastIndexOf("ox.md")+1]=0xff;
  for(const input of [bad,Buffer.concat([valid,Buffer.from([0xe4,0xb8])])]){
    const result=cli("freeze",input);
    assert.equal(result.status,1);assert.equal(result.stdout,"");
    assert.match(result.stderr,/UTF-8/);
  }
});
sample("invisible characters, hidden direct root and private settings stay outside the receipt",async root=>{
  for(const f of ["a\u200bb.md","x\ufeffz.md","n\u00ado.md","a\u202eb.md","a\u034fb.md","o\ufffd.md","gradle.properties"]){
    await writeFile(join(root,f),"x");await assert.rejects(freeze(root,f));
  }
  await mkdir(join(root,".private"));await writeFile(join(root,".private","ok.md"),"x");
  await assert.rejects(freeze(root,".private/ok.md"));
  await assert.rejects(freeze(join(root,".private"),"ok.md"));
  const project=join(root,".gemini","test-app");await mkdir(project,{recursive:true});
  await writeFile(join(project,"ok.md"),"x");assert.equal((await freeze(project,"ok.md")).files.length,1);
});
sample("missing, changed and linked files never verify as original",async root=>{
  const folder=join(root,"real");await mkdir(folder);
  for(const f of ["one.md","two.md","three.md"])await writeFile(join(folder,f),"a\n");
  const receipt=await freeze(root,"real/one.md","real/two.md","real/three.md");
  await rename(join(folder,"one.md"),join(folder,"gone.md"));
  await link(join(folder,"three.md"),join(folder,"other.md"));
  await writeFile(join(folder,"two.md"),"a\r\n");
  const result=await sources("verify",{root,receipt});
  assert.deepEqual(result.results.map(r=>r.state),["missing","unreadable","changed"]);
  assert.equal(result.ok,false);assert.equal(result.matched,0);
  assert.equal(cli("verify",Buffer.from(JSON.stringify({root,receipt}))).status,2);
  await symlink(folder,join(root,"alias"),process.platform==="win32"?"junction":"dir");
  await assert.rejects(freeze(root,"alias/two.md"));
  await assert.rejects(freeze(join(root,"alias"),"two.md"));
});
