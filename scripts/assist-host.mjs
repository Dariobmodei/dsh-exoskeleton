// The CLI and the installed Codex plugin share the same on-disk protocol.
export * from "../shells/codex/assist-host.mjs";
import {fileURLToPath} from "node:url";
import {invoke} from "../shells/codex/assist-host.mjs";
import {must} from "./assist-protocol.mjs";
const team=fileURLToPath(new URL("./exo-team.mjs", import.meta.url));
export async function checkProject({workspaceDir,directionRef,ticketId,ticketRef}) {
  const input=JSON.stringify({workspaceDir,directionRef,ticketId,ticketRef});
  const r=await invoke(process.execPath,[team,"assist_check"],{env:process.env,input,timeout:30000});
  must(r.text,"未启动试做。请用 project-team resume 核对工单、方向和当前策略。尚无方向时先用 direction 记录机主明确给出的方向，再由本会话用 align 对齐。");
  try { return JSON.parse(r.text) } catch { throw Error("未得到有效项目回执，未启动试做。") }
}
