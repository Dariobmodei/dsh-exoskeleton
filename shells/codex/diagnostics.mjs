const readTeam = new Set(["discover","help","state","resume","status","history","inbox","request_status",
  "seat_receipt","room_history","room_context","report_devices","report_status"]);
const receipts = new Set(["direction","align","propose","respond","discuss","claim","release",
  "overview","commit","annotate","draft","preview","dispatch","start","submit","review","rework","open_question","finding",
  "seat_plan","seat_send"]);
const timeouts = new Set(["ETIMEDOUT","UND_ERR_CONNECT_TIMEOUT","UND_ERR_HEADERS_TIMEOUT","UND_ERR_BODY_TIMEOUT"]);
export function transportTimedOut(error, signal) {
  // A timed-out response body can reject with AbortError. A caller cancelling
  // the request must not trigger a second health check.
  if (signal?.aborted) return signal.reason?.name === "TimeoutError";
  if (error?.name === "AbortError") return false;
  return error?.name === "TimeoutError" || timeouts.has(error?.cause?.code ?? error?.code);
}

export function transportError(error, {health=false, action, args, read=false, opening=false, tool, signal}={}) {
  const reason = transportTimedOut(error,signal) ? "timeout" :
    signal?.aborted || error?.name === "AbortError" ? "cancelled" :
    (error?.cause?.code ?? error?.code) === "ECONNREFUSED" ? "refused" :
    error?.cause?.message === "unexpected redirect" ? "redirect" :
    error instanceof SyntaxError ? "invalid_response" : "disconnected";
  const note = {timeout:"等待超时",cancelled:"已取消",redirect:"拒绝重定向",refused:"连接被拒绝",invalid_response:"返回内容损坏",disconnected:"连接中断"}[reason];
  const stage = health ? "health" : read || readTeam.has(action) ? "read" : "write";
  const requestId = typeof args?.requestId === "string" && /^[\w.-]{1,100}$/.test(args.requestId) ? args.requestId : "";
  const lookup = stage === "write" && receipts.has(action) && requestId ?
    {action:"request_status",args:{operation:action,requestId}} : undefined;
  const message = health ? "本机中枢健康检查" + note + "，本次业务请求尚未发出。请稍后再查服务状态。" :
    stage === "read" ? "本次只读查询" + note + "。请稍后重读，不据此判断上一笔写入结果。" :
    opening ? "开窗结果未确认，请用原 requestId 查询 exo_open_status，勿重复新建。" :
    "写入结果未知，" + note + "。请先查原工单、蓝图或回执，勿盲目重发。" +
    (lookup ? "在原项目用 project-team.request_status 只读核对 " + JSON.stringify(lookup.args) :
      action === "report" ? "用 report_status 核对原编号。" :
      action === "artifact_write" ? "回读文件并用 artifact_check 核对原摘要。" :
      tool === "exo_send" || action === "send" ? "从原发件会话按原号查投递记录。" : "");
  return Object.assign(Error(message), {structuredContent:{
    ok:false,error:message,stage,reason,writeOutcome:stage==="health" ? "not_sent" : stage==="read" ? "none" : "unknown",
    ...(lookup ? {lookup} : {}),
  }});
}
export function toolTimeout(method,params) {
  const tool = params?.name, a = params?.arguments || {};
  if(tool==="exo_assist"){
    const sent=a.action==="start";
    const unknown=sent?"试做结果未确认，请用 exo_assist 的 status 在原会话查询原 projectKey 和 requestId，禁止换号重投。":
      "本机试做预览或只读查询超时。没有在此调用中发起模型请求。";
    return Object.assign(Error(unknown),{structuredContent:{ok:false,error:unknown,stage:sent?"write":"read",
      reason:"timeout",writeOutcome:sent?"unknown":"none",
      ...(sent&&typeof a.projectKey==="string"&&typeof a.requestId==="string"?
        {lookup:{tool,action:"status",projectKey:a.projectKey,requestId:a.requestId}}:{})}});
  }
  return transportError({name:"TimeoutError"}, {tool,action:a.action,args:a.args || a,opening:tool==="exo_open",
    read:method!=="tools/call" || ["exo_state","exo_receipt","exo_inbox","exo_open_status"].includes(tool)});
}
