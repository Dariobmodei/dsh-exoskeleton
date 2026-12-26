// Same words through both the legacy projection and the immutable source.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { reviewRecord, submissionRecord, taskRecord } from "../core/room-record.ts";
import { redactRoomPaths } from "../core/room-public.mjs";
import { makeFeed, makePeople } from "./project-room-feed.mjs";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

const workspaceDir=resolve("synthetic-room");
const event=(id,summary,data,kind="ticket")=>({id,kind,actor:"antigravity",workspaceDir,topic:"T-0002",
  recordedAt:"2026-12-24T12:00:00.000Z",summary,data});
const feed=events=>makeFeed({events,letters:[],roomEvents:[],people:makePeople(),workspaceDir});
test("新旧事件均隐去本机路径，保留相对文档、公开引用、正文尾句",()=>{
  const supported=["docs/tmp/demo.md","../home/check.txt","workspace/Users/case.md","./notes/guide.md",
    "https://example.invalid/home/case?lang=zh","https://example.invalid/archive/tmp/guide.pdf#v1",
    "https://example.invalid/path?dest=/tmp/archive","docs\\data\\guide.md"];
  const local=["C:\\Users\\private-user\\report.pdf","file:///C:/private-docs/proof.png","/Users/private-mac/photo.jpg",
    "/home/private-linux/fig.png","/tmp/local-only/file.txt","/mnt/local-drive/abc","\\\\private-share\\proof\\spec.doc",
    "C:\\Program Files\\private one\\file name.txt"];
  const text="开头。"+local.join("，")+"。保留此处。"+supported.join("，")+"。末段。";
  const words=redactRoomPaths(text);
  assert.equal(redactRoomPaths(words),words);
  const fresh=reviewRecord("v1",text,[],undefined,{id:"v1check"});
  const list=feed([event("legacy","QA fail "+text,{testedVersion:"v0",verdict:"fail"}),
    event("fresh","QA fail",{testedVersion:"v1",verdict:"fail",...fresh}),
    event("discuss",text,{protocol:"exo.project-team.v1",team:{action:"discuss",note:text}},"sync"),
    {...event("sync",text,{},"sync"),topic:"dialogue.chat"},
    event("private","QA private",{private:true}),event("phone","QA phone",{mobileTurn:"private"}),
    {...event("other","QA other",{}),workspaceDir:resolve("another-room")}]);
  assert.equal(list.length,4);
  for(const value of [fresh.roomRecord.text,...list.map(m=>m.text)]) {
    assert.equal((value.match(/本机路径已省略/g)||[]).length,local.length);
    assert.doesNotMatch(value,/private-|private one|local-only|local-drive/);
    for(const s of [...supported,"保留此处。","末段。"]) assert.ok(value.includes(s),s);
  }
  const old=list.find(m=>m.id==="legacy");
  assert.equal(old.record.origin,"summary");
  assert.match(old.text,/历史事件仅有摘要/);
  assert.doesNotMatch(old.text,/v1check/);
});

test("按同一工单版本恢复原话，切版和同名项目不能替换旧验收",()=>{
  const entries=[event("a","派工",{action:"dispatch",...taskRecord("校样","核对本次编号")})];
  for(const v of ["v1","v2"]) {
    entries.push(event("s-"+v,"交付",{action:"submit",deliveryVersion:v,...submissionRecord(v,"指南-"+v)}),
      event("r-"+v,"存档",{protocol:"exo.project-delivery.v1",deliveryVersion:v}),
      event("v-"+v,"QA 结论",{testedVersion:v,verdict:v==="v1"?"fail":"pass",
        ...reviewRecord(v,"原话-"+v,[],undefined,{id:"review-"+v,operations:["检查-"+v]})}));
  }
  const records=feed(entries);
  assert.equal(records.length,5);
  assert.ok(records.find(m=>m.id==="a").text.includes("核对本次编号"));
  for(const v of ["v1","v2"]) {
    const submitted=records.find(m=>m.id==="r-"+v),checked=records.find(m=>m.id==="v-"+v);
    assert.ok(submitted.text.includes("指南-"+v));
    assert.equal(checked.record.verificationId,"review-"+v);
    assert.ok(checked.text.includes("原话-"+v) && checked.text.includes("检查-"+v));
    assert.ok(!checked.text.includes(v==="v1"?"v2":"v1"));
  }
});
