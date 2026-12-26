const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { nativeHistoryPage } from "./native-history.mjs";
import { getSessionHistory } from "./session-visible-history.mjs";
import { mountSessionRelayRoutes } from "./session-relay.mjs";
import { historyPath, mountDshHistory, historySessions } from "../loader/dsh-visible-history.js";
import { createDshHistoryReader } from "../loader/host-config.js";

const workspaceDir = resolve("fixtures", "one", "shared"), other = resolve("fixtures", "two", "shared");
const target = { hostId: "dsh", sessionId: "synthetic:s1", workspaceDir };
const row = (pos, text = String(pos)) => ({ pos, role:"assistant", phase:"final_answer", text });
const packet = (rows, patch) => ({ ok:true, ...target, rows, ...patch });
const original = m => m.text.replace(/^【分段 \d+\/\d+】\n/, "");
const reject = result => { assert.equal(result?.ok, false); assert.deepEqual(result.messages, []); };

test("the public DSH route and standalone relay provide the selected public history, never execute", async t => {
  const home = await mkdtemp(join(tmpdir(), "exo-dsh-test-"));
  const after = fn=>t.after ? t.after(fn) : t.onTestFinished(fn);
  after(() => rm(home, { force:true, recursive:true }));
  let route, calls = 0;
  const live = { id:target.sessionId, cwd:workspaceDir };
  let agents = [{session: live}];
  const events = Array.from({length:56}, (_, seq) => ({seq, type:"assistant/message",
    data:{message:{ role:"assistant", content:[{type:"text",text:"消息 " + seq},{type:"tool-call", arguments:"private"}] }} }));
  const controller = { page: async (opts, signal) => {
    calls++;
    assert.equal(opts.sessionId, target.sessionId);
    assert.equal(opts.maxMessages, 64);
    assert.ok(signal instanceof AbortSignal);
    return {state:{sessionId:target.sessionId, cwd:workspaceDir},
      output:{records:events.filter(m=>m.seq <= (opts.throughSeq ?? 999)), hasMore:false}};
  }};
  mountDshHistory({ register:r=>{route=r;} }, {
    isLoopbackReq: req => req.socket.remoteAddress === "127.0.0.1",
    sendJson: (res,status,data)=>{res.statusCode=status;res.end(JSON.stringify(data));},
    readBody: async req => { const body = []; for await (const chunk of req) body.push(chunk); return JSON.parse(Buffer.concat(body)); },
    sessions: id=>historySessions({list:()=>agents},id), runtime: ()=>createDshHistoryReader(controller),
  });
  const http = createServer((req,res) => {
    if (req.url !== historyPath) {res.statusCode=404;res.end();return;}
    void route.handler(req,res);
  });
  http.listen(0,"127.0.0.1");
  await once(http,"listening");
  after(async () => { const closed=once(http,"close");http.close();http.closeAllConnections();await closed; });
  const url = "http://127.0.0.1:" + http.address().port + historyPath;
  const shell = {hostId:"dsh",connected:true,provides:[
    {id:"session.list",endpoint:url.replace(/\/history$/,"")},
    {id:"session.history",endpoint:url},
  ]};
  let shells = [shell];
  const relay = mountSessionRelayRoutes({register:()=>()=>{}}, {exoHome:home,getConnectedShells:()=>shells,codexReturnEnabled:false});
  after(()=>relay.dispose());
  const api = {sessionRelay:relay,dirs:[workspaceDir,other]};
  const selected = cursor=>getSessionHistory({...target,cursor},api);
  for (const headers of [{origin:"http://localhost"}, {"x-real-ip":"127.0.0.1"}, {"x-forwarded-for":"127.0.0.1"}]) {
    const r = await fetch(url,{method:"POST",body:JSON.stringify(target),headers:{...headers,"content-type":"application/json"}});
    assert.equal(r.status,403);
    await r.text();
  }
  assert.equal(calls,0);
  let list = [], cursor;
  for(let i=0;i<4;i++) {
    const result=await selected(cursor);
    assert.equal(result.scope,"native");
    assert.ok(!JSON.stringify(result).includes("private"));
    assert.ok(result.messages.length <= 24);
    list.unshift(...result.messages.map(m=>m.text));
    cursor=result.nextCursor;
    if(!cursor) break;
  }
  assert.deepEqual(list, events.map(e=>"消息 "+e.seq));
  assert.equal(calls,3);
  agents.push({session:{id:target.sessionId,cwd:other}});
  reject(await selected());
  agents = [{session:live}];
  reject(await getSessionHistory({...target,workspaceDir:other},api));
  assert.equal(calls,3);
  for (shells of [[], [shell,shell], [{...shell,connected:false}], [{...shell,provides:shell.provides.slice(0,1)}]]) {
    assert.equal(await relay.readDshHistory(target), null);
  }
  assert.equal(calls,3);
  shells=[shell];
  const beforeChange=await selected();
  agents=[{session:{...live}}];
  reject(await selected(beforeChange.nextCursor));
  assert.equal(calls,5);
});

test("a full anchor-only packet continues at the next lower position once its visible segments are exhausted", async () => {
  const calls = [];
  const big = "中".repeat(37000) + "🎯";
  const reader = async ({through}) => {
    calls.push(through);
    return through < 5 ? packet([row(2,"前文")]) : packet([row(5,big)], {earlier:true});
  };
  const first = await nativeHistoryPage(target,reader);
  assert.equal(first.messages.map(original).join(""),big);
  const second = await nativeHistoryPage({...target,cursor:first.nextCursor},reader);
  assert.deepEqual(second.messages.map(m=>m.text), ["前文"]);
  assert.deepEqual(calls,[undefined,5,4]);
  assert.equal(second.nextCursor, undefined);
});

test("rejects source or current row changes, malformed visible records, and a reader ignoring through", async () => {
  const rows = Array.from({length:27},(_,i)=>row(i));
  const {nextCursor} = await nativeHistoryPage(target,async()=>packet(rows));
  const previous={...target,cursor:nextCursor};
  for (const p of [packet(rows),packet([row(3,"changed")]),packet([row(3)],{workspaceDir:other}),
    packet([row(3)],{sessionId:"other"}),packet([row(3)],{hostId:"antigravity"}),packet([row(3),row(3)])]) {
    reject(await nativeHistoryPage(previous,async()=>p));
  }
  for (const patch of [{role:"developer"}, {phase:"analysis"}, {hidden:true}, {private:true}, {visible:false},
    {recipient:"tools.read",arguments:"private"}, {metadata:{internal:true}}, {channel:"analysis"}]) {
    reject(await nativeHistoryPage(target,async()=>packet([{...row(1),...patch}])));
  }
  reject(await nativeHistoryPage(previous,async()=>null));
  reject(await nativeHistoryPage({...previous,workspaceDir:other},async()=>packet([row(3)], {workspaceDir:other})));
});

test("long messages retain Unicode, line breaks, code and every segment after new arrivals", async ()=>{
  const long = "中".repeat(12999)+"🎯\n"+"abc中文🎉".repeat(50000)+"\nfinish";
  const records=[row(10,"opening"),row(23,long)];
  const reader=async ({through})=>packet(records.filter(r=>r.pos <= (through ?? Infinity)));
  const messages=[];
  let cursor;
  for (let n=0;n<10;n++) {
    const result=await nativeHistoryPage({...target,cursor},reader);
    assert.equal(result.ok,true);
    assert.ok(!result.messages.some(m=>m.text.includes("\uFFFD")));
    assert.ok(result.messages.length<=24);
    if (!cursor) records.push(row(40,"new"));
    messages.unshift(...result.messages);
    cursor=result.nextCursor;
    if (!cursor) break;
  }
  assert.equal(cursor,undefined);
  assert.equal(new Set(messages.map(m=>m.id)).size,messages.length);
  assert.ok(messages.map(original).join("")==="opening"+long);
});

test("forwards validated public attachments on first segment only and rejects localPath or malformed attachments", async () => {
  const validAtt = [{ name: "shot.jpg", kind: "image", sizeBytes: 1024, mediaToken: "sm_" + "a".repeat(32) }];
  const big = "中".repeat(37000);
  const okPage = await nativeHistoryPage(target, async () => packet([
    { pos: 1, role: "user", phase: "user", text: big, attachments: validAtt },
  ]));
  assert.equal(okPage.ok, true);
  assert.ok(okPage.messages.length > 1);
  assert.deepEqual(okPage.messages[0].attachments, validAtt);
  assert.equal(Object.hasOwn(okPage.messages[1], "attachments"), false);

  // Reject any attachment containing localPath, path traversal in name, or invalid mediaToken
  for (const badAtt of [
    [{ ...validAtt[0], localPath: "C:\\Users\\secret\\shot.jpg" }],
    [{ ...validAtt[0], name: "../secret.jpg" }],
    [{ ...validAtt[0], name: "a/b.jpg" }],
    [{ ...validAtt[0], mediaToken: "not-a-token" }],
    [{ ...validAtt[0], kind: "executable" }],
    [],
  ]) {
    reject(await nativeHistoryPage(target, async () => packet([
      { pos: 2, role: "user", phase: "user", text: "hi", attachments: badAtt },
    ])));
  }
});
