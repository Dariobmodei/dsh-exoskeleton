// Two native stdio adapters and a temporary kernel. No live hosts, real
// accounts, existing projects, or installed packages are involved.
import assert from "node:assert/strict";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, realpath, writeFile, readFile, unlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { build } from "esbuild";
import { startExoskeletonDaemon } from "../daemon/server.mjs";
import { openClient } from "../shells/codex/client.mjs";
import { projectTicket } from "./team/prototypes.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

test("只识别派单器的原型段，保留历史原文和截断提示",async()=>{
  const block="## 原型直链\n\n- 版本：first\n- 直链：demo.html\n- 状态：已定稿\n\n## 前提\n\n";
  const read=ticketMd=>projectTicket({ticketMd,meta:{}},null,null,()=>assert.fail("untrusted link was followed"));
  const valid=await read(block.replaceAll("\n","\r\n"));
  assert.equal(valid.prototypes.dispatch.approvedAtDispatch,true);
  assert.match(valid.ticketMd,/派单时状态：已定稿/);
  assert.equal(valid.prototypes.delivery,null);
  for (const raw of [block+block,block+"…（已截断，完整内容见磁盘文件）","## 任务\n- 版本：first"]) {
    const t=await read(raw);
    assert.equal(t.prototypes.dispatch.state,"unknown");
    assert.ok(t.ticketMd.includes("无法唯一识别派单原型"));
    assert.equal(t.ticketMdOriginal,raw);
  }
});

async function scenario(){
  const parentDir=await realpath(tmpdir()), box=await mkdtemp(join(parentDir,"exo-prototypes-"));
  const root=join(box,"合成项目"),exo=join(box,"exo"),home=join(box,"home"),distDir=join(box,"dist");
  const runtime=join(exo,"runtime.json");
  const env={EXOSKELETON_HOME:exo,EXOSKELETON_RUNTIME_FILE:runtime,EXOSKELETON_WORKSPACE:root,
    EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY:"1",EXOSKELETON_ALLOW_LIVE_HOST_DISCOVERY:"0",
    EXOSKELETON_NO_AUTO_START:"1",HOME:home,USERPROFILE:home,CODEX_HOME:join(home,".codex"),
    APPDATA:join(home,"app"),LOCALAPPDATA:join(home,"local"),TEMP:box,TMP:box,TMPDIR:box};
  for(const [k,v] of Object.entries(process.env)) if(/^(SystemRoot|SystemDrive|ComSpec|Path|PATHEXT|windir)$/i.test(k)) env[k]=v;
  const fromRoot=rel=>fileURLToPath(new URL("../"+rel,import.meta.url));
  const digest=text=>createHash("sha256").update(text).digest("hex");
  const check=(label,condition)=>assert.ok(condition,label);
  let core,ag,c;
  try {
    await Promise.all([mkdir(home),mkdir(root),mkdir(exo)]);
    await build({entryPoints:[fromRoot("core/entry.ts")],bundle:true,platform:"node",format:"esm",target:"node24",
      external:["node:*"],outfile:join(distDir,"kernel.mjs")});
    const files=Array.from({length:56},(_,i)=>"file-"+i+".txt");
    await Promise.all(files.map((file,i)=>writeFile(join(root,file),"合成条目 "+i)));
    core=await startExoskeletonDaemon({host:"127.0.0.1",port:0,homeDir:exo,runtimeFilePath:runtime,
      workspaceDir:root,
      distDir,isolated:true,
      legacyEndpointPath:null,discoveryPort:null,disableHostProcessDiscovery:true,
      allowLiveHostDiscovery:false,findCloudflaredFn:()=>null});
    assert.ok(core.liveHostDiscoveryBlocked&&core.isIsolated);
    c=await openClient({cwd:root,env:{...env,CODEX_THREAD_ID:randomUUID()}});
    ag=await openClient({cwd:root,env:{...env,ANTIGRAVITY_CONVERSATION_ID:randomUUID()},args:[fromRoot("shells/antigravity/server/mcp-server.mjs")]});
    const call=async(client,action,args={})=>{
      const r=await client.invoke("exo_organ",{op:"call",organId:"project-team",workspaceDir:root,action,args});
      return r.via==="hot_organ"?r.data:r;
    };
    const directionRef=(await call(c,"status")).directionRef;
    const write=(client,action,args)=>call(client,action,{directionRef,...args});
    const register=async versionId=>{
      const r=await write(c,"preview",{op:"register",versionId,label:"合成版 "+versionId,attachment:{name:versionId+".html",utf8:"<p>"+versionId+"</p>"}});
      return r.preview;
    };
    const bind=async(node,ref)=>write(c,"commit",{whyChanged:"合成项目核对预览",node,...(ref?{nodeRef:ref}:{})});
    const handoff=(ticketId,args={},host=c)=>call(host,"resume",{ticketId,...args});
    const send=(title,ref,nodeId="child")=>write(c,"dispatch",{nodeId,nodeRef:ref,title,task:"核对沙盘原型和56个交付文件"});
    const start=t=>write(ag,"start",{ticketId:t.ticketId,ticketRef:t.ticketRef});
    const submit=async(t,versionId)=>write(ag,"submit",{ticketId:t.ticketId,ticketRef:t.ticketRef,
      deliveryVersion:"ready-v1",deliverables:files,
      usageGuide:"在沙盘检查页面版本，核对交付文件",
      ...(versionId?{preview:{versionId}}:{})});
    const approve=t=>write(c,"review",{ticketId:t.ticketId,ticketRef:t.ticketRef,
      testedVersion:"ready-v1",verdict:"pass",
      environment:"合成环境",report:"沙盘与文件一致",
      blueprintCheck:"核对工单指定的文件和绑定的合成预览",
      operations:["核对独立版本"],coveredScope:["合成版"],uncoveredScope:[],missingBlocks:[]});
    const disk=async t=>readFile(join(root,".workbench/tickets",t.column,t.ticketId,"ticket.md"),"utf8");
    const parent=await bind({id:"parent",title:"父章节",summary:"父章节原型"});
    const empty=await send("无原型",parent.nodeRef,"parent");
    const none=await handoff(empty.ticketId);
    const parentV=await register("parent-v1");
    await write(c,"preview",{op:"switch",versionId:"parent-v1"});
    await bind({id:"parent",previewVersionId:"parent-v1"},parent.nodeRef);
    const child=await bind({id:"child",parentId:"parent",title:"子章节",summary:"先沿用父版"});
    const ticket=await send("送验卷",child.nodeRef);
    const task2=await send("只绑节点",child.nodeRef);
    const original=await disk(ticket),sha=digest(original);
    const work=await start(ticket),work2=await start(task2);
    await register("child-v2");
    await write(c,"preview",{op:"switch",versionId:"child-v2"});
    const update=await bind({id:"child",previewVersionId:"child-v2"},child.nodeRef);
    const beforeSubmit=await handoff(ticket.ticketId,{},ag);
    const submitted=await submit(work,"child-v2");
    await submit(work2);
    const a=await handoff(ticket.ticketId), b=await handoff(task2.ticketId);
    check("56 个文件和原件保存",
      a.ticket.integrity==="matched" &&
      a.ticket.meta.deliverables.length===56 &&
      digest(await disk(a.ticket))===sha);
    check("顶层与节点均为新版",
      a.preview.versionId==="child-v2" &&
      a.node.previewVersionId==="child-v2" &&
      b.node.previewVersionId===b.preview.versionId);
    check("无原型未交卷时不编造版本",
      none.ticket.prototypes.dispatch.state==="none" &&
      none.ticket.prototypes.source===null &&
      !none.preview);
    check("施工中已改绑但尚未交卷",
      beforeSubmit.ticket.prototypes.source==="node" &&
      beforeSubmit.ticket.ticketMd.includes("尚未交卷") &&
      beforeSubmit.ticket.prototypes.different);
    check("派单原稿原样可读且不改变工单指纹",a.ticket.ticketMdOriginal===original&&a.ticket.ticketRef===submitted.ticketRef);
    check("直链标明历史，正文首屏有差异警告及三种版本",
      a.ticket.ticketMd.startsWith("> **注意 · 原型版本不同") &&
      a.ticket.ticketMd.includes("派单时原型直链（历史快照）") &&
      !a.ticket.ticketMd.includes("- 状态：当前版本") &&
      ["本次送验原型","当前节点原型","派单时原型","child-v2","parent-v1"].every(s=>a.ticket.ticketMd.includes(s)));
    check("正文区分随卷与仅节点绑定",
      [a,b].every(x=>x.ticket.prototypes.dispatch.versionId==="parent-v1" &&
      x.ticket.prototypes.node.versionId==="child-v2") &&
      a.ticket.prototypes.source==="delivery" &&
      a.ticket.prototypes.delivery.versionId==="child-v2" &&
      b.ticket.prototypes.source==="node" &&
      b.ticket.prototypes.delivery===null &&
      b.ticket.ticketMd.includes("未随卷绑定独立沙盘"));
    const previewUrl=new URL(a.ticket.prototypes.delivery.previewUrl);
    assert.equal(previewUrl.hostname,"127.0.0.1");
    const previewText=await (await fetch(previewUrl,{redirect:"error"})).text();
    check("随卷链接可由本机中枢打开新版",previewText.includes("child-v2")&&!previewText.includes("parent-v1"));
    const agRead=await handoff(ticket.ticketId,{},ag);
    check("两宿主接班视图一致",
      a.ticket.ticketMd===agRead.ticket.ticketMd &&
      a.ticket.ticketRef===agRead.ticket.ticketRef);
    const selected=await handoff(ticket.ticketId,{previewVersionId:"parent-v1"});
    check("显式查看旧版不改变验收目标",
      selected.preview.versionId==="parent-v1" &&
      selected.ticket.prototypes.delivery.versionId==="child-v2" &&
      selected.ticket.prototypes.warnings.some(w=>w.includes("另行查看")));
    const frozen=await register("frozen-v3");
    const task3=await send("三版分离",update.nodeRef);
    const start3=await start(task3);
    const submitted3=await submit(start3,"frozen-v3");
    const beforePass=await handoff(task3.ticketId);
    check("随卷独立沙盘优于节点与派单",
      beforePass.preview.versionId==="frozen-v3" &&
      beforePass.ticket.prototypes.node.versionId==="child-v2" &&
      beforePass.ticket.prototypes.dispatch.versionId==="child-v2" &&
      beforePass.ticket.prototypes.different);
    await approve(submitted3);await approve(submitted);
    const pass=await handoff(task3.ticketId);
    check("实测同版通过保持有效",
      pass.ticket.currentPass &&
      pass.ticket.directionCurrent &&
      !pass.ticket.stale &&
      pass.ticket.integrity==="matched");
    const approvedGuide=join(root,".workbench/tickets",pass.ticket.column,pass.ticket.ticketId,"usage-guide.md");
    const originalGuide=await readFile(approvedGuide,"utf8");
    await writeFile(approvedGuide,originalGuide.replace("frozen-v3 "+frozen.sha256,"parent-v1 "+parentV.sha256));
    const changedGuide=await handoff(task3.ticketId);
    check("说明改写不替换本次送验版，旧结论失效",
      changedGuide.preview.versionId==="frozen-v3" &&
      changedGuide.ticket.previewRef.versionId==="frozen-v3" &&
      changedGuide.ticket.integrity==="changed" &&
      changedGuide.ticket.stale &&
      !changedGuide.ticket.currentPass);
    await writeFile(approvedGuide,originalGuide);
    await unlink(join(root,files[0]));
    const missing=await handoff(task3.ticketId);
    check("交付文件缺失仍认本版交付记录中的独立沙盘",
      missing.preview.versionId==="frozen-v3" &&
      missing.handover.evidence.previewVersionId==="frozen-v3" &&
      missing.ticket.integrity==="unavailable" &&
      missing.ticket.stale &&
      !missing.ticket.currentPass);
    await writeFile(join(root,files[0]),"合成条目 0");
    const newV=await register("current-v4");
    await bind({id:"child",previewVersionId:newV.versionId},update.nodeRef);
    const stale=await handoff(task3.ticketId),changedNode=await handoff(task2.ticketId);
    check("三版均不同优先随卷，方向变化令旧验收过期",
      stale.ticket.prototypes.dispatch.versionId==="child-v2" &&
      stale.ticket.prototypes.delivery.versionId==="frozen-v3" &&
      stale.ticket.prototypes.node.versionId==="current-v4" &&
      stale.preview.versionId==="frozen-v3" &&
      stale.ticket.stale &&
      !stale.ticket.currentPass &&
      !stale.ticket.directionCurrent &&
      stale.ticket.prototypes.warnings.some(w=>w.includes("蓝图")));
    check("节点变更不追溯补造本次送验",
      changedNode.preview.versionId==="current-v4" &&
      changedNode.ticket.prototypes.delivery===null &&
      !changedNode.ticket.directionCurrent);
    const frozenPath=join(root,frozen.filePath),originalFrozen=await readFile(frozenPath,"utf8");
    await writeFile(frozenPath,"<p>合成变化</p>");
    const altered=await handoff(task3.ticketId);
    check("快照变化不回落其他版，不提供错误直链",
      altered.preview.versionId==="frozen-v3" &&
      altered.preview.integrity==="changed" &&
      !altered.ticket.prototypes.delivery.previewUrl &&
      altered.ticket.integrity==="changed" &&
      altered.ticket.stale &&
      !altered.ticket.currentPass);
    await unlink(frozenPath);
    const unavailable=await handoff(task3.ticketId);
    check("快照缺失明确提示核对失败",
      unavailable.preview.integrity==="unavailable" &&
      !unavailable.ticket.prototypes.delivery.previewUrl &&
      unavailable.ticket.ticketMd.includes("不能用其他版本代替"));
    await writeFile(frozenPath,originalFrozen);
    const final=await handoff(ticket.ticketId);
    check("全过程派单工单原稿磁盘哈希与接口一致",
      digest(await disk(final.ticket))===sha &&
      digest(final.ticket.ticketMdOriginal)===sha);
  } finally {
    await Promise.allSettled([ag?.close(),c?.close()]);
    await core?.close();
    if(dirname(box)===parentDir) await rm(box,{recursive:true,force:true,maxRetries:3});
  }
}
const label="两端接班区分派单、送验、当前节点三版原型，旧版与失效的 56 文件交付不能沿用验收";
if(process.env.VITEST) test(label,scenario,45000);
else test(label,{timeout:45000},scenario);
