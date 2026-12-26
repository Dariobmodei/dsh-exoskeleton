// Read-only review projections over synthetic records. No host or file access.
import assert from "node:assert/strict";
import * as states from "./review-state.mjs";
import { handover, overview } from "./handover.mjs";
const { test }=process.env.VITEST?await import("vitest"):await import("node:test");
const {reviewState}=states;
const card=(verdict="fail",version="v1",testedVersion="v1",column="in-review")=>({
  ticketId:"T-0001",nodeId:"proof",createdAt:"2026-12-01T00:00:00Z",deliveryVersion:version,
  deliveredBy:"codex",title:"印刷校样",executionMode:"participants",column,
  ...(verdict?{lastVerification:{id:"V-001",actor:"antigravity",testedVersion,verdict}}:{})});
const view=(item,events=[])=>{
  const cols={backlog:[],inProgress:[],inReview:[],done:[]};
  cols[({"in-review":"inReview","in-progress":"inProgress"})[item.column]||item.column].push(item);
  const s={workspaceDir:"synthetic",blueprint:{nodes:[]},tickets:{columns:cols}};
  return overview({timeline:{readAll:()=>events},team:{claims:new Map(),directions:new Map()}},s);
};
function inspect(item,more={}) {
  const t={ticketId:item.ticketId,meta:item,column:item.column,integrity:"matched",directionCurrent:true,
    stale:item.column==="in-progress"||item.lastVerification?.testedVersion!==item.deliveryVersion,
    currentPass:false,...more};
  t.reviewState=reviewState(item,t);
  return handover(view(item),t);
}
test("初验、同版失败、受阻与未覆盖各自说明，不把列名等同验收",()=>{
  assert.equal(reviewState(card(null,null,null,"backlog")).state,"not_submitted");
  assert.equal(reviewState(card(null)).state,"awaiting_review");
  for(const [verdict,state] of [["fail","failed"],["blocked","blocked"],["unverified","unverified"]]){
    const item=card(verdict),review=view(item).summary.reviewState;
    assert.equal(review.state,state);assert.equal(review.historical,false);
    assert.equal(review.lastVerdict,verdict);assert.equal(review.deliveryVersion,"v1");
    assert.equal(review.reviewId,"V-001");assert.equal(review.verifiedPass,false);
  }
});

test("新提交保留四类旧结论和测试版本，不能承接旧阻塞或通过",()=>{
  for(const [verdict,phrase] of [["pass","旧版曾通过"],["fail","旧版曾退回"],["blocked","旧版曾受阻"],["unverified","旧版未完成验收"]]){
    const item=card(verdict,"v2"),h=inspect(item);
    assert.equal(h.reviewState.state,"awaiting_retest");assert.equal(h.reviewState.historical,true);
    assert.ok(h.reviewState.label.includes(phrase));assert.ok(h.fact.includes(h.reviewState.label));
    assert.equal(h.lastConclusion.verdict,verdict);assert.equal(h.lastConclusion.historical,true);
    assert.equal(h.lastConclusion.testedVersion,"v1");assert.equal(h.deliveryVersion,"v2");
    assert.equal(h.blocked,false);assert.equal(h.blocker,null);assert.equal(h.currentPass,false);
  }
});
test("旧数据缺少实测版本或标记失效时不能宣称本版通过",()=>{
  for (const t of [null,undefined,"v1"]) {
    const item=card("pass","v1","v1","done");
    item.lastVerification.testedVersion=t;
    if(t)item.lastVerification.staleForCurrentVersion=true;
    const r=reviewState(item,{currentPass:true,directionCurrent:true,integrity:"matched"});
    assert.equal(r.historical,true);assert.equal(r.verifiedPass,false);
  }
});
test("同版记录只由已核对的详情升级为有效，不扩散到其他候选",()=>{
  const item=card("pass","v1","v1","done"),brief=view(item).summary;
  assert.equal(brief.reviewState.state,"recorded_pass");
  assert.equal(brief.reviewState.verifiedPass,false);
  const h=inspect(item,{currentPass:true}),other={ticketId:"T-0002",phase:"待核对",reviewState:{state:"no_record"}};
  const raw={...brief,candidates:[...brief.candidates,other]};
  const snap=structuredClone(raw);
  const adjusted=states.checkedSummary(raw,h);
  assert.deepEqual(raw,snap);
  assert.equal(adjusted.phase,h.phase);assert.equal(adjusted.next,h.next);
  assert.equal(adjusted.reviewState.verifiedPass,true);
  assert.equal(adjusted.candidates[0].reviewState.state,"independent_pass");
  assert.deepEqual(adjusted.candidates[1],other);
  assert.equal(states.checkedSummary(raw,{...h,ticketId:"T-0002"}),raw);
  assert.equal(states.checkedSummary(raw,{...h,deliveryVersion:"v2"}),raw);
});
test("送验后文件漂移、记录缺失与方向更新，旧通过只作历史",()=>{
  const item=card("pass","v1","v1","done");
  for(const integrity of ["changed","unavailable","unbound"]){
    const h=inspect(item,{integrity,reason:"raw OS error",stale:true});
    assert.equal(h.reviewState.state,"files_changed");assert.equal(h.lastConclusion.historical,true);
    assert.ok(h.blocked&&!h.currentPass);assert.match(h.blocker,/原件/);
    assert.doesNotMatch(h.blocker,/raw OS error|^changed$|^unavailable$/);
  }
  assert.equal(reviewState(item,{directionCurrent:false}).state,"basis_changed");
  const pending=card(null);
  assert.doesNotMatch(reviewState(pending,{integrity:"changed"}).label,/之前的结论/);
});
test("本次已核验的漂移同步至同一工单的待验列表、候选、摘要和下一步",()=>{
  const item=card("fail","v2"),summary=view(item).summary;
  const h=inspect(item,{integrity:"changed",reason:"changed"});
  const linked=states.checkedSummary(summary,h);
  for(const r of [linked,...linked.candidates,...linked.pendingReviews]){
    assert.equal(r.reviewState.state,"files_changed");
    assert.equal(r.phase,h.phase);
    if("blocked" in r)assert.equal(r.blocked,true);
  }
  assert.equal(linked.next,h.next);
  assert.equal(summary.reviewState.state,"awaiting_retest");
  assert.equal(summary.blocked,false);
});
test("返工时正常修改旧文件不会制造新的失败或阻塞",()=>{
  const h=inspect(card("fail","v1","v1","in-progress"),{integrity:"changed"});
  assert.equal(h.phase,"返工中");assert.equal(h.reviewState.state,"reworking");
  assert.equal(h.lastConclusion.historical,true);assert.equal(h.blocker,null);assert.equal(h.blocked,false);
});
test("可见警示去除验收文档的渲染头，核对原文仍保留全部单外项目",()=>{
  const reviewMd="verdict: fail\r\nmissing_blocks: []\r\n\r\n编号 440 不符。\r\n\r\n## 本单以外或另验的范围\r\n\r\n- 装订另验";
  const h=inspect(card("fail"),{reviewMd});
  assert.equal(h.blocker,"编号 440 不符。");
  assert.match(reviewMd,/装订另验/);
});
