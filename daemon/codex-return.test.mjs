// No host command is run. Emulate the CLI and handoff inbox with in-process fixtures.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { permitReturn, projectKey } from "../shells/codex/runtime.mjs";
import { queueCodex, replyPermit } from "./codex-return.mjs";
import { mountSessionRelayRoutes } from "./session-relay.mjs";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

const body = { deliveryId: "SD-example1-123", replyTo: "SD-example2-456", targetSessionId: randomUUID(),
  targetHostId: "codex", fromHost: "antigravity", workspaceDir: join(tmpdir(), "私有 路径"), message: "私人正文" };

function simulate({ stdout = [], stderr = [], code = 0, signal = null, fail = "", hang = false } = {}) {
  const calls = [];
  let killed = 0;
  return {
    calls, killed: () => killed,
    async queue(data = body, file = join(tmpdir(), "not-a-command")) {
      return queueCodex(file, data, (...args) => {
        calls.push(args);
        if (fail === "throw") throw Error("cannot start");
        const p = new EventEmitter();
        p.kill = () => { killed++; };
        p.stdout = new EventEmitter();
        p.stderr = new EventEmitter();
        queueMicrotask(() => {
          if (fail === "start") return p.emit("error", Error("spawn failed"));
          p.emit("spawn");
          if (fail === "later") return p.emit("error", Error("pipe closed"));
          for (const chunk of stdout) p.stdout.emit("data", chunk);
          for (const chunk of stderr) p.stderr.emit("data", chunk);
          if (!hang) p.emit("close", code, signal);
        });
        return p;
      }, 20);
    },
  };
}

test("模拟 Codex 进程只接收固定 queue、会话、投递和项目指纹，默认不可执行", async () => {
  const fake = simulate();
  assert.equal((await fake.queue(body, "")).state, "unavailable");
  for (const change of [{ fromHost: "other" }, { targetHostId: "other" }, { targetSessionId: "" },
    { deliveryId: "wrong" }, { replyTo: "" }, { workspaceDir: "." }]) {
    assert.equal((await fake.queue({ ...body, ...change })).state, "rejected");
  }
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(await fake.queue(), { state: "queued", reason: "queue_exit_0" });
  assert.equal(fake.calls.length, 1);
  const [, args, opts] = fake.calls[0];
  assert.deepEqual(args, ["queue", "--thread", body.targetSessionId, "--message", args[4]]);
  assert.equal(opts.windowsHide, true);
  assert.equal(opts.shell, false);
  for (const field of [body.deliveryId, body.replyTo, projectKey(body.workspaceDir)]) assert.ok(args[4].includes(field));
  assert.ok(!args[4].includes(body.workspaceDir) && !args[4].includes(body.message));
});

test("模拟 CLI 正常退出但原会话未恢复时只认排队警告，含跨块和长输出", async () => {
  for (const options of [
    { stderr: ["warning: resume failed"] },
    { stdout: ["could ", "not resume"] },
    { stderr: ["警告：无法恢复会话", "x".repeat(10000)] },
    { stdout: ["Queued. Thread was not resumed."] },
    { stderr: ["Resume unsuccessful"] },
  ]) {
    const fake = simulate(options);
    assert.deepEqual(await fake.queue(), { state: "queued_warning", reason: "queue_unconfirmed" });
    assert.equal(fake.calls.length, 1);
  }
});

test("超时、非零码、信号、异常和启动失败均不误报成功，不自动重试", async () => {
  for (const [options, reason] of [
    [{ hang: true }, "queue_timeout"], [{ code: 2 }, "queue_nonzero"], [{ signal: "SIGTERM" }, "queue_interrupted"],
    [{ fail: "throw" }, "cannot_start"], [{ fail: "start" }, "cannot_start"], [{ fail: "later" }, "queue_interrupted"],
  ]) {
    const fake = simulate(options);
    const result = await fake.queue();
    assert.equal(result.reason, reason);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.killed(), options.hang ? 1 : 0);
  }
});

async function isolated(verify) {
  const root = await realpath(tmpdir()), home = await mkdtemp(join(root, "exo-reply-"));
  const workspaceDir = join(home, "work"), sid = randomUUID(), sender = randomUUID();
  const c = { home, sender, sid, workspaceDir, calls: [], modes: [], inbox: [], paused: false, policy: true,
    respond: () => ({ state: "queued", reason: "queue_exit_0" }) };
  const opts = {
    exoHome: home, codexReturnEnabled: false, queueReturn: async (d, mode) => {
      c.modes.push(mode); c.calls.push(d); return c.respond(d);
    },
    allowWake: () => ({ allowed: !c.paused }), evaluatePolicy: () => ({ allowed: c.policy }),
    handoffInbox: { sendHandoff: async note => {
      c.inbox.push(note);
      if (note.fromHost === "antigravity") await c.onReturn?.();
      return { ok: true, noteId: "note-" + c.inbox.length };
    } },
  };
  c.restart = () => {
    c.relay?.dispose();
    c.relay = mountSessionRelayRoutes({ register: () => () => {} }, opts);
  };
  c.restart();
  const originalEnv = process.env.CODEX_THREAD_ID;
  try {
    await mkdir(workspaceDir);
    const original = { fromHost: "codex", fromSessionId: sender, targetHostId: "antigravity", targetSessionId: sid,
      workspaceDir, idempotencyKey: "consent-1", allowReply: true, message: "合成核对邀请", wake: "queue" };
    assert.equal((await c.relay.sendToSession(original)).ok, false);
    process.env.CODEX_THREAD_ID = sender;
    await permitReturn({ bindings: join(home, "cache", "codex-project-hints") }, workspaceDir, sid, original.idempotencyKey);
    const result = await c.relay.sendToSession(original);
    assert.equal(result.ok, true);
    const deliveryId = result.deliveryId;
    c.original = result.delivery;
    c.request = { actor: "antigravity", sessionId: sid, deliveryId, workspaceDir, wake: "existing",
      message: "只应出现在项目收件箱的回信", requestId: "result" };
    c.reply = (overrides = {}) => c.relay.replyDelivery({ ...c.request, ...overrides });
    assert.equal((await c.reply()).ok, false);
    assert.equal(c.relay.ackDelivery({ deliveryId, actor: "antigravity", sessionId: sid, workspaceDir, summary: "已核原件" }).ok, true);
    await verify(c);
  } finally {
    if (originalEnv === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = originalEnv;
    c.relay.dispose();
    if (dirname(home) === root) await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

test("回信默认使用原生队列，显式 queue 重试不重复，也不升级为插入", () => isolated(async c => {
  const first = await c.reply({ wake: undefined });
  assert.equal(first.wake.mode, "queue");
  assert.equal(first.wake.state, "queued");
  assert.equal(first.readConfirmed, false);
  assert.deepEqual(c.modes, ["queue"]);
  c.restart();
  const repeat = await c.reply({ wake: "queue" });
  assert.equal(repeat.replay, true);
  assert.equal(repeat.deliveryId, first.deliveryId);
  assert.equal((await c.reply({ wake: "existing" })).ok, false);
  assert.deepEqual(c.modes, ["queue"]);
}));

test("同一原信并发回传、排队警告、异步完成再重启均只有一份", () => isolated(async c => {
  const entered = Promise.withResolvers(), unblock = Promise.withResolvers();
  c.respond = () => { entered.resolve(); return unblock.promise; };
  const first = c.reply();
  const concurrent = c.reply();
  const result = await concurrent;
  assert.ok(!result.ok || result.replay);
  await entered.promise;
  const repeat = await c.reply();
  assert.equal(repeat.replay, true);
  assert.equal(repeat.readConfirmed, false);
  assert.equal(c.calls.length, 1);
  assert.equal(c.calls[0].targetSessionId, c.sender);
  assert.deepEqual(c.modes, ["existing"]);
  assert.equal(c.calls[0].replyTo, c.original.deliveryId);
  assert.equal(c.inbox.filter(n => n.fromHost === "antigravity").length, 1);
  assert.equal(replyPermit(c.home, c.original), false);
  unblock.resolve({ state: "queued_warning", reason: "resume_unconfirmed" });
  const response = await first;
  assert.equal(response.wake.state, "queued_warning");
  assert.equal(response.deliveryId, repeat.deliveryId);
  c.restart();
  assert.equal((await c.reply()).deliveryId, response.deliveryId);
  assert.equal((await c.reply({ requestId: "other" })).ok, false);
  assert.equal(c.calls.length, 1);
  const file = join(c.home, "tape", "session-deliveries.json");
  const records = JSON.parse(await readFile(file, "utf8"));
  records.deliveries.find(d => d.deliveryId === response.deliveryId).wake.state = "attempting";
  await writeFile(file, JSON.stringify(records));
  c.restart();
  assert.equal((await c.reply()).wake.state, "unknown");
  assert.equal(c.calls.length, 1);
}));

test("暂停、策略、原项目、授权和换号拦截，回信入箱后临时暂停也不启动命令", () => isolated(async c => {
  for (const d of [{ actor: "codex" }, { sessionId: randomUUID() }, { workspaceDir: c.home },
    { wake: "new" }, { message: " " }, { requestId: " " }]) assert.equal((await c.reply(d)).ok, false);
  c.paused = true;
  assert.equal((await c.reply()).ok, false);
  c.paused = false;
  c.policy = false;
  assert.equal((await c.reply()).ok, false);
  c.policy = true;
  c.onReturn = () => { c.paused = true; };
  const r = await c.reply();
  assert.equal(r.wake.state, "skipped");
  assert.equal(c.calls.length, 0);
  assert.equal(c.inbox.length, 2);
}));

test("假进程中断后保留可读原信，重启只回放已有记录", () => isolated(async c => {
  c.respond = () => { throw Error("interrupted"); };
  const r = await c.reply();
  assert.equal(r.wake.state, "unknown");
  c.restart();
  const repeat = await c.reply();
  assert.equal(repeat.replay, true);
  assert.equal(c.calls.length, 1);
  const list = c.relay.projectInbox({ workspaceDir: c.workspaceDir, actor: "codex", sessionId: c.sender });
  assert.equal(list.length, 1);
  assert.equal(list[0].replyTo, c.original.deliveryId);
}));
