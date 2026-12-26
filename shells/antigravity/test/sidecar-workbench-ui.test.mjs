#!/usr/bin/env node
/**
 * Automated tests for Antigravity native Sidecar same-origin reverse-proxy Web UI:
 *  1. `sidecar.json` conforms to native Aux Pane contract and strictly omits `agent_permissions` & `arguments`.
 *  2. `/` returns 200 with `Cache-Control: no-store` and injects `/preload.js` + `/_exo_sidecar_adapter.js`.
 *  3. Hot UI reload: updating mock daemon HTML from v1 to v2 is reflected immediately without restarting proxy.
 *  4. Real-time SSE streaming delivers live events and immediately tears down upstream request on client disconnect.
 *  5. Missing/invalid sidecar token on `/api/*` returns 403; valid `X-Sidecar-Token` & `?token=` pass 200
 *     with `x-forwarded-*` and `x-sidecar-token` stripped and `Host`/`Origin` rewritten for `checkLocalDaemonAccess`.
 *  6. External `Origin`, `Origin: null`, `Sec-Fetch-Site: cross-site`, and forged `Host` are rejected with 403.
 *  7. Dynamic `runtime.json` reload & offline fallback page when daemon is unavailable.
 *  8. `/_sidecar/*` route enforces token and degrades gracefully without live `sidecar_sdk` env.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createWorkbenchProxyServer } from "../sidecars/workbench-ui/proxy.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SHELL_ROOT = resolve(TEST_DIR, "..");
const SIDECAR_DIR = join(SHELL_ROOT, "sidecars", "workbench-ui");
const SIDECAR_JSON_PATH = join(SIDECAR_DIR, "sidecar.json");
const PROXY_SCRIPT_PATH = join(SIDECAR_DIR, "proxy.mjs");

function headerValue(req, name) {
  const val = req?.headers?.[name.toLowerCase()];
  return Array.isArray(val) ? val[0] : (val ?? "");
}

function isLoopbackAddress(rawAddr) {
  const addr = String(rawAddr || "").trim().toLowerCase();
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const lower = hostHeader.trim().toLowerCase();
  if (lower.startsWith("[::1]")) {
    const rest = lower.slice(5);
    return rest === "" || /^:\d+$/.test(rest);
  }
  const hostname = lower.split(":")[0] ?? "";
  return hostname === "127.0.0.1" || hostname === "localhost";
}

/** Same local-only security gate as `daemon/server.mjs` `checkLocalDaemonAccess`. */
function checkLocalDaemonAccess(req) {
  const rawAddr = String(req?.socket?.remoteAddress ?? "").trim();
  if (!isLoopbackAddress(rawAddr)) {
    return { ok: false, status: 403, error: "仅允许本机回环地址访问独立中枢控制接口" };
  }
  for (const proxy of ["x-forwarded-for", "x-real-ip", "forwarded"]) {
    if (headerValue(req, proxy)) {
      return { ok: false, status: 403, error: `禁止通过代理头 (${proxy}) 访问独立中枢接口` };
    }
  }
  const host = headerValue(req, "host");
  if (host && !isLoopbackHostHeader(host)) {
    return { ok: false, status: 403, error: "非法 Host 请求头" };
  }
  const origin = headerValue(req, "origin");
  if (origin) {
    if (origin === "null") {
      return { ok: false, status: 403, error: "禁止来自 null 来源的请求" };
    }
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return { ok: false, status: 403, error: "非法 Origin 请求头" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, status: 403, error: "不支持的 Origin 协议" };
    }
    if (host && parsed.host.toLowerCase() !== host.toLowerCase()) {
      return { ok: false, status: 403, error: "跨源请求已被独立中枢安全网关拦截" };
    }
    if (!host && !isLoopbackHostHeader(parsed.host)) {
      return { ok: false, status: 403, error: "非本机来源请求已被拦截" };
    }
  }
  return { ok: true, status: 200, error: "" };
}

async function startMockDaemon() {
  let port = 0;
  let origin = "";
  let shellVersion = "v1";
  const observedRequests = [];
  const sseConnections = [];
  let onNextSseClosed = null;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", origin || "http://127.0.0.1");
    observedRequests.push({
      method: req.method,
      pathname: u.pathname,
      search: u.search,
      headers: { ...req.headers },
    });

    if (u.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, pid: process.pid, version: "0.7.0", port, origin, uiUrl: `${origin}/` }));
      return;
    }

    const gate = checkLocalDaemonAccess(req);
    if (!gate.ok) {
      res.writeHead(gate.status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: gate.error }));
      return;
    }

    if (u.pathname === "/api/exoskeleton/ui/shell-html") {
      const hostParam = u.searchParams.get("host") || "";
      const marker = shellVersion === "v2" ? "WORKBENCH_UI_HOT_RELEASE_V2" : "WORKBENCH_UI_HOT_RELEASE_V1";
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-exoskeleton-ui-build": shellVersion === "v2" ? "dead0002" : "dead0001",
      });
      res.end(
        `<!doctype html><html lang="zh-CN" data-theme="light" data-embedded-host="${hostParam}"><head><meta charset="utf-8" /><!--EXOSKELETON_BRIDGE_SLOT--></head><body><div id="app">${marker}</div></body></html>`,
      );
      return;
    }

    if (u.pathname === "/api/exoskeleton/assets") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          assets: [{ id: "asset-1", title: "Live Asset Card" }],
          seenHost: req.headers.host || "",
          seenOrigin: req.headers.origin || "",
          seenSidecarToken: req.headers["x-sidecar-token"] || null,
          seenForwardedFor: req.headers["x-forwarded-for"] || null,
          seenQueryToken: u.searchParams.get("token"),
        }),
      );
      return;
    }

    if (u.pathname === "/api/exoskeleton/project-room" && req.method === "POST") {
      const site = headerValue(req, "sec-fetch-site");
      const reqOrigin = headerValue(req, "origin");
      if ((reqOrigin && new URL(reqOrigin).host !== headerValue(req, "host")) || (site && !["same-origin", "none"].includes(site))) {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "请从本机群聊页访问。" }));
        return;
      }
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, echo: body, host: req.headers.host, origin: req.headers.origin || "" }));
      });
      return;
    }

    if (u.pathname === "/rooms") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
      });
      res.end("<!doctype html><html><head><title>Rooms</title></head><body>Rooms Shell</body></html>");
      return;
    }

    if (u.pathname === "/api/workbench-v2/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const entry = { closed: false, res };
      sseConnections.push(entry);
      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, seq: 1 })}\n\n`);
      const timer = setInterval(() => {
        if (!entry.closed && !res.writableEnded) {
          res.write(`event: state.changed\ndata: ${JSON.stringify({ ok: true, seq: 2 })}\n\n`);
        }
      }, 60);
      timer.unref?.();
      res.on("close", () => {
        clearInterval(timer);
        if (!entry.closed) {
          entry.closed = true;
          if (onNextSseClosed) {
            const cb = onNextSseClosed;
            onNextSseClosed = null;
            cb();
          }
        }
      });
      return;
    }

    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "not found" }));
  });

  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ok);
  });
  port = server.address().port;
  origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    port,
    observedRequests,
    sseConnections,
    setShellVersion(v) {
      shellVersion = v;
    },
    waitForNextSseClose(timeoutMs = 1500) {
      const alreadyClosed = sseConnections.length > 0 && sseConnections[sseConnections.length - 1].closed;
      if (alreadyClosed) return Promise.resolve();
      return new Promise((resolveWait, rejectWait) => {
        const t = setTimeout(() => {
          onNextSseClosed = null;
          rejectWait(new Error(`Upstream SSE connection was not closed within ${timeoutMs}ms`));
        }, timeoutMs);
        onNextSseClosed = () => {
          clearTimeout(t);
          resolveWait();
        };
      });
    },
    async close() {
      for (const conn of sseConnections) {
        try { conn.res.end(); } catch {}
      }
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done));
    },
  };
}

function rawHttpRequest({ port, method = "GET", path = "/", headers = {}, body = null }) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolveReq({
            status: res.statusCode || 0,
            headers: res.headers || {},
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", rejectReq);
    if (body !== null) req.write(body);
    req.end();
  });
}

describe("Antigravity Sidecar Workbench UI Proxy", () => {
  const UI_TOKEN = "test-sidecar-secret-token-9f8e7d6c";
  let tmpRoot;
  let runtimeFilePath;
  let mockDaemon;
  let proxyApp;
  let proxyPort;

  before(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "exo-sidecar-workbench-ui-"));
    runtimeFilePath = join(tmpRoot, "runtime.json");
    mockDaemon = await startMockDaemon();
    writeFileSync(
      runtimeFilePath,
      JSON.stringify({ origin: mockDaemon.origin, port: mockDaemon.port, pid: process.pid }),
      "utf8",
    );

    proxyApp = await createWorkbenchProxyServer({
      homeDir: tmpRoot,
      runtimeFilePath,
      uiToken: UI_TOKEN,
      allowAutoStart: false,
      skipPackageImport: true,
      appDataDir: join(tmpRoot, "no-sdk"),
    });
    proxyPort = await proxyApp.listen(0, "127.0.0.1");
  });

  after(async () => {
    await proxyApp?.stop();
    await mockDaemon?.close();
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  it("sidecar.json follows Aux Pane schema and forbids agent_permissions & arguments", () => {
    const raw = readFileSync(SIDECAR_JSON_PATH, "utf8");
    const cfg = JSON.parse(raw);

    assert.equal(cfg.command, "node");
    assert.deepEqual(cfg.args, ["proxy.mjs"]);
    assert.equal(cfg.restart_policy, "always");
    assert.equal(cfg.has_web_ui, true);
    assert.equal(cfg.ui_config?.display_name, "外骨骼");
    assert.ok(Array.isArray(cfg.ui_config?.views) && cfg.ui_config.views.length === 1);
    assert.deepEqual(cfg.ui_config.views[0], {
      title: "外骨骼",
      path: "/",
      entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
    });

    assert.equal(Object.prototype.hasOwnProperty.call(cfg, "agent_permissions"), false, "must not include agent_permissions");
    assert.equal(Object.prototype.hasOwnProperty.call(cfg, "arguments"), false, "must not include arguments");
    assert.equal(raw.includes("agent_permissions"), false, "raw sidecar.json must not mention agent_permissions");
    assert.equal(raw.includes('"arguments"'), false, "raw sidecar.json must not include arguments key");
  });

  it("serves `/` with 200, Cache-Control: no-store, injected scripts, and reflects v1 -> v2 hot update without proxy restart", async () => {
    mockDaemon.setShellVersion("v1");
    const res1 = await rawHttpRequest({ port: proxyPort, path: "/" });
    assert.equal(res1.status, 200);
    assert.match(String(res1.headers["cache-control"] || ""), /no-store/i);
    assert.ok(res1.text.includes("WORKBENCH_UI_HOT_RELEASE_V1"), "should serve v1 HTML");
    assert.ok(res1.text.includes('<script src="/preload.js"></script><script src="/_exo_sidecar_adapter.js"></script>'));
    assert.equal(res1.text.includes("<!--EXOSKELETON_BRIDGE_SLOT-->"), false, "bridge slot anchor must be replaced");
    assert.ok(res1.text.includes('data-embedded-host="antigravity"'), "must forward host=antigravity");

    // Verify /preload.js and /_exo_sidecar_adapter.js are served with JS content-type
    const preloadRes = await rawHttpRequest({ port: proxyPort, path: "/preload.js" });
    assert.equal(preloadRes.status, 200);
    assert.match(String(preloadRes.headers["content-type"] || ""), /javascript/i);

    const adapterRes = await rawHttpRequest({ port: proxyPort, path: "/_exo_sidecar_adapter.js" });
    assert.equal(adapterRes.status, 200);
    assert.match(String(adapterRes.headers["content-type"] || ""), /javascript/i);
    assert.doesNotThrow(() => new Function(adapterRes.text), "adapter JS must parse without syntax errors");
    assert.ok(adapterRes.text.includes("--background"), "adapter must watch host CSS --background");
    assert.ok(adapterRes.text.includes("onWorkspaceChange"), "adapter must subscribe to onWorkspaceChange");
    assert.ok(adapterRes.text.includes("X-Sidecar-Token"), "adapter must attach X-Sidecar-Token to fetch");
    assert.ok(adapterRes.text.includes("visibilitychange"), "adapter must pause/reconnect SSE on visibilitychange");
    assert.ok(adapterRes.text.includes("__EXO_HOST_SEND_MESSAGE__"), "adapter must bridge sendMessage");
    assert.ok(adapterRes.text.includes("__EXO_HOST_OPEN_LINK__"), "adapter must bridge openExternal");

    // Switch mock daemon to v2 without restarting proxy -> immediate hot update!
    mockDaemon.setShellVersion("v2");
    const res2 = await rawHttpRequest({ port: proxyPort, path: "/index.html" });
    assert.equal(res2.status, 200);
    assert.match(String(res2.headers["cache-control"] || ""), /no-store/i);
    assert.ok(res2.text.includes("WORKBENCH_UI_HOT_RELEASE_V2"), "must reflect v2 immediately without proxy restart");
    assert.equal(res2.headers["x-exoskeleton-ui-build"], "dead0002");
  });

  it("streams real-time SSE events and immediately tears down upstream connection on client disconnect", async () => {
    const closePromise = mockDaemon.waitForNextSseClose(1500);
    const receivedChunks = [];

    await new Promise((resolveTest, rejectTest) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: proxyPort,
          method: "GET",
          path: `/api/workbench-v2/events?token=${encodeURIComponent(UI_TOKEN)}`,
          headers: { accept: "text/event-stream" },
        },
        (res) => {
          try {
            assert.equal(res.statusCode, 200);
            assert.match(String(res.headers["content-type"] || ""), /text\/event-stream/i);
            assert.equal(res.headers["x-accel-buffering"], "no");
            assert.match(String(res.headers["cache-control"] || ""), /no-cache/i);
          } catch (err) {
            req.destroy();
            rejectTest(err);
            return;
          }

          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            receivedChunks.push(chunk);
            const joined = receivedChunks.join("");
            if (joined.includes("event: ready") && joined.includes("event: state.changed")) {
              // Immediately disconnect client to verify upstream teardown
              req.destroy();
              res.destroy();
              resolveTest();
            }
          });
          res.on("error", () => {});
        },
      );
      req.on("error", (err) => {
        if (err.code !== "ECONNRESET") rejectTest(err);
      });
      req.end();
    });

    await closePromise;
    const allText = receivedChunks.join("");
    assert.ok(allText.includes("event: ready"), "must receive initial ready SSE event");
    assert.ok(allText.includes("event: state.changed"), "must receive subsequent live SSE event");
  });

  it("enforces X-Sidecar-Token / ?token= with 403 and sanitizes proxy headers when forwarding to daemon", async () => {
    // Missing token -> 403
    const noToken = await rawHttpRequest({ port: proxyPort, path: "/api/exoskeleton/assets" });
    assert.equal(noToken.status, 403);

    // Wrong header token -> 403
    const badHeader = await rawHttpRequest({
      port: proxyPort,
      path: "/api/exoskeleton/assets",
      headers: { "x-sidecar-token": "wrong-token" },
    });
    assert.equal(badHeader.status, 403);

    // Wrong query token -> 403
    const badQuery = await rawHttpRequest({
      port: proxyPort,
      path: "/api/exoskeleton/assets?token=wrong-token",
    });
    assert.equal(badQuery.status, 403);

    // Valid X-Sidecar-Token + hostile x-forwarded-for -> stripped by proxy, daemon checkLocalDaemonAccess passes 200!
    const okHeader = await rawHttpRequest({
      port: proxyPort,
      path: "/api/exoskeleton/assets",
      headers: {
        "x-sidecar-token": UI_TOKEN,
        "x-forwarded-for": "203.0.113.9",
        "x-real-ip": "203.0.113.9",
        forwarded: "for=203.0.113.9",
        origin: `http://127.0.0.1:${proxyPort}`,
      },
    });
    assert.equal(okHeader.status, 200);
    const data1 = JSON.parse(okHeader.text);
    assert.equal(data1.ok, true);
    assert.equal(data1.seenHost, `127.0.0.1:${mockDaemon.port}`);
    assert.equal(data1.seenOrigin, mockDaemon.origin);
    assert.equal(data1.seenSidecarToken, null, "x-sidecar-token must be stripped before forwarding to daemon");
    assert.equal(data1.seenForwardedFor, null, "x-forwarded-for must be stripped before forwarding to daemon");

    // Valid ?token= -> stripped from upstream query string and passes 200
    const okQuery = await rawHttpRequest({
      port: proxyPort,
      path: `/api/exoskeleton/assets?foo=bar&token=${encodeURIComponent(UI_TOKEN)}`,
    });
    assert.equal(okQuery.status, 200);
    const data2 = JSON.parse(okQuery.text);
    assert.equal(data2.ok, true);
    assert.equal(data2.seenQueryToken, null, "?token= must be stripped before forwarding to daemon");

    // POST JSON to /api/exoskeleton/project-room with same-origin headers rewritten
    const postRes = await rawHttpRequest({
      port: proxyPort,
      method: "POST",
      path: "/api/exoskeleton/project-room",
      headers: {
        "content-type": "application/json",
        "x-sidecar-token": UI_TOKEN,
        origin: `http://127.0.0.1:${proxyPort}`,
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ action: "list" }),
    });
    assert.equal(postRes.status, 200);
    const postData = JSON.parse(postRes.text);
    assert.equal(postData.ok, true);
    assert.deepEqual(postData.echo, { action: "list" });
    assert.equal(postData.origin, mockDaemon.origin);

    // /rooms HTML subpage receives adapter injection and relaxed script-src 'self'
    const roomsRes = await rawHttpRequest({ port: proxyPort, path: "/rooms" });
    assert.equal(roomsRes.status, 200);
    assert.ok(roomsRes.text.includes('<script src="/_exo_sidecar_adapter.js"></script>'));
    assert.match(String(roomsRes.headers["content-security-policy"] || ""), /script-src 'self' 'unsafe-inline'/);
  });

  it("rejects external Origin, null Origin, cross-site API requests, and forged Host headers with 403", async () => {
    const evilOrigin = await rawHttpRequest({
      port: proxyPort,
      path: "/api/exoskeleton/assets",
      headers: {
        "x-sidecar-token": UI_TOKEN,
        origin: "https://evil.example",
      },
    });
    assert.equal(evilOrigin.status, 403);

    const nullOrigin = await rawHttpRequest({
      port: proxyPort,
      path: "/api/exoskeleton/assets",
      headers: {
        "x-sidecar-token": UI_TOKEN,
        origin: "null",
      },
    });
    assert.equal(nullOrigin.status, 403);

    const crossSite = await rawHttpRequest({
      port: proxyPort,
      path: "/api/exoskeleton/assets",
      headers: {
        "x-sidecar-token": UI_TOKEN,
        "sec-fetch-site": "cross-site",
      },
    });
    assert.equal(crossSite.status, 403);

    const forgedHostApi = await rawHttpRequest({
      port: proxyPort,
      path: "/api/exoskeleton/assets",
      headers: {
        host: "evil.example:8080",
        "x-sidecar-token": UI_TOKEN,
      },
    });
    assert.equal(forgedHostApi.status, 403);

    const forgedHostHome = await rawHttpRequest({
      port: proxyPort,
      path: "/",
      headers: {
        host: "127.0.0.1.evil.example",
      },
    });
    assert.equal(forgedHostHome.status, 403);

    // Host iframe initial navigation (Sec-Fetch-Dest: iframe, Sec-Fetch-Mode: navigate) on `/` is allowed,
    // while cross-site JS fetch (Sec-Fetch-Dest: empty, Sec-Fetch-Mode: cors) on `/` is blocked with 403.
    const hostIframeNav = await rawHttpRequest({
      port: proxyPort,
      path: "/",
      headers: {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "iframe",
      },
    });
    assert.equal(hostIframeNav.status, 200);

    const crossSiteFetchHome = await rawHttpRequest({
      port: proxyPort,
      path: "/",
      headers: {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
      },
    });
    assert.equal(crossSiteFetchHome.status, 403);
  });

  it("protects /_sidecar/* with token and degrades cleanly without live sidecar_sdk env", async () => {
    const unauth = await rawHttpRequest({
      port: proxyPort,
      method: "POST",
      path: "/_sidecar/send-message",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: "c1", message: "hi" }),
    });
    assert.equal(unauth.status, 403);

    const degraded = await rawHttpRequest({
      port: proxyPort,
      method: "POST",
      path: "/_sidecar/send-message",
      headers: {
        "content-type": "application/json",
        "x-sidecar-token": UI_TOKEN,
      },
      body: JSON.stringify({ conversationId: "c1", message: "hi" }),
    });
    assert.equal(degraded.status, 503);
    const body = JSON.parse(degraded.text);
    assert.equal(body.ok, false);
  });

  it("serves lightweight offline retry page when runtime.json is absent and recovers dynamically when runtime.json appears", async () => {
    const offlineDir = mkdtempSync(join(tmpdir(), "exo-sidecar-offline-"));
    const offlineRuntime = join(offlineDir, "runtime.json");
    const offlineProxy = await createWorkbenchProxyServer({
      homeDir: offlineDir,
      runtimeFilePath: offlineRuntime,
      uiToken: "",
      allowAutoStart: false,
      skipPackageImport: true,
      appDataDir: join(offlineDir, "no-sdk"),
    });
    const offlinePort = await offlineProxy.listen(0, "127.0.0.1");

    try {
      const homeOff = await rawHttpRequest({ port: offlinePort, path: "/" });
      assert.equal(homeOff.status, 200);
      assert.equal(homeOff.headers["x-exoskeleton-proxy-status"], "daemon-offline");
      assert.ok(homeOff.text.includes('data-exoskeleton-offline-retry="1"'));
      assert.ok(homeOff.text.includes("重试连接"));

      const apiOff = await rawHttpRequest({ port: offlinePort, path: "/api/exoskeleton/assets" });
      assert.equal(apiOff.status, 503);

      // Write runtime.json pointing to live mock daemon -> recovers immediately without restarting proxy!
      writeFileSync(
        offlineRuntime,
        JSON.stringify({ origin: mockDaemon.origin, port: mockDaemon.port, pid: process.pid }),
        "utf8",
      );
      const apiRecovered = await rawHttpRequest({ port: offlinePort, path: "/api/exoskeleton/assets" });
      assert.equal(apiRecovered.status, 200);
      assert.equal(JSON.parse(apiRecovered.text).ok, true);
    } finally {
      await offlineProxy.stop();
      try { rmSync(offlineDir, { recursive: true, force: true }); } catch {}
    }
  });

  it("boots cleanly as a standalone node child process via ANTIGRAVITY_SIDECAR_WEB_PORT and ANTIGRAVITY_SIDECAR_UI_TOKEN", async () => {
    const child = spawn(process.execPath, [PROXY_SCRIPT_PATH], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        ANTIGRAVITY_SIDECAR_WEB_PORT: "0",
        ANTIGRAVITY_SIDECAR_UI_TOKEN: "child-proc-token-xyz",
        EXOSKELETON_HOME: tmpRoot,
        EXOSKELETON_RUNTIME_FILE: runtimeFilePath,
        EXOSKELETON_NO_AUTO_START: "1",
      },
    });

    try {
      const boundPort = await new Promise((resolvePort, rejectPort) => {
        let stderrBuf = "";
        const timer = setTimeout(() => rejectPort(new Error(`proxy.mjs failed to start: ${stderrBuf}`)), 6000);
        child.stderr.on("data", (chunk) => {
          stderrBuf += String(chunk);
          const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stderrBuf);
          if (m) {
            clearTimeout(timer);
            resolvePort(Number(m[1]));
          }
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          rejectPort(new Error(`proxy.mjs exited early (${code}): ${stderrBuf}`));
        });
      });

      const denied = await rawHttpRequest({ port: boundPort, path: "/api/exoskeleton/assets" });
      assert.equal(denied.status, 403);

      const allowed = await rawHttpRequest({
        port: boundPort,
        path: "/api/exoskeleton/assets",
        headers: { "x-sidecar-token": "child-proc-token-xyz" },
      });
      assert.equal(allowed.status, 200);
      assert.equal(JSON.parse(allowed.text).ok, true);
    } finally {
      try { child.kill("SIGTERM"); } catch {}
      await new Promise((done) => {
        const t = setTimeout(done, 1500);
        child.once("exit", () => { clearTimeout(t); done(); });
      });
    }
  });
});
