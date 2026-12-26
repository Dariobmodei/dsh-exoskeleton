import {mkdir,lstat,realpath,readFile,writeFile} from "node:fs/promises";
import {join,isAbsolute,resolve} from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import {sha,uuid,chooseModel,checkSelection,publicResult,publicText,preface,must} from "./assist-protocol.mjs";
import {projectKey,same} from "./runtime.mjs";

const exact=(o,fields)=>must(o && typeof o==="object" && !Array.isArray(o) &&
  Object.keys(o).every(k=>fields.includes(k)) && fields.every(k=>Object.hasOwn(o,k)),
  "请按帮助填写参数，不可指定宿主身份、命令、文件或额外选项。");
export function origin(env) {
  const ids=[["codex",env.CODEX_THREAD_ID],["antigravity",env.ANTIGRAVITY_CONVERSATION_ID]].filter(([,v])=>v);
  const child=["PARENT_CONVERSATION_ID","PARENT_SESSION_ID","PARENT_AGENT_ID","SUBAGENT_ID","SUBAGENT_SESSION_ID",
    "SUBAGENT_TYPE","SUBAGENT_ROLE"].some(key=>env["ANTIGRAVITY_"+key]?.trim()) ||
    !/^(?:0|false|no|off)?$/i.test(env.ANTIGRAVITY_IS_SUBAGENT?.trim()||"");
  must(ids.length===1 && uuid(ids[0][1]) && !child,"请从唯一的 Codex 或反重力原会话使用，不可代填身份或从子任务转发。");
  return {actor:ids[0][0],actorRef:sha(JSON.stringify(ids[0]))};
}
const now=()=>new Date().toISOString();
async function inspect(file,attempt=0) {
  const st=await lstat(file).catch(e=>{if(e.code!=="ENOENT")throw e});
  if(!st)return;
  must(st.isFile() && !st.isSymbolicLink() && st.nlink===1 && st.size<=100000,
    "本机凭据无法核对，禁止自动重投。");
  // Another caller can see an exclusively created file before writeFile closes.
  // Only re-read the small local record. Never retry the external operation.
  try { return JSON.parse(await readFile(file,"utf8")) }catch {
    if(!st.size && attempt<3){
      await wait(15*(attempt+1));
      return inspect(file,attempt+1);
    }
    throw Error("本机凭据不完整，保留原号稍后查回。");
  }
}
function visible(record,replay) {
  const {actorRef, ...receipt}=record;
  return {...receipt,replay,launched:replay?false:record.state==="answered"?true:null,
    independent:true,automaticRetry:false,readConfirmed:false,reviewed:false,
    note:"仅供发起者参考。独立试做没有签收或验收效力，选型确认不等同于实际执行档位凭据。"};
}
async function ledger(home,key,create) {
  must(typeof home==="string"&&isAbsolute(home),"请核对本机外骨骼数据目录。");
  let dir=resolve(home);
  for(const part of ["","tape","assist-v1"]){
    dir=join(dir,part);
    if(create && part)await mkdir(dir,{mode:0o700}).catch(e=>{if(e.code!=="EEXIST")throw e});
    const stat=await lstat(dir).catch(e=>{if(e.code!=="ENOENT")throw e});
    if(!stat && !create)return null;
    must(stat?.isDirectory() && !stat.isSymbolicLink() && same(await realpath(dir),dir),
      "请核对本机外骨骼目录，拒绝链接。");
  }
  return {pending:join(dir,key+".intent.json"),final:join(dir,key+".receipt.json")};
}
const note="本机凭据与请求不符，请用原会话和原号查回，不自动重投。";
const digest=v=>typeof v==="string" && /^[a-f0-9]{64}$/.test(v);
const time=v=>typeof v==="string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString()===v;
const matches=(v,canonical)=>!!v && Object.keys(v).length===Object.keys(canonical).length &&
  Object.entries(canonical).every(([k,value])=>v[k]===value);
const reasons=new Set(["host_interrupted","timeout","host_error","write_error","stream_error","output_limit",
  "unexpected_stream","unexpected_event","invalid_payload","wrong_run","invalid_start","different_model",
  "different_effort","missing_start","non_text_step","no_public_result","conflicting_result","host_exit",
  "incomplete","invalid_receipt"]);
// Project only the allowlisted public fields. In particular a child error,
// stderr or extra result property must never overwrite an original identity.
function outcome(task,result) {
  const runRef=digest(result?.runRef)?result.runRef:null;
  const selectedModel=runRef && result.selectedModel===task.requestedModel?task.requestedModel:null;
  const selectedEffort=selectedModel && result.selectedEffort===task.requestedEffort?task.requestedEffort:null;
  const success=result?.state==="answered" && result.reason==="one_public_result" && publicResult(result) &&
    selectedModel && (result.selectedEffort==null || selectedEffort) && result.turns===1 &&
    publicText(result.answer) && result.answerSha256===sha(result.answer);
  const reason=result?.state==="unknown" && reasons.has(result.reason)?result.reason:"invalid_receipt";
  return {state:success?"answered":"unknown",reason:success?"one_public_result":reason,
    selectedModel,selectedEffort,executionModel:null,executionEffort:null,runRef,
    ...(success?{answer:result.answer,answerSha256:result.answerSha256,turns:1}:{}),
    readConfirmed:false,reviewed:false};
}
async function existing(path,who,ref,identity) {
  if(!path)return;
  let intent=await inspect(path.pending);
  const final=await inspect(path.final);
  if(intent===undefined&&final===undefined)return;
  if(intent===undefined)intent=await inspect(path.pending);
  const {ticketId,ticketRef,directionRef,requestedModel,requestedEffort,questionSha256,inputSha256,startedAt}=intent||{};
  must(time(startedAt) && digest(questionSha256) && digest(inputSha256) &&
    typeof ticketId==="string" && /^T-\d{4,12}$/.test(ticketId) &&
    [ticketRef,directionRef].every(v=>typeof v==="string" && /^[a-f0-9]{24}$/.test(v)),note);
  checkSelection(requestedModel,requestedEffort);
  const task={projectKey:identity.projectKey,requestId:identity.requestId,ticketId,ticketRef,directionRef,
    ...who,requestedModel,requestedEffort,questionSha256,inputSha256};
  const planRef=sha(JSON.stringify(task));
  must(matches(intent,{...task,planRef,state:"reserved",startedAt}) && (!ref || ref===planRef),note);
  if(final===undefined)return visible({...intent,state:"unconfirmed",
    reason:"已登记，尚无最终凭据。进程可能仍在运行，请仅按原号查回。"},true);
  must(time(final?.finishedAt) && matches(final,{...intent,...outcome(task,final),finishedAt:final.finishedAt}),note);
  return visible(final,true);
}
const identityFields=["projectKey","requestId"];
export async function runAssist(action,p,host) {
  const start=action==="start";
  must(["plan","status","start"].includes(action),"仅接受 plan、start 或 status。");
  exact(p,action==="status"?identityFields:[...identityFields,"workspaceDir","ticketId","ticketRef",
    "directionRef","question","model","effort",...(start?["planRef","confirm"]:[])]);
  const {requestId,projectKey:key}=p,who=origin(host.env);
  must(typeof key==="string" && /^[\da-f]{16}$/.test(key) && typeof requestId==="string" &&
    /^[\w.:-]{1,96}$/.test(requestId),"请用完整项目指纹和稳定的请求号。");
  const ledgerKey=sha(JSON.stringify([key,requestId]));
  let path=await ledger(host.home,ledgerKey,false);
  if(action==="status"){
    const saved=await existing(path,who,null,p);
    return saved||{state:"not_found",projectKey:key,requestId,launched:false,automaticRetry:false,
      readConfirmed:false,reviewed:false,note:"本机未查到原号。本次查询未启动试做，请勿据此自动补发。"};
  }
  const {workspaceDir,ticketId,ticketRef,directionRef,question,model,effort}=p;
  must(typeof workspaceDir==="string" && isAbsolute(workspaceDir) && projectKey(workspaceDir)===key &&
    typeof ticketId==="string" && /^T-\d{4,12}$/.test(ticketId) &&
    [ticketRef,directionRef].every(x=>typeof x==="string"&&/^[a-f0-9]{24}$/.test(x)),
    "请核对项目指纹、工作区、方向和工单版本。");
  must(typeof question==="string" && !!question.trim() && question.length<=6000 && question.isWellFormed() &&
    !/[\0-\x08\x0b\x0c\x0e-\x1f]/.test(question),"只接受不超过 6000 字的纯文字问题。");
  checkSelection(model,effort);
  const task={projectKey:key,requestId,ticketId,ticketRef,directionRef,...who,
    requestedModel:model,requestedEffort:effort,questionSha256:sha(question),inputSha256:sha(preface+question)};
  const planRef=sha(JSON.stringify(task));
  if(start)must(p.planRef===planRef && p.confirm==="one_text_turn",
    "请先核实本次预览和机主授权，确认仅一次纯文字试做。");
  const previous=await existing(path,who,planRef,p);
  if(previous)return previous;
  const validate=async()=>{
    const check=await host.checkProject({workspaceDir,ticketId,ticketRef,directionRef});
    must(check?.eligible===true && check.launched===false && check.action==="assist_check" &&
      check.actor===who.actor && check.actorRef===who.actorRef && check.alignmentScope==="session" &&
      check.workspaceDir===workspaceDir && check.directionRef===directionRef &&
      check.ticketId===ticketId && check.ticketRef===ticketRef,
      "发起者或项目状态不匹配，未启动试做。");
  };
  await validate();
  chooseModel(model,effort,await host.models());
  if(!start)return {state:"preview",launched:false,actor:who.actor,projectKey:key,ticketId,ticketRef,directionRef,
    model,effort,requestId,question,planRef,instructions:preface,
    next:"在机主授权范围内，仅主动选择一次时再用 start 原参数附 planRef 与 confirm=one_text_turn。",
    disclosure:"一次独立反重力 CLI 调用，会消耗订阅。仅发送题面及固定说明，不自动附带原会话、工单内容或任何文件。"};
  path=await ledger(host.home,ledgerKey,true);
  // The directory query can run for seconds. Bind the current policy, direction
  // and deliverable again before reserving a chargeable attempt.
  await validate();
  const record={...task,planRef,state:"reserved",startedAt:now()};
  try { await writeFile(path.pending,JSON.stringify(record),{flag:"wx",mode:0o600,flush:true}) }
  catch(e){
    if(e.code==="EEXIST")return (await existing(path,who,planRef,p))||{state:"unconfirmed",requestId,launched:false,automaticRetry:false};
    throw e;
  }
  let result;
  try { result=await host.ask({question,model,effort}) }
  catch { result={state:"unknown",reason:"host_interrupted"} }
  const final={...record,...outcome(task,result),finishedAt:now()};
  await writeFile(path.final,JSON.stringify(final),{flag:"wx",mode:0o600,flush:true});
  return visible(final,false);
}
