// A paired running app can identify the single package it loaded. Comparisons
// are made against today's signed channels each time; a past result may drift.
import {packageName,maxApkBytes,minVersionCode} from "./mobile-update.mjs";
const number=n=>Number.isSafeInteger(n) && n>0;
const shape=(obj,keys)=>obj && typeof obj==="object" && !Array.isArray(obj) &&
  Object.keys(obj).sort().join(" ")===keys;
const version=s=>typeof s==="string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(s);
const valid=p=>shape(p,"packageName sha256 size versionCode versionName") &&
  p.packageName===packageName && version(p.versionName) && number(p.versionCode) &&
  p.versionCode>=minVersionCode && p.versionCode<=2100000000 && number(p.size) && p.size<=maxApkBytes &&
  typeof p.sha256==="string" && /^[a-f0-9]{64}$/.test(p.sha256);
export function readInstallation(data,appVersion) {
  if (!shape(data,"package type") || data.type!=="mobile.installed_package" ||
      !valid(data.package) || data.package.versionName!==appVersion) return null;
  const {versionName,versionCode,sha256,size}=data.package;
  return {packageName,versionName,versionCode,sha256,size};
}
const sameVersion=(a,b)=>b && a.versionName===b.versionName && a.versionCode===b.versionCode;
const exact=(a,b)=>sameVersion(a,b) && a.sha256===b.sha256 && a.size===b.size;
const fromChannel=c=>c && c.available!==false && c.packageName===packageName &&
  valid({packageName,versionCode:c.versionCode,versionName:c.versionName,sha256:c.sha256,size:c.size})?c:null;
export function describeInstallation({stored,live,appVersion,connected,universal,first}) {
  const current=connected && live && valid(live.package) && live.package.versionName===appVersion;
  const record=current?live:stored;
  const result={state:version(appVersion)?"version_only":"unconfirmed",current:false};
  if (!record || !valid(record.package) || typeof record.observedAt!=="string" ||
      !Number.isFinite(Date.parse(record.observedAt))) return result;
  const pkg=record.package;
  const u=fromChannel(universal),a=fromChannel(first);
  const match=exact(pkg,u)?"universal":exact(pkg,a)?"first_upgrade":!u&&!a?"no_channel":
    sameVersion(pkg,u)||sameVersion(pkg,a)?"different_package":"different_release";
  const item={match,packageName:pkg.packageName,observedAt:record.observedAt,versionName:pkg.versionName,versionCode:pkg.versionCode,
    digestPrefix:pkg.sha256.slice(0,12),size:pkg.size};
  if (!current) return {...result,lastReported:item};
  return {state:"reported",current:true,...item};
}
export function receiveInstallation({msg,conn,record,deviceId}) {
  if (typeof record!=="function" || conn?.packageReceipt!==true || !version(conn.appVersion)) return false;
  const value=readInstallation(msg,conn.appVersion);
  if (!value) return false;
  if (conn.installation) return exact(value,conn.installation.package);
  let stamp;
  try { stamp=record(deviceId,value); } catch { return false; }
  if (typeof stamp!=="string" || !Number.isFinite(Date.parse(stamp))) return false;
  conn.installation={package:value,observedAt:stamp};
  return true;
}
