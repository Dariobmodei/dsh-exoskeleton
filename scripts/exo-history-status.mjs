#!/usr/bin/env node
// Only the selected target's readiness. This command never reads chat text.
import { connect, check } from "../shells/codex/runtime.mjs";
import { metadataAvailability, validHistoryTarget } from "../daemon/history-availability.mjs";
async function status() {
  if (process.argv.length>2) return {usage:"从标准输入传 UTF-8 JSON，只需要 hostId、sessionId、workspaceDir。不读取正文，不唤醒。"};
  let raw="";
  process.stdin.setEncoding("utf8");
  for await (const s of process.stdin) {raw+=s;check(raw.length<=8192,"只接受单一目标。");}
  const payload=JSON.parse(raw.trim().replace(/^\uFEFF/,""));
  check(validHistoryTarget(payload),"需要原项目、软件和原会话。");
  const api=await connect();
  const res=await fetch(new URL("/api/exoskeleton/session/history-status",api.origin),
    {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),
      redirect:"error",signal:AbortSignal.timeout(6500)});
  check(res.ok,"未取得记录来源，请核对已挂载项目和中枢版本。");
  const v=await res.json();
  check(v?.ok===true && v.contentRead===false && typeof v.historyAccess?.state==="string","未确认本次查询。");
  return {ok:true,historyAccess:metadataAvailability(v.historyAccess),contentRead:false};
}
try { console.log(JSON.stringify(await status())); }
catch { console.error("无法核对来源。请提供单一已挂载项目和该软件的原会话，再核对本机中枢状态。未请求正文。");process.exitCode=1; }
