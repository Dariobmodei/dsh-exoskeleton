import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

/** Static editor guidance only. No shell interpolation of a workspace or message. */
export function projectAccessHint(client) {
  const sibling=name=>{
    if(typeof client!=="string"||!isAbsolute(client)||basename(client)!=="exo-team.mjs")return;
    const file=join(dirname(client),name);
    return existsSync(file)?file:undefined;
  };
  const assist=sibling("exo-assist.mjs"),source=sibling("exo-source.mjs");
  return {
    organId: "project-team", entry: "exo_organ", client,
    discover: "新版 exo_organ 可用 project-team.discover。若工具列表只有四项或仅允许 wb_plan，按 firstRead 运行随包客户端。",
    legacy: "旧壳从 exo_inbox({}) 的 projectAccess 找到 client。留在原会话执行 node，参数按 firstRead.args 分开传入，标准输入用 UTF-8 JSON。空对象只列项目，已知原件的项目指纹可直接传 projectKey 与可选 ticketId。先核对 actor 和 alignmentScope。旧版客户端无 catchup 时先 discover，再按明确的 workspaceDir 读 status、resume。不要用临时目录试 state，不得代填身份。",
    firstRead: { program: "node", args: [client, "catchup"], stdin: {}, optionalFields:["projectKey","ticketId"],
      readOnly: true, scopes: ["select","ready"] },
    ...(assist?{assist:{
      tool:"exo_assist",program:"node",args:[assist,"plan"],help:[assist,"--help"],
      stdinFields:["workspaceDir","projectKey","ticketId","ticketRef","directionRef","requestId","model","effort","question"],
      planOnly:true,status:[assist,"status"],statusFields:["projectKey","requestId"],
      limits:"仅在本机原会话明确获准时，单独用 start 原参数加 planRef 和 confirm=one_text_turn。只有 start 消耗订阅。超时只查原号。"
    }}:{}),
    ...(source?{source:{
      program:"node",args:[source,"--help"],freeze:[source,"freeze"],verify:[source,"verify"],
      limits:"仅复核本机明确选择的相对路径，不能上传工程、凭据或私人目录。"
    }}:{}),
    capabilities: ["discover","status","resume","history","inbox","ack","send","reply","wake","invite","finding",
      "submit","review","request_status","seat_plan","seat_send","seat_receipt",
      "room_history","room_context","room_send","room_ack","report_devices","report","report_status","report_cancel"]
  };
}
