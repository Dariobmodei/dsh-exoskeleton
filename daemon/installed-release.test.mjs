const {test}=process.env.VITEST?await import("vitest"):await import("node:test");
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describeInstallation,readInstallation,receiveInstallation} from "./installed-release.mjs";
import {createReportDesk} from "./mobile-report-desk.mjs";
import {createReportEvents} from "./mobile-report-events.mjs";
const pkg={packageName:"io.github.shellmind",versionName:"4.2.7",versionCode:42,sha256:"a".repeat(64),size:11000000};
const other={...pkg,sha256:"b".repeat(64),size:48000000};
const frame={type:"mobile.installed_package",package:pkg};
const observedAt="2026-12-24T18:00:00.000Z";
const installed={package:pkg,observedAt};
const id="unit-device";
const fixture={stored:installed,live:installed,connected:true,appVersion:"4.2.7",first:pkg,universal:other};
test("a capability, same connection version and five exact fields are required",()=>{
  const conn={appVersion:pkg.versionName,packageReceipt:true};
  assert.deepEqual(readInstallation(frame,conn.appVersion),pkg);
  for(const extra of [{size:0},{size:1.5},{size:400000000},{versionCode:"42"},{versionName:"4.2.6"},
      {packageName:"another.app"},{sha256:"no"},{sourceDir:"private"}])
    assert.equal(readInstallation({...frame,package:{...pkg,...extra}},conn.appVersion),null);
  assert.equal(readInstallation({...frame,deviceId:"fake"},conn.appVersion),null);
  let calls=0;
  const record=(device,value)=>{assert.equal(device,id);assert.deepEqual(value,pkg);calls++;return observedAt;};
  const input={deviceId:id,conn,msg:frame,record};
  assert.equal(receiveInstallation({...input,conn:{}}),false);
  assert.equal(receiveInstallation({...input,record:()=>false}),false);
  assert.equal(receiveInstallation(input),true);assert.equal(receiveInstallation(input),true);
  assert.equal(receiveInstallation({...input,msg:{...frame,package:other}}),false);assert.equal(calls,1);
});
test("hash, size, release identity and code are matched together, independently for both channels",()=>{
  const match=extra=>describeInstallation({...fixture,...extra}).match;
  assert.equal(match({}),"first_upgrade");
  assert.equal(match({first:other,universal:pkg}),"universal");
  for(const extra of [{size:1},{sha256:"c".repeat(64)}])
    assert.equal(match({first:{...pkg,...extra}}),"different_package");
  assert.equal(match({first:{...pkg,versionCode:43},universal:null}),"different_release");
  assert.equal(match({first:null,universal:null}),"no_channel");
  assert.equal(match({first:{...pkg,available:false},universal:null}),"no_channel");
});
test("a stale or different device never acquires the current status",()=>{
  for(const extra of [{connected:false},{live:null},{appVersion:"4.2.8"},{live:{}}]){
    const d=describeInstallation({...fixture,...extra});
    assert.equal(d.current,false);assert.equal(d.match,undefined);assert.equal(d.lastReported.match,"first_upgrade");
    assert.equal(d.state,"version_only");
  }
});
test("the original pairing retains its history without transferring a live result on restart",async t=>{
  const home=mkdtempSync(join(tmpdir(),"exo-install-desk-"));
  const remove=()=>rmSync(home,{force:true,recursive:true});
  if (t.after)t.after(remove);else t.onTestFinished(remove);
  let connected=true, live=null;
  const current={deviceId:id,connected:true,appVersion:pkg.versionName,lastVerifiedAt:observedAt};
  const stream={isPairedDevice:key=>key===id&&connected,getStatus:()=>({devices:connected?[current]:[]}),
    currentInstallation:key=>key===id?live:null};
  const options={exoHome:home,getE2eeStream:()=>stream};
  const reports=createReportEvents(options);
  const make=()=>createReportDesk({...options,reports,getUpgrade:async()=>({...pkg,available:true})});
  const desk=make(),read=async obj=>(await obj.run({action:"devices"})).devices[0];
  assert.equal(desk.recordInstallation("other",pkg),false);
  assert.equal(desk.recordInstallation(id,{...pkg,versionName:"foreign"}),false);
  live={package:pkg,observedAt:desk.recordInstallation(id,pkg)};
  const first=await read(desk);
  assert.equal(first.installation.current,true);assert.equal(first.installation.match,"first_upgrade");
  assert.doesNotMatch(JSON.stringify(first),/unit-device|a{64}/);
  connected=false;live=null;
  const old=await read(make());
  assert.equal(old.installation.current,false);assert.equal(old.installation.lastReported.match,"first_upgrade");
  assert.equal(desk.recordInstallation(id,pkg),false);
  connected=true;current.appVersion=undefined;
  const fresh=await read(make());
  assert.equal(fresh.installation.current,false);assert.equal(fresh.canReport,false);assert.equal(fresh.appVersion,"");
});
