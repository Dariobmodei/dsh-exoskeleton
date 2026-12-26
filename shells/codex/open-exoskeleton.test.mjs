import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildExoskeletonViewUrl,
  call,
  EXOSKELETON_VIEWS,
  isBrowserLaunchSuppressed,
  launchVisualWorkbench,
  tools,
} from "./adapter.mjs";
import { openClient } from "./client.mjs";
import { testHostEnv } from "../../scripts/test-support/host-env.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

async function withTempWorkspace(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "exo-codex-open-ui-")));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

test("open_exoskeleton 正确拼装全部 5 个视图 URL 并在测试静音模式下不弹真实浏览器", () => withTempWorkspace(async (ws) => {
  const origin = "http://127.0.0.1:18956";
  const encWs = encodeURIComponent(ws);

  assert.equal(buildExoskeletonViewUrl(origin, { view: "home" }), `${origin}/`);
  assert.equal(buildExoskeletonViewUrl(origin, { view: "home", workspaceDir: ws }), `${origin}/?workspaceDir=${encWs}`);
  assert.equal(buildExoskeletonViewUrl(origin, { view: "rooms" }), `${origin}/rooms`);
  assert.equal(buildExoskeletonViewUrl(origin, { view: "rooms", workspaceDir: ws }), `${origin}/rooms?workspaceDir=${encWs}`);
  assert.equal(buildExoskeletonViewUrl(origin, { view: "team", workspaceDir: ws }), `${origin}/team?workspaceDir=${encWs}`);
  assert.equal(buildExoskeletonViewUrl(origin, { view: "preview" }), `${origin}/index.html?viewTab=preview#preview`);
  assert.equal(buildExoskeletonViewUrl(origin, { view: "preview", workspaceDir: ws }), `${origin}/index.html?viewTab=preview&workspaceDir=${encWs}#preview`);
  assert.equal(buildExoskeletonViewUrl(origin, { view: "mobile" }), `${origin}/index.html?viewTab=connect#mobile`);
  assert.equal(buildExoskeletonViewUrl(origin, { view: "mobile", workspaceDir: ws }), `${origin}/index.html?viewTab=connect&workspaceDir=${encWs}#mobile`);

  // Reject non-loopback or malformed origins
  assert.throws(() => buildExoskeletonViewUrl("https://evil.example", { view: "home" }), /回环/);
  assert.throws(() => buildExoskeletonViewUrl("http://127.0.0.1:18956/extra", { view: "home" }), /回环/);

  const mockApi = Object.assign(async (path) => {
    assert.equal(path, "/health");
    return { ok: true, origin };
  }, { origin });

  // Zero-arg default opens home cleanly without spawning real browser in test mode
  const homeRes = await call("open_exoskeleton", {}, mockApi);
  assert.equal(homeRes.ok, true);
  assert.equal(homeRes.view, "home");
  assert.equal(homeRes.url, `${origin}/`);
  assert.equal(homeRes.opened, false);
  assert.equal(homeRes.launchMode, "suppressed_in_test");
  assert.ok(homeRes.markdownLink.includes(homeRes.url));
  assert.ok(homeRes.message.includes("首页工作台"));
  assert.ok(homeRes.message.includes(homeRes.url));

  // Explicit openBrowser: false returns disabled launchMode
  const roomsRes = await call("open_exoskeleton", { view: "rooms", workspaceDir: ws, openBrowser: false }, mockApi);
  assert.equal(roomsRes.view, "rooms");
  assert.equal(roomsRes.url, `${origin}/rooms?workspaceDir=${encWs}`);
  assert.equal(roomsRes.workspaceDir, ws);
  assert.equal(roomsRes.openBrowser, false);
  assert.equal(roomsRes.opened, false);
  assert.equal(roomsRes.launchMode, "disabled");
  assert.ok(roomsRes.message.includes("项目群聊"));

  // Custom opener hook verifies non-suppressed invocation path without launching real browser
  const launched = [];
  const openerApi = Object.assign(async () => ({ ok: true, origin }), {
    origin,
    openWorkbench: (req) => {
      launched.push(req);
      return { opened: true, mode: "browser" };
    },
  });
  const teamRes = await call("open_exoskeleton", { view: "team", workspaceDir: ws, openBrowser: true }, openerApi);
  assert.equal(teamRes.opened, true);
  assert.equal(teamRes.launchMode, "browser");
  assert.deepEqual(launched, [{ url: `${origin}/team?workspaceDir=${encWs}`, view: "team", workspaceDir: ws }]);

  // Also test fallback /health origin discovery when api has no `.origin` property
  const bareApi = async (path) => {
    assert.equal(path, "/health");
    return { ok: true, origin };
  };
  const previewRes = await call("open_exoskeleton", { view: "preview", openBrowser: false }, bareApi);
  assert.equal(previewRes.url, `${origin}/index.html?viewTab=preview#preview`);
}));

test("open_exoskeleton 参数校验在请求中枢前拦截非法视图、未知字段与非法工作区路径", () => withTempWorkspace(async (ws) => {
  const spec = tools.find((t) => t.name === "open_exoskeleton");
  assert.ok(spec, "tools must declare open_exoskeleton");
  assert.equal(spec.inputSchema.additionalProperties, false);
  assert.deepEqual(spec.inputSchema.properties.view.enum, [...EXOSKELETON_VIEWS]);

  let calls = 0;
  const api = Object.assign(async () => { calls += 1; return { ok: true, origin: "http://127.0.0.1:18956" }; }, { origin: "http://127.0.0.1:18956" });

  for (const bad of [
    { view: "unknown" },
    { view: "" },
    { openBrowser: "yes" },
    { workspaceDir: "./relative" },
    { workspaceDir: join(ws, "nonexistent-sub") },
    { extra: "forbidden" },
  ]) {
    await assert.rejects(call("open_exoskeleton", bad, api));
  }
  assert.equal(calls, 0);

  // Verify env suppression helper & refusal of non-loopback launch
  assert.equal(isBrowserLaunchSuppressed({ EXOSKELETON_NO_OPEN_BROWSER: "1" }), true);
  assert.equal(isBrowserLaunchSuppressed({ VITEST: "true" }), true);
  assert.equal(isBrowserLaunchSuppressed({ NODE_ENV: "production" }), false);
  const blocked = launchVisualWorkbench("https://example.invalid/phish", { env: { NODE_ENV: "production" } });
  assert.equal(blocked.opened, false);
  assert.equal(blocked.mode, "failed");
}));

test("Codex MCP 客户端端到端调用 open_exoskeleton 探测实时中枢并返回直达链接", () => withTempWorkspace(async (ws) => {
  const runtimeFile = join(ws, "runtime.json");
  let origin = "";
  const srv = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, pid: process.pid, origin, version: "0.7.0", projectTeam: 1 }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, shell: { pid: process.pid } }));
  });
  const { listenIsolatedHttp } = await import("../../daemon/isolated-http.mjs");
  await listenIsolatedHttp(srv);
  origin = `http://127.0.0.1:${srv.address().port}`;
  await writeFile(runtimeFile, JSON.stringify({ origin, pid: process.pid }), "utf8");

  const client = await openClient({
    cwd: ws,
    env: testHostEnv(ws, {
      EXOSKELETON_RUNTIME_FILE: runtimeFile,
      EXOSKELETON_NO_OPEN_BROWSER: "1",
    }),
  });
  try {
    assert.ok(client.tools.some((t) => t.name === "open_exoskeleton"));
    const out = await client.invoke("open_exoskeleton", { view: "rooms", workspaceDir: ws });
    assert.equal(out.ok, true);
    assert.equal(out.view, "rooms");
    assert.equal(out.origin, origin);
    assert.equal(out.url, `${origin}/rooms?workspaceDir=${encodeURIComponent(ws)}`);
    assert.equal(out.opened, false);
    assert.equal(out.launchMode, "suppressed_in_test");
    assert.ok(out.message.includes(out.url));
  } finally {
    await client.close();
    srv.closeAllConnections();
    await new Promise((done) => srv.close(done));
  }
}));
