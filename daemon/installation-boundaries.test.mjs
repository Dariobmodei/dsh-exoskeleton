const {test}=process.env.VITEST?await import("vitest"):await import("node:test");
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,mkdirSync,readdirSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describeInstallation,readInstallation,receiveInstallation} from "./installed-release.mjs";
import {createReportDesk} from "./mobile-report-desk.mjs";
const pkg={packageName:"io.github.shellmind",versionName:"4.2.7",versionCode:42,sha256:"b".repeat(64),size:12000000};
const msg={type:"mobile.installed_package",package:pkg};
const id="fixture-phone",at="2026-12-24T17:25:01.002Z";
const now=Date.parse(at);
const live={package:pkg,observedAt:at};
const lookup={action:"devices"};
function lab(t){
 const home=mkdtempSync(join(tmpdir(),"中文回执-"));
 const clean=()=>rmSync(home,{recursive:true,force:true});
 if(t.after)t.after(clean);else t.onTestFinished(clean);
 const tape=join(home,"tape"),index=join(tape,"report-index.json");
 const current={connected:true,deviceId:id,lastVerifiedAt:at,appVersion:pkg.versionName};
 const flags={paired:true,live:null};
 const stream={isPairedDevice:key=>key===id&&flags.paired,getStatus:()=>({devices:current.connected?[current]:[]}),
   currentInstallation:key=>key===id?flags.live:null};
 const options={exoHome:home,getE2eeStream:()=>stream,nowFn:()=>now,reports:{canReport:()=>true},
   getUpgrade:async()=>({available:true,...pkg})};
 return {home,tape,index,current,flags,options};
}
test("an index failure on the first sighting rolls back both device and file, then the same report can succeed",async t=>{
 const {index,tape,current,options}=lab(t);
 const desk=createReportDesk(options);
 mkdirSync(index,{recursive:true});
 assert.equal(desk.recordInstallation(id,pkg),false);
 assert.deepEqual(readdirSync(tape),["report-index.json"]);
 current.connected=false;
 assert.deepEqual((await desk.run(lookup)).devices,[]);
 rmSync(index,{recursive:true});current.connected=true;
 assert.equal(desk.recordInstallation(id,pkg),at);
 const saved=JSON.parse(readFileSync(index,"utf8"));
 assert.equal(saved.devices.length,1);
 assert.deepEqual(saved.devices[0].installation,live);
});
test("the recorder never acknowledges a failed write or non-boolean capability",()=>{
 const conn={appVersion:pkg.versionName,packageReceipt:true};
 const sample={deviceId:id,conn,msg,record:()=>{throw Error("模拟存储失败")}};
 assert.equal(receiveInstallation(sample),false);
 assert.equal(conn.installation,undefined);
 const ok={...sample,record:()=>at};
 for(const flag of [false,"true",1,null,undefined])
   assert.equal(receiveInstallation({...ok,conn:{...conn,packageReceipt:flag}}),false);
 assert.equal(receiveInstallation(ok),true);
 assert.deepEqual(conn.installation,live);
});
test("package name, size and short digest describe the actual phone report, never another offered variant",()=>{
 const snapshot={connected:true,appVersion:pkg.versionName,first:{...pkg,size:pkg.size+1},live};
 const a=describeInstallation(snapshot);
 assert.deepEqual(a,{current:true,state:"reported",observedAt:at,match:"different_package",
   packageName:pkg.packageName,versionCode:pkg.versionCode,versionName:pkg.versionName,size:pkg.size,digestPrefix:pkg.sha256.slice(0,12)});
 const past=describeInstallation({...snapshot,connected:false,stored:live});
 assert.equal(past.current,false);
 assert.equal(past.lastReported.packageName,pkg.packageName);
 assert.equal(past.lastReported.size,pkg.size);
 assert.equal(JSON.stringify(past).includes(pkg.sha256),false);
});
test("restarting an older client or dropping the pairing never reuses a stale live object",async t=>{
 const {flags,current,options}=lab(t);
 const desk=createReportDesk(options);
 assert.equal(desk.recordInstallation(id,pkg),at);
 flags.live=live;
 assert.equal((await desk.run(lookup)).devices[0].installation.current,true);
 flags.paired=false;
 const off=(await desk.run(lookup)).devices[0];
 assert.equal(off.connected,false);assert.equal(off.installation.current,false);
 assert.equal(off.installation.lastReported.match,"first_upgrade");
 assert.equal(desk.recordInstallation(id,pkg),false);
 current.appVersion="4.2.0";flags.paired=true;
 const older=(await createReportDesk(options).run(lookup)).devices[0];
 assert.equal(older.installation.current,false);
 assert.equal(older.installation.state,"version_only");
 assert.equal(older.installation.lastReported.versionName,pkg.versionName);
});
test("bad requests cannot attach an extra identifier or override the legitimate receipt",()=>{
 for(const body of [{...msg,deviceId:id},{...msg,package:{...pkg,path:"ignored"}},{...msg,package:{...pkg,versionName:"4.2.7\n"}}])
   assert.equal(readInstallation(body,pkg.versionName),null);
 const snapshot={connected:true,appVersion:pkg.versionName,first:pkg};
 for(const bad of [{...live,observedAt:"n/a"},{...live,package:{...pkg,sha256:"no"}},{...live,package:{...pkg,size:0}}]){
   assert.deepEqual(describeInstallation({...snapshot,live:bad,stored:bad}),{state:"version_only",current:false});
 }
});
test("the previous report index can open after restart, even with no installation field",async t=>{
 const {index,current,options}=lab(t);
 const desk=createReportDesk(options);
 desk.remember(id,"4.2.7");
 const data=JSON.parse(readFileSync(index,"utf8"));
 assert.equal("installation" in data.devices[0],false);
 current.connected=false;
 const after=(await createReportDesk(options).run(lookup)).devices[0];
 assert.equal(after.installation.current,false);
 assert.equal(after.installation.lastReported,undefined);
 assert.equal(after.appVersion,"4.2.7");
 assert.equal(after.canReport,false);
});
