#!/usr/bin/env node
/** Local project status only, never a command or a substitute for a user request. */
import { connect, check, only } from "../shells/codex/runtime.mjs";
const post = ["deviceId", "reportId", "title", "text", "workspaceDir"];
const fields = { status: post.slice(0, 2), cancel: post.slice(0, 2), queue: post, send: post, followup: [...post, "priorReportId", "updateSha256"] };
async function main(action) {
  if (!action || ["help","-h","--help"].includes(action)) return {
    usage: "node scripts/exo-report.mjs 动作，通过标准输入传 UTF-8 JSON，不要把私人汇报放入命令行。",
    target: "devices 只读在线列表。仅在机主授权范围给已明确确认的设备发送，不会自动挑一台。请保留原设备编号和 reportId。", fields,
    queue: "明确排入待送箱，至多保留 48 小时，等待对应新版手机在线。",
    followup: "同一原会话、同一工作区和同一设备还有待送原件时，可用新编号接续一条含正式更新卡的进展。先用 project-team 的 report_devices 核对 release.sha256，再传 priorReportId、updateSha256 和本次汇报。原件保持不变。设备重新连接前仍为待送。",
    send: "只尝试一次即时汇报，未获回执后先查 status。",
    status: "查询原编号。received 和 stored 确认手机落盘，notified 是系统通知，opened 表示用户打开了该条详情，不能据此推定同意。",
    cancel: "仅可撤销尚未发出的汇报。"
  };
  check(process.argv.length === 3 && (Object.hasOwn(fields, action) || action === "devices"), "未知汇报操作。");
  const api = await connect();
  if (action === "devices") {
    const r = await api("/api/exoskeleton/mobile/relay/status");
    return { devices: (r.devices || []).map(({ deviceId, appVersion, online, streaming, lastSeenAt }) =>
      ({ deviceId, appVersion, online, streaming, lastSeenAt })) };
  }
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    raw += chunk;
    check(raw.length <= 65536, "请输入一条简短汇报。");
  }
  let data;
  try { data = JSON.parse(raw.replace(/^\uFEFF/, "").trim()); }
  catch { throw Error("请输入一个 UTF-8 JSON 对象。"); }
  check(data && !Array.isArray(data) && typeof data === "object", "请输入汇报参数。");
  if (Object.hasOwn(data, "action")) {
    check(data.action === action, "操作名不匹配。");
    delete data.action;
  }
  only(data, fields[action]);
  if (fields[action] === post || action === "followup") {
    const ag = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim();
    const codex = process.env.CODEX_THREAD_ID?.trim();
    check(Boolean(ag) !== Boolean(codex), "需要在一端真实会话内汇报，来源由宿主提供。");
    Object.assign(data, { hostId: ag ? "antigravity" : "codex", sessionId: ag || codex });
  }
  const reply = await fetch(new URL("/api/exoskeleton/mobile/report", api.origin), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...data, action }), signal: AbortSignal.timeout(25000), redirect: "error",
  }).catch(() => { throw Error("汇报状态未知，请按原编号查 status。"); });
  let result;
  try { result = await reply.json(); } catch { throw Error("回执未确认，按原编号查 status。"); }
  check(reply.ok && result.reportId === data.reportId && result.deviceId === data.deviceId, result.error || "未核实原设备和汇报。");
  return result;
}
main(process.argv[2]).then(r => console.log(JSON.stringify(r))).catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
