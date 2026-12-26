const { test: register } = process.env.VITEST ? await import("vitest") : await import("node:test");
const test = process.env.VITEST
  ? (name, run) => register(name, ctx => run({ after: fn => ctx.onTestFinished(fn) }))
  : register;
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TimelineStore } from "../core/timeline.ts";
import { BlueprintStore } from "../parts/blueprint-board/blueprint.ts";
import { projectPendingQuestions, findQuestionHistory } from "../parts/blueprint-board/ticket-question-store.ts";
import { collectOpenDrafts } from "../parts/blueprint-board/preview-route.ts";
import { discardDraftInTimeline, unadoptDraftInStore } from "../parts/blueprint-board/blueprint-drafts.ts";
import { mobileWorkspaceState } from "./mobile-workspace-read.mjs";

function sample(t) {
  const dir=mkdtempSync(join(tmpdir(),"read-view-")), file=join(dir,"sample.jsonl");
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const timeline=new TimelineStore(file), blueprint=new BlueprintStore(dir);
  const add=(kind, data) => timeline.append({kind,data,actor:"human",topic:"alpha",summary:"demo"});
  const question=add("question",{questionId:"q",question:"Choose",options:["yes","no"]});
  const draft=add("draft",{evidence:{proof:"unchanged"}});
  const kernel={getChassis:()=>({timeline,getStateContributions:()=>({
    tickets:()=>({columns:{inReview:[]}}),
    questions:()=>projectPendingQuestions(timeline),
    blueprint:()=>({scratchpad:collectOpenDrafts(timeline)}),previews:()=>({versions:[]}),
  })}),listPendingMobileApprovals:()=>[]};
  return {timeline,blueprint,dir,file,add,question,draft,kernel};
}

test("mobile projection reads deep-frozen events without cloning the timeline or sharing mutable answers",t=>{
  const {timeline,blueprint,draft,add,kernel,dir}=sample(t);
  const view=timeline.readView();
  assert.ok(Object.isFrozen(view) && Object.isFrozen(view[0].data.options) && Object.isFrozen(view[1].data.evidence));
  timeline.readAll=()=>assert.fail("full timeline clone");
  const state=mobileWorkspaceState(kernel,dir,"attach");
  state.questions[0].options[0]="edited";
  state.blueprint.scratchpad[0].data.evidence.proof="edited";
  blueprint.listOpenDraftsForNode(timeline,"alpha")[0].data.evidence.proof="edited";
  const again=mobileWorkspaceState(kernel,dir,"attach");
  assert.equal(again.questions[0].options[0],"yes");
  assert.equal(again.blueprint.scratchpad[0].data.evidence.proof,"unchanged");
  assert.equal(view[1].data.evidence.proof,"unchanged");
  add("decision",{questionId:"q",answer:"yes",evidence:{proof:"yes"}});
  assert.equal(projectPendingQuestions(timeline).length,0);
  findQuestionHistory(timeline,"q").latestDecision.event.data.evidence.proof="edited";
  assert.equal(findQuestionHistory(timeline,"q").latestDecision.event.data.evidence.proof,"yes");
  discardDraftInTimeline(timeline,draft.id);
  assert.equal(collectOpenDrafts(timeline).length,0);
  unadoptDraftInStore(blueprint,timeline,{draftId:draft.id,reopenOnly:true});
  assert.equal(collectOpenDrafts(timeline)[0].id,draft.id);
});

test("replacing the file, then truncating it, invalidates question and scratchpad projections",t=>{
  const {timeline,dir,file,question}=sample(t);
  assert.equal(projectPendingQuestions(timeline)[0].questionId,"q");
  assert.equal(collectOpenDrafts(timeline).length,1);
  const swap=join(dir,"new.jsonl");
  writeFileSync(swap,JSON.stringify({...question,data:{questionId:"replacement"}})+"\n");
  renameSync(swap,file);
  assert.equal(projectPendingQuestions(timeline)[0].questionId,"replacement");
  assert.deepEqual(collectOpenDrafts(timeline),[]);
  writeFileSync(file,"");
  assert.deepEqual(projectPendingQuestions(timeline),[]);
});

test("legacy mutable timelines recompute even if readAll returns one array",t=>{
  const {timeline}=sample(t);
  const array=timeline.readAll(), legacy={readAll:()=>array};
  assert.equal(projectPendingQuestions(legacy).length,1);
  assert.equal(collectOpenDrafts(legacy).length,1);
  array.splice(0);
  assert.deepEqual(projectPendingQuestions(legacy),[]);
  assert.deepEqual(collectOpenDrafts(legacy),[]);
});
