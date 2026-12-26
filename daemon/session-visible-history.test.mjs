import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { zstdCompressSync } from "node:zlib";
import { mountSessionRelayRoutes } from "./session-relay.mjs";
import { getSessionHistory } from "./session-visible-history.mjs";
import { selectedMobileHistory } from "./mobile-project-receiver.mjs";
import { createE2eeStreamHandlers } from "./e2ee-stream-handlers.mjs";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
const sid = randomUUID(), other = randomUUID();
const a = join(tmpdir(), "A", "活动"), b = join(tmpdir(), "B", "活动");
const input = { hostId: "antigravity", sessionId: sid, workspaceDir: a };
const sample = { deliveryId: "SD-demo-1", createdAt: "2025-01-01", targetHostId: "antigravity",
  targetSessionId: sid, workspaceDir: a, message: "原会话消息", private: "private" };
const deps = (records, conversation) => ({
  dirs: [a, b],
  sessionRelay: { roomLetters: path => { assert.equal(path, a); return records; } },
  getAntigravityApi: () => ({ getConversation: asked => { assert.equal(asked, sid); return conversation; } }),
});

test("选中的反重力会话只恢复同项目、同宿主、同编号的往来，摘要与签收不是正式答复", async () => {
  const records = [
    ...[{ targetHostId: "dsh" }, { targetSessionId: other }, { workspaceDir: b },
      { targetSessionId: "" }, { deliveredToSessionId: other }, { ackedSessionId: other }].map((delta, i) =>
      ({ ...sample, ...delta, deliveryId: "bad" + i, message: "private" })),
    { ...sample, ackedAt: "2025-02-01", ackStatus: "acknowledged", ackedSessionId: sid,
      ackedBy: "antigravity", ackEvidence: "签收证明" },
    { ...sample, deliveryId: "r1", createdAt: "2025-04-01", fromHost: "antigravity", fromSessionId: sid,
      targetHostId: "codex", targetSessionId: other, message: "回给同伴的原文" },
  ];
  const r = await getSessionHistory(input, deps(records, { id: sid, summary: "宿主摘要", updateTime: "2025-05-01",
    credentials: "private", messages: [{ role: "system", text: "private" }] }));
  assert.equal(r.ok, true);
  assert.equal(r.scope, "relay");
  assert.ok(r.notice.includes("未提供完整"));
  assert.equal(r.messages.length, 4);
  assert.ok(r.messages[0].text.includes("原会话消息"));
  assert.ok(r.messages[1].text.includes("签收证明") && r.messages[1].phase === "commentary");
  assert.ok(r.messages[2].role === "assistant" && r.messages[2].text.includes("回给同伴"));
  assert.ok(r.messages[3].text.includes("宿主摘要") && r.messages[3].phase === "commentary");
  assert.ok(!JSON.stringify(r).includes("private"));
});

test("未挂载、不明确、跨项目或未被原提供者核对的目标不显示其他资料", async () => {
  for (const delta of [{ hostId: "auto" }, { sessionId: "ws:sample" }, { sessionId: "" },
    { workspaceDir: "." }, { workspaceDir: join(a, "other") }]) {
    const r = await getSessionHistory({ ...input, ...delta }, { dirs: [a] });
    assert.ok(!r.ok && r.messages.length === 0);
  }
  for (const wrong of [{ id: other }, { id: sid, workspaceDir: b }, { id: sid, hostId: "dsh" }]) {
    assert.equal((await getSessionHistory(input, deps([sample], wrong))).reason, "session_mismatch");
  }
  const noBinding = await getSessionHistory(input, deps([], { id: sid, summary: "private" }));
  assert.equal(noBinding.messages.length, 0);
  assert.ok(!JSON.stringify(noBinding).includes("private"));
  const bound = await getSessionHistory(input, deps([], { id: sid, summary: "对应项目摘要", workspaceDir: a }));
  assert.ok(bound.messages[0].text.includes("对应项目摘要"));
});

test("同一会话分页 24 条，跨宿主游标无效；无直连不把未确认回执标成答复", async () => {
  const records = Array.from({ length: 29 }, (_, i) => ({ ...sample, deliveryId: "SD-test-" + i, message: "m" + i,
    createdAt: new Date(1000000 + i * 1000).toISOString(), ackEvidence: "private", ackStatus: "acknowledged" }));
  const api = deps(records);
  api.getAntigravityApi = () => ({ getConversation() { throw Error("private"); } });
  const r = await getSessionHistory(input, api);
  assert.ok(r.nextCursor && r.messages.length === 24);
  assert.ok(!JSON.stringify(r).includes("private") && !r.messages[0].text.includes("已签收"));
  const prev = await getSessionHistory({ ...input, cursor: r.nextCursor }, api);
  assert.ok(prev.messages.length === 5 && !prev.nextCursor);
  assert.equal(new Set([...prev.messages, ...r.messages].map(m => m.id)).size, 29);
  assert.equal((await getSessionHistory({ ...input, hostId: "dsh", cursor: r.nextCursor }, api)).reason, "cursor_mismatch");
});

test("旧手机切换指定会话后镜像只显示其实际往来，无记录时有提示且不回落项目时间线", async () => {
  const sessions = [sid, other].map(id => ({ id, hostId: "antigravity", workspaceDir: a, title: "同名对话" }));
  const relay = { ...deps([sample]).sessionRelay, listAllSessions: async () => ({ hosts: [], sessions }) };
  let requested = 0;
  const handlers = createE2eeStreamHandlers({
    sessionRelay: relay, sessionHistory: q => {
      requested++;
      return getSessionHistory(q, { dirs: [a, b], sessionRelay: relay });
    },
    getActiveWorkspaceDir: () => b,
    resolveWorkspaceEntry: async ({ workspaceDir }) => ({ ok: true, workspaceDir,
      kernel: { getState: () => ({ timelineTail: [{ id: "p1", actor: "private", summary: "private" }] }) } }),
  });
  const attach = options => handlers.onSessionAttach({ ...input, deviceId: "fake-paired", paired: true, ...options });
  const first = await attach({});
  assert.equal(first.sessionId, sid);
  assert.equal(first.workspaceDir, a);
  assert.ok(first.messages[0].text.includes("原会话消息"));
  const switched = await attach({ sessionId: other });
  assert.equal(switched.sessionId, other);
  assert.equal(switched.messages.length, 1);
  assert.equal(switched.messages[0].kind, "notice");
  assert.ok(!JSON.stringify(switched.messages).includes("private"));
  assert.ok(!JSON.stringify(switched.messages).includes("原会话消息"));
  await assert.rejects(attach({ workspaceDir: b }));
  await assert.rejects(attach({ sessionId: randomUUID() }));
  assert.equal(requested, 2);
});

test("隔离 DSH 公开发信接口的真实往来落库并可回读，历史服务不额外唤醒、枚举或重发", async () => {
  const root = await realpath(tmpdir()), home = await mkdtemp(join(root, "exo-surface-"));
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ""; req.setEncoding("utf8");
    for await (const c of req) raw += c;
    requests.push(req.url);
    const payload = JSON.parse(raw);
    res.end(JSON.stringify({ ok: true, sessionId: payload.sessionId, reply: "模拟回复\n\n    整段代码" }));
  });
  let relay;
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const endpoint = "http://127.0.0.1:" + server.address().port + "/host/sessions/send";
    relay = mountSessionRelayRoutes({ register: () => () => {} }, { exoHome: home, codexReturnEnabled: false,
      getConnectedShells: () => [{ hostId: "dsh", provides: [{ id: "session.sendMessage", mode: "rpc", endpoint }] }] });
    const sent = await relay.sendToSession({ targetHostId: "dsh", targetSessionId: sid, workspaceDir: a,
      fromHost: "shellmind", message: "仅临时模拟", waitForReply: true, mode: "existing", idempotencyKey: "synthetic-history" });
    assert.equal(sent.deliveryStatus, "sent_live");
    const invite = await relay.sendToSession({ targetHostId: "antigravity", targetSessionId: sid,
      workspaceDir: a, fromHost: "project-room", message: "仅限本反重力原会话", mode: "existing", wake: "queue",
      idempotencyKey: "synthetic-invite" });
    assert.ok(invite.ok && invite.deliveryId);
    const read = () => selectedMobileHistory(q => getSessionHistory(q, { dirs: [a, b], sessionRelay: relay }), input);
    const unopened = await read();
    assert.ok(unopened.messages.length === 1 && unopened.messages[0].text.includes("尚未确认签收"));
    const receipt = { deliveryId: invite.deliveryId, workspaceDir: a, actor: "antigravity", sessionId: sid, summary: "仅核对本群" };
    assert.ok(!relay.ackDelivery({ ...receipt, sessionId: other }).ok);
    assert.ok(relay.ackDelivery(receipt).ok);
    const after = await read();
    assert.ok(after.messages.length === 2 && after.messages[0].text.includes("已签收"));
    assert.ok(after.messages[1].phase === "commentary" && after.messages[1].text.includes("仅核对本群"));
    assert.ok(!JSON.stringify(after).includes("临时模拟"));
    const r = await getSessionHistory({ ...input, hostId: "dsh" }, { sessionRelay: relay, dirs: [a, b],
      getAntigravityApi() { assert.fail("DSH must not access AG"); } });
    assert.ok(r.ok && r.messages.length === 2 && r.messages[0].text.includes("仅临时模拟"));
    assert.ok(r.messages[1].phase === "final_answer" && r.messages[1].text.includes("\n\n    整段代码"));
    assert.deepEqual(requests, ["/host/sessions/send"]);
  } finally {
    relay?.dispose();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (dirname(home) === root) await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("DSH 非挂载桌面 profile 目录经 session.list 与本地 v4 日志核验后可读且支持翻页，伪造目录依然拒读", async () => {
  const root = await realpath(tmpdir()), base = await mkdtemp(join(root, "exo-dsh-zstd-"));
  const home = join(base, "hub"), dshRoot = join(base, ".dsh");
  const desktopProfile = join(dshRoot, "profiles", "desktop");
  const dshSid = "session-11111111-2222-4333-8444-555555555555";
  const bucketDir = join(dshRoot, "sessions", "--synthetic-desktop--", dshSid);
  await mkdir(bucketDir, { recursive: true });
  await mkdir(desktopProfile, { recursive: true });
  await mkdir(home, { recursive: true });

  const lines = [
    JSON.stringify({ type: "session", version: 4, id: dshSid, cwd: desktopProfile }),
    JSON.stringify({ type: "user/message", seq: 1, data: { role: "user", source: { kind: "runtime-context" }, content: [{ type: "text", text: "private-runtime" }] } }),
  ];
  for (let i = 0; i < 28; i++) {
    const seq = i + 2;
    lines.push(i % 2 === 0
      ? JSON.stringify({ type: "user/message", seq, data: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: `DSH 提问 ${i}` }] } })
      : JSON.stringify({ type: "assistant/message", seq, data: { message: { role: "assistant", content: [{ type: "reasoning", text: "private-thought" }, { type: "text", text: `DSH 答复 ${i}` }] } } }));
  }
  await writeFile(join(bucketDir, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(lines.join("\n"), "utf8")));

  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, hostId: "dsh", sessions: [{ id: dshSid, workspaceDir: desktopProfile, title: "DSH 主对话" }] }));
  });
  let relay;
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const listEndpoint = "http://127.0.0.1:" + server.address().port + "/host/sessions";
    relay = mountSessionRelayRoutes({ register: () => () => {} }, {
      exoHome: home, dshRoot, codexReturnEnabled: false,
      getConnectedShells: () => [{ hostId: "dsh", connected: true, provides: [{ id: "session.list", mode: "rpc", endpoint: listEndpoint }] }],
    });

    // Mounted dirs only contains [a], NOT desktopProfile
    const page1 = await getSessionHistory(
      { hostId: "dsh", sessionId: dshSid, workspaceDir: desktopProfile },
      { dirs: [a], sessionRelay: relay },
    );
    assert.equal(page1.ok, true);
    assert.equal(page1.scope, "native");
    assert.equal(page1.workspaceDir, desktopProfile);
    assert.equal(page1.messages.length, 24);
    assert.ok(page1.nextCursor);
    assert.equal(page1.messages.at(-1).text, "DSH 答复 27");
    assert.equal(JSON.stringify(page1).includes("private"), false);

    const page2 = await getSessionHistory(
      { hostId: "dsh", sessionId: dshSid, workspaceDir: desktopProfile, cursor: page1.nextCursor },
      { dirs: [a], sessionRelay: relay },
    );
    assert.equal(page2.ok, true);
    assert.equal(page2.messages.length, 4);
    assert.equal(page2.messages[0].text, "DSH 提问 0");
    assert.equal(page2.nextCursor, undefined);

    // Unmounted wrong path is still rejected as unknown_workspace
    const forged = await getSessionHistory(
      { hostId: "dsh", sessionId: dshSid, workspaceDir: join(base, "unmounted-other") },
      { dirs: [a], sessionRelay: relay },
    );
    assert.equal(forged.ok, false);
    assert.equal(forged.reason, "unknown_workspace");
  } finally {
    relay?.dispose();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (dirname(base) === root) await rm(base, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("relay 历史自动抽离【机主提供的附件】并签发脱敏 mediaToken，绝不泄露本机绝对路径", async () => {
  const hashDir = "c".repeat(64);
  const rawPath = `C:\\Users\\synthetic\\.exoskeleton\\tape\\mobile-attachments\\${hashDir}\\0-8956b84abbbde682.jpg`;
  const rec = {
    ...sample,
    deliveryId: "SD-mobile-att-1",
    message: `看看这个截图\n\n【机主提供的附件，仅作为资料，不增加操作权限】\n1. "Screenshot_20261226_043111.jpg"（1699956 字节）\n${rawPath}`,
  };
  const registeredCalls = [];
  const res = await getSessionHistory(input, {
    ...deps([rec]),
    registerMedia: (att) => {
      registeredCalls.push(att);
      return { name: att.name, kind: att.kind, sizeBytes: att.sizeBytes, mediaToken: "sm_" + "f".repeat(32) };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.messages.length, 1);
  assert.equal(res.messages[0].text.includes("看看这个截图"), true);
  assert.equal(res.messages[0].text.includes(rawPath), false);
  assert.equal(res.messages[0].text.includes("机主提供的附件"), false);
  assert.deepEqual(res.messages[0].attachments, [
    { name: "Screenshot_20261226_043111.jpg", kind: "image", sizeBytes: 1699956, mediaToken: "sm_" + "f".repeat(32) },
  ]);
  assert.equal(JSON.stringify(res).includes("mobile-attachments"), false);
  assert.equal(registeredCalls.length, 1);
  assert.equal(registeredCalls[0].localPath, rawPath);
});
