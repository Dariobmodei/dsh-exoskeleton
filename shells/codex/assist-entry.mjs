import { homedir } from "node:os";
import { join } from "node:path";
import { runAssist } from "./assist-local.mjs";
import { ask, models } from "./assist-host.mjs";

const str = { type: "string", minLength: 1 };
export const assistFields = {
  action: { ...str, enum: ["plan","start","status"] },
  projectKey: { ...str, pattern: "^[a-f0-9]{16}$" },
  requestId: { ...str, maxLength: 96, pattern: "^[A-Za-z0-9_.:-]+$" },
  workspaceDir: str, ticketId: str, ticketRef: str, directionRef: str,
  question: { ...str, maxLength: 6000 },
  model: { ...str, maxLength: 99 },
  effort: { ...str, enum: ["none","low","medium","high","xhigh","max"] },
  planRef: { ...str, pattern: "^[a-f0-9]{64}$" },
  confirm: { ...str, enum: ["one_text_turn"] },
};

// No shell commands, plugin paths or host identities come from an MCP request.
// A local receipt can still be read if the daemon is not currently running.
export async function assistCall({action,...input}, checkProject, signal, local = {models,ask}, env = process.env) {
  if(!env.CODEX_THREAD_ID || env.ANTIGRAVITY_CONVERSATION_ID)
    throw Error("请从唯一的 Codex 原会话使用此入口。反重力请在其原会话使用随包客户端。");
  const home=env.EXOSKELETON_HOME||join(homedir(),".exoskeleton");
  const check=()=>{if(signal?.aborted)throw Error("已取消本次试做，请按原号查回。")};
  try {
    check();
    return await runAssist(action,input,{
      home,env,models:async()=>{check();return local.models()},
      checkProject:async args=>{
        check();
        const receipt=await checkProject(args);
        check();
        return receipt;
      },
      ask:async args=>{check();return local.ask(args)},
    });
  } catch(error) {
    if(error?.code)throw Error("本机状态未核实。请用 exo_assist 的 status 查询原 projectKey 和 requestId，禁止自动重投。");
    throw error;
  }
}
