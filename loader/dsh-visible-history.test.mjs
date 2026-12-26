const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import { resolve } from "node:path";
import * as history from "./dsh-visible-history.js";
import * as config from "./host-config.js";

const sid = "dsh:test.1", ws = resolve("sample", "one", "same"), other = resolve("sample", "two", "same");
const selected = { sessionId: sid, workspaceDir: ws };
const matching = { id: sid, workspaceDir: ws };
const msg = (seq, content = "visible", patch = {}) => ({ seq, type: "assistant/message", data: {
  message: { role: "assistant", content, ...patch } } });
const user = (seq, text, kind) => ({ seq, type: "user/message", data: { message: {
  role: "user", content: text, source: { kind },
} } });
const page = (records, patch = {}) => ({ ...selected, records, hasMore: false, ...patch });
const ctx = (visibleEvents, sessions = () => [matching]) => ({ sessions, runtime: () => ({ visibleEvents }) });
const read = (data, args = selected) => history.readDshHistory(args, ctx(async () => data));
function refused(result) {
  assert.equal(result.ok, false);
  assert.equal(result.reason, "session_mismatch");
  assert.equal(result.rows, undefined);
}

test("keeps the previous page at both local response limits even when the provider is exhausted", async () => {
  const many = Array.from({ length: 41 }, (_, i) => msg(i));
  const first = await read(page(many));
  assert.equal(first.earlier, true);
  assert.deepEqual(first.rows.map(r => r.pos), many.slice(1).map(e => e.seq));
  assert.equal((await read(page(many.slice(1)))).earlier, false);
  const large = "中".repeat(550000);
  const limited = await read(page([msg(0, large), msg(1, large)]));
  assert.equal(limited.earlier, true);
  assert.deepEqual(limited.rows.map(r => r.pos), [1]);
  const nearLimit = await read(page([msg(0, "x".repeat(3 * 1024 * 1024 - 128)), msg(1, "x".repeat(1024))]));
  assert.equal(nearLimit.earlier, true);
  assert.deepEqual(nearLimit.rows.map(r => r.pos), [1]);
  const huge = await read(page([msg(3), msg(4, "x".repeat(3 * 1024 * 1024 + 1))]));
  assert.equal(huge.skipped, true);
  assert.deepEqual(huge.rows.map(r => r.pos), [3]);
});

test("only the original human text, progress and public assistant answer pass through", async () => {
  const content = "用户\n\u0060\u0060\u0060js\n42\n\u0060\u0060\u0060";
  const result = await read(page([
    user(1, content, "human"),
    msg(2, [{ type: "text", text: "公开进度" }, { type: "thinking", text: "private" },
      { type: "text", text: "private", metadata: { visibility: "private" } },
      { type: "tool-call", text: "private", arguments: { prompt: "private" } },
      { type: "text", text: "private", channel: "analysis" }], { phase: "commentary" }),
    ...["time-context", "system-reminder", "user-approval", "workbench-sync-pulse", "tool", "subagent"]
      .map((kind, i) => user(i + 3, "private", kind)),
    msg(9, "private", { metadata: { hidden: true } }),
    msg(10, "private", { source: { kind: "tool-result" } }),
    msg(11, "private", { type: "reasoning" }),
    msg(12, "private", { recipient: "tools.read", arguments: "private" }),
    msg(13, { type: "tool-call", text: "private" }, { text: "private" }),
    msg(14, "private", { visible: false }),
    msg(15, "private", { role: "system" }),
    msg(16, "private", { private: true }),
    msg(17, "已完成", { source: { provider: "model" } }),
  ]));
  assert.deepEqual(result.rows, [
    { pos: 1, role: "user", phase: "user", text: content },
    { pos: 2, role: "assistant", phase: "commentary", text: "公开进度" },
    { pos: 17, role: "assistant", phase: "final_answer", text: "已完成" },
  ]);
  assert.ok(!JSON.stringify(result).includes("private"));
});

test("rejects mixed pages, records, nested messages, identities, positions or individual text blocks", async () => {
  for (const packet of [
    page([msg(1)], { sessionId: "different" }),
    page([msg(1)], { state: { cwd: other } }),
    { ...selected, output: { ...selected, workspaceDir: other, records: [msg(1)] } },
    page([{ ...msg(1), sessionId: "other" }]),
    page([{ event: { ...msg(1), cwd: other } }]),
    page([msg(1, "x", { sessionId: "other" })]),
    page([msg(1, [{ type: "text", text: "x", sessionId: "different" }])]),
    page([msg(1, "x", { metadata: { workspaceDir: other } })]),
    page([{ ...msg(1), seq: 1, event: msg(2) }]),
    page([msg(1), msg(1, "conflict")]),
  ]) refused(await read(packet));
  refused(await read(page([msg(5)]), { ...selected, through: 3 }));
});

test("checks the target before and after the host read, excluding same-name projects and duplicate sessions", async () => {
  let reads = 0;
  for (const rows of [[], [{ ...matching, workspaceDir: other }], [matching, matching]]) {
    refused(await history.readDshHistory(selected, ctx(() => { reads++; }, () => rows)));
  }
  assert.equal(reads, 0);
  let live = [matching];
  refused(await history.readDshHistory(selected, ctx(async () => {
    live = [{ ...matching, workspaceDir: other }];
    return page([msg(1)]);
  }, () => live)));
  for (const sessionId of [" ", "ws:placeholder", "strm_abc", "../other"]) {
    const target = { ...selected, sessionId };
    refused(await history.readDshHistory(target, ctx(async () => {
      reads++; return page([msg(1)], target);
    }, () => [{ ...matching, id: sessionId }])));
  }
  assert.equal(reads, 0);
});

test("follows inclusive host sequences across pages containing only hidden events", async () => {
  const requested = [];
  const result = await history.readDshHistory({ ...selected, through: 8 }, ctx(async (id, through) => {
    requested.push(through);
    assert.equal(id, sid);
    if (through === 8) return { sessionId: id, output: { records: [msg(8, "hidden", { hidden: true })], hasMore: true } };
    return page([msg(7, "earlier"), msg(6, "oldest")]);
  }));
  assert.deepEqual(requested, [8, 7]);
  assert.deepEqual(result.rows.map(r => r.pos), [6, 7]);
  assert.equal(result.earlier, false);
});

test("declines unsupported services without a create, wait, prompt or fallback read", async () => {
  const never = () => assert.fail("history must not invoke execution or private history");
  const runtime = config.createDshSessionRuntime({ create: never, wait: never, prompt: never, readEvents: never });
  const result = await history.readDshHistory(selected, { sessions: () => [matching], runtime: () => runtime });
  assert.equal(result.reason, "history_not_available");
  const failed = await history.readDshHistory(selected, ctx(async () => { throw Error("private"); }));
  assert.equal(failed.status, 503);
  assert.ok(!JSON.stringify(failed).includes("private"));
});

test("missing provenance, private containers, child records and ambiguous nested aliases are never public", async () => {
  const absent = await read({records:[msg(1)]});
  assert.equal(absent.reason, "history_not_available");
  const own = await read({records:[{...msg(2),sessionId:sid}]});
  assert.equal(own.rows[0].text, "visible");
  const privatePage = await read(page([msg(2,"excluded")],{private:true}));
  assert.ok(!JSON.stringify(privatePage).includes("excluded"));
  const hidden = await read(page([msg(3,"excluded",{parentSessionId:"parent"}),
    msg(4,"excluded",{isSubagent:true}),msg(5,"excluded",{channel:"analysis"}),
    msg(6,"excluded",{metadata:{isPrivate:true}})]));
  assert.deepEqual(hidden.rows,[]);
  for (const patch of [{session_id:"foreign"},{workspace_dir:other},{session:{id:sid,cwd:other}}]) {
    refused(await read(page([msg(1,"excluded",patch)])));
  }
});

test("rejects an in-flight replacement of the active identity or public controller",async () => {
  let live={id:sid,cwd:ws};
  const sessions = id => history.historySessions({list:()=>[{session:live}]},id);
  let sc = { page: async () => { live={...live}; return page([msg(1)]); } };
  const runtime=()=>config.createDshHistoryReader(sc);
  refused(await history.readDshHistory(selected,{sessions,runtime}));
  sc = { events: async () => { sc={events:async()=>page([])}; return page([msg(1)]); } };
  refused(await history.readDshHistory(selected,{sessions,runtime}));
});
