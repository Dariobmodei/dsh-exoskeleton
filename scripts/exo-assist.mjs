#!/usr/bin/env node
import {homedir} from "node:os";
import {join} from "node:path";
import {runAssist} from "./assist-local.mjs";
import {models,ask,checkProject} from "./assist-host.mjs";
const help={
  how:"在已获机主授权的原会话内运行 node scripts/exo-assist.mjs plan，标准输入为一个 UTF-8 JSON 对象。先用 exo-team.mjs discover、resume 确认项目、方向和工单。",
  plan:["projectKey","workspaceDir","requestId","ticketId","ticketRef","directionRef","model","effort","question"],
  project:"项目没有方向时，先据机主明确指示用 direction 登记，再从本会话 align。请用项目内随附的命令行入口。旧版 Codex 插件可能未声明 assist_check。",
  selection:"确认授权后用 agy models 选正式 ID，例如 gemini-4-hydrogen-low 和 low。只支持一个独立的纯文字问题。",
  start:"检查预览后，给原参数补上 planRef 和 confirm=one_text_turn，改用 start。只有这一步会消耗模型额度。",
  status:["projectKey","requestId"],
  readOnly:"plan 仅核对并预览。status 仅在本机查原号。两者均不会启动试做。已登记但未确认时请保留原号。",
  boundaries:"请勿转交隐私材料。超时请用原号 status 核对，禁止自动换号重发。结果由原会话自行核实。不会改模型设置、代签收或发回信。"
};
async function main(){
  const action=process.argv[2];
  if(process.argv.length>3)throw Error("只接受动作名，请用标准输入传入参数。");
  if(!action||action==="--help"||action==="help")return help;
  const chunks=[];
  let size=0;
  for await(const chunk of process.stdin){
    size+=chunk.length;
    if(size>65536)throw Error("参数过长。");
    chunks.push(chunk);
  }
  let input;
  try{input=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)))}
  catch{throw Error("请输入一个有效的 UTF-8 JSON 对象。")}
  return runAssist(action,input,{env:process.env,home:process.env.EXOSKELETON_HOME||join(homedir(),".exoskeleton"),models,ask,checkProject});
}
try{console.log(JSON.stringify(await main()))}
catch(e){console.error(e.code?"本机操作未核实，请查原号 status，禁止自动重发。":e.message);process.exitCode=1}
