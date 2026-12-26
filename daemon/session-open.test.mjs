import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { call } from "../shells/codex/adapter.mjs";
import { createSessionOpener } from "./session-open.mjs";
import { mountSessionRelayRoutes } from "./session-relay.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
const endpoint = "http://127.0.0.1:4200/open";
const profile = { model: "gpt-6.3-astra", sessionMode: "persistent", extraCost: false, externalShare: false };
const message = "交接正文。请校验文末的标记 7518。";
const digest = createHash("sha256").update(message).digest("hex");
const proof = { sessionId: "new-1", created: true, nativeVisible: true, inputReady: true, contextAccepted: true, firstReply: "已读两份资料" };

// The real adapter and opener run in-process. Only host discovery, policy and the RPC boundary are replaced.
function scenario(label, run) {
  test(label, async () => {
    const root = resolve(tmpdir());
    const exoHome = mkdtempSync(join(root, "exo-open-test-"));
    try {
      const workspaceDir = join(exoHome, "project");
      mkdirSync(workspaceDir);
      const query = { workspaceDir, targetHostId: "gptwork", model: profile.model,
        sessionMode: profile.sessionMode, requestId: "handoff-1" };
      const ctx = {
        query, calls: [], allowed: true,
        shells: [{ hostId: "gptwork", provides: [{ id: "session.open", mode: "rpc", endpoint }] }],
        describe: { ok: true, protocol: "exo.session.open.v1", hostId: "gptwork", accountRef: "acct-a", profiles: [profile] },
        create: async () => ({ ok: true, sessionId: proof.sessionId }),
        evidence: {},
      };
      const build = () => createSessionOpener({
        exoHome,
        getConnectedShells: () => ctx.shells,
        evaluatePolicy: () => ({ allowed: ctx.allowed, reason: ctx.allowed ? "" : "blocked_by_policy" }),
        request: async (url, method, body) => {
          ctx.calls.push({ url, method, ...structuredClone(body) });
          let data;
          if (body.op === "describe") data = structuredClone(ctx.describe);
          if (body.op === "create") {
            ctx.received = createHash("sha256").update(body.message).digest("hex");
            data = await ctx.create(body);
          }
          if (body.op === "status") data = { ...body, ok: true, ...proof, model: profile.model,
            sessionMode: profile.sessionMode, workspaceDir, accountRef: "acct-a",
            messageSha256: ctx.received, ...ctx.evidence };
          return { status: 200, data };
        },
      });
      let core = build();
      ctx.restart = () => { core = build(); };
      const api = (path, body) => {
        if (path === "/api/exoskeleton/sessions/open") return core.open(body);
        if (path === "/api/exoskeleton/sessions/open-status") return core.status(body);
        assert.fail("unexpected endpoint " + path);
      };
      ctx.open = (extra = {}) => call("exo_open", { ...query, message, title: "开发交接", ...extra }, api);
      ctx.status = () => call("exo_open_status", query, api);
      ctx.creations = () => ctx.calls.filter((c) => c.op === "create");
      await run(ctx);
      for (const rpc of ctx.calls) {
        assert.equal(rpc.url, endpoint);
        assert.equal(rpc.method, "POST");
        assert.ok(["describe", "create", "status"].includes(rpc.op));
        if (rpc.op === "create") continue;
        assert.equal("message" in rpc, false);
        assert.equal("messageSha256" in rpc, false);
        if (rpc.op === "describe") assert.equal("workspaceDir" in rpc, false);
        assert.equal(JSON.stringify(rpc).includes(message), false);
      }
    } finally {
      if (dirname(exoHome) === root) rmSync(exoHome, { recursive: true, force: true });
    }
  });
}

scenario("精确开窗后回读同一会话，查询不重发交接正文", async (c) => {
  const initial = await c.open();
  assert.ok(c.calls.some((x) => x.op === "describe"));
  assert.equal(initial.ready, true);
  assert.ok(c.calls.some((x) => x.op === "status"));
  const result = await c.status();
  assert.equal(result.ready, true);
  assert.equal(result.sessionId, proof.sessionId);
  assert.equal(result.firstReply, proof.firstReply);
  assert.equal(c.creations().length, 1);
  const [create] = c.creations();
  assert.equal(create.message, message);
  assert.equal(create.workspaceDir, c.query.workspaceDir);
  assert.equal(create.model, profile.model);
  assert.equal(create.sessionMode, profile.sessionMode);
  assert.equal(create.accountRef, "acct-a");
  assert.equal(create.messageSha256, digest);
  assert.equal(c.received, digest);
});

scenario("仅有旧发信能力不能新建，未注册时也不投递", async (c) => {
  c.shells[0].provides[0].id = "session.sendMessage";
  await assert.rejects(c.open());
  c.shells = [];
  await assert.rejects(c.open({ requestId: "handoff-2" }));
  assert.equal(c.calls.length, 0);
});

scenario("模型、模式、宿主描述不匹配时不发送正文", async (c) => {
  c.describe.profiles = [{ ...profile, model: profile.model + "-other" }];
  await assert.rejects(c.open());
  c.describe.profiles = [{ ...profile, sessionMode: "temporary" }];
  await assert.rejects(c.open({ requestId: "handoff-2" }));
  c.describe.profiles = [profile];
  c.describe.hostId = "another-host";
  await assert.rejects(c.open({ requestId: "handoff-3" }));
  assert.equal(c.creations().length, 0);
});

scenario("用户策略拒绝时禁止创建", async (c) => {
  c.allowed = false;
  await assert.rejects(c.open());
  assert.equal(c.creations().length, 0);
});

scenario("并发和重新加载后重试均只创建一次，编号冲突也不重发", async (c) => {
  const results = await Promise.all(Array.from({ length: 6 }, () => c.open()));
  assert.ok(results.every((r) => !r.ready || r.sessionId === proof.sessionId));
  c.restart();
  await c.open();
  await assert.rejects(c.open({ message: "不同的项目说明" }));
  assert.equal(c.creations().length, 1);
});

scenario("创建超时后只查原请求，跨重启也不能重复创建", async (c) => {
  c.create = () => { throw Error("timeout"); };
  c.evidence = { firstReply: "" };
  const first = await c.open();
  assert.equal(first.ready, false);
  c.restart();
  const retried = await c.open();
  assert.equal(retried.ready, false);
  await c.status();
  assert.equal(c.creations().length, 1);
});

scenario("创建超时后首次核实的会话编号在重启后仍然固定", async (c) => {
  c.create = () => { throw Error("timeout"); };
  assert.equal((await c.open()).ready, false);
  const recovered = await c.status();
  assert.equal(recovered.ready, true);
  assert.equal(recovered.sessionId, proof.sessionId);
  c.restart();
  c.evidence = { sessionId: "other-session" };
  const changed = await c.status();
  assert.equal(changed.ready, false);
  assert.equal("firstReply" in changed, false);
  assert.equal(c.creations().length, 1);
});

scenario("已就绪后切账号不回显旧首答，也不向新账号查询旧项目", async (c) => {
  assert.equal((await c.open()).ready, true);
  const before = c.calls.length;
  c.describe.accountRef = "acct-b";
  await assert.rejects(c.status(), /账号已变化/);
  await assert.rejects(c.open(), /账号已变化/);
  assert.deepEqual(c.calls.slice(before).map((x) => x.op), ["describe", "describe"]);
});

for (const [label, evidence] of Object.entries({
  "账号切换": { accountRef: "acct-b" },
  "模式不符": { sessionMode: "temporary" },
  "正文摘要不符": { messageSha256: "0".repeat(64) },
  "缺少首答": { firstReply: " " },
  "窗口不可见": { nativeVisible: false },
  "窗口可见但输入框不可用": { inputReady: false },
  "上下文未接收": { contextAccepted: false },
  "会话编号不符": { sessionId: "other-session" },
})) {
  scenario(label + "时拒绝把创建回执当成已就绪", async (c) => {
    c.evidence = evidence;
    // Even an optimistic create receipt must not replace an independent status query.
    c.create = () => ({ ok: true, ...proof });
    for (const command of [c.open, c.status]) {
      const result = await command();
      assert.equal(result.ready, false);
      assert.equal("firstReply" in result, false);
    }
    assert.ok(c.calls.some((x) => x.op === "status"));
    assert.equal(c.creations().length, 1);
  });
}

// Exercise the mounted HTTP handlers without binding a socket or replacing Node's HTTP implementation.
function routeCase(label, run) {
  scenario(label, async ({ query }) => {
    const routes = new Map();
    const counters = { reads: 0, discoveries: 0 };
    const relay = mountSessionRelayRoutes({
      register({ path, handler }) {
        assert.equal(routes.has(path), false);
        routes.set(path, handler);
        return () => routes.delete(path);
      },
    }, {
      exoHome: dirname(query.workspaceDir),
      checkAccess: req => req.denied ? { ok: false, status: req.denied, error: "access denied" } : { ok: true },
      getConnectedShells() { counters.discoveries++; return []; },
      readJsonBody(req) { counters.reads++; return JSON.parse(req.raw); },
      sendJson(res, status, data) { Object.assign(res, { status, data }); },
    });
    const invoke = async (action, body, overrides = {}) => {
      const url = "/api/exoskeleton/sessions/" + action;
      const res = { setHeader(key, value) { this[key] = value; } };
      await routes.get(url)({ url, method: "POST", raw: JSON.stringify(body), ...overrides }, res);
      return res;
    };
    const scope = { ...query, fromHost: "codex", accountScope: "current" };
    try {
      assert.ok(routes.has("/api/exoskeleton/sessions/open"));
      assert.ok(routes.has("/api/exoskeleton/sessions/open-status"));
      const legacy = await relay.sendToSession({ ...scope, mode: "new", message: "must not deliver" });
      assert.equal(legacy.reason, "use_verified_open");
      await run({ invoke, counters, scope });
      assert.deepEqual((await relay.getDeliveryStatus()).recentDeliveries, []);
    } finally {
      relay.dispose();
      assert.equal(routes.size, 0);
    }
  });
}

routeCase("新建和状态路由挂载后先核对访问和方法，拒绝时不解析正文", async ({ invoke, counters }) => {
  for (const action of ["open", "open-status"]) {
    for (const denied of [403, 500]) {
      const res = await invoke(action, {}, { denied });
      assert.equal(res.status, denied);
      assert.equal(res.data.ok, false);
    }
    const get = await invoke(action, {}, { method: "GET" });
    assert.equal(get.status, 405);
    assert.equal(get.allow, "POST");
  }
  assert.deepEqual(counters, { reads: 0, discoveries: 0 });
});

routeCase("无接收端时返回 503，未知编号查不到会话且不创建旧投递", async ({ invoke, counters, scope }) => {
  const malformed = await invoke("open", {}, { raw: "{" });
  assert.equal(malformed.status, 400);
  const open = await invoke("open", { ...scope, message });
  assert.equal(open.status, 503);
  assert.equal(open.data.reason, "host_unavailable");
  assert.equal(open.data.ready, false);
  const before = counters.discoveries;
  const status = await invoke("open-status", scope);
  assert.equal(status.status, 404);
  assert.equal(status.data.reason, "unknown_request");
  assert.equal(counters.discoveries, before);
});
