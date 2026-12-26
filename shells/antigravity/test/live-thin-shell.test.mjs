#!/usr/bin/env node
/**
 * Focused end-to-end stdio tests for Antigravity Live Thin-Shell hot HTML fetching:
 *  1. Live daemon serves `/api/exoskeleton/ui/shell-html?host=antigravity` -> thin shell
 *     fetches latest HTML in real time without rebuilding plugin + injects local `ui/bridge.bundle.js`
 *     + enforces < 10 MiB limit (and static 1MB `ui/app.html` is retired).
 *  2. Subsequent daemon UI update is reflected immediately on the next `resources/read`.
 *  3. Legacy daemon returning 404 gracefully falls back to lightweight `renderOfflineFallbackHtml()`.
 *  4. Oversized (> 10 MiB) daemon HTML response triggers size guard and falls back to offline reconnect shell.
 *  5. Offline daemon (with or without `bridge.bundle.js`) serves a lightweight reconnect shell with retry & daemon guide.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SHELL_ROOT = resolve(TEST_DIR, "..");
const MCP_SERVER_SCRIPT = join(SHELL_ROOT, "server", "mcp-server.mjs");
const BRIDGE_BUNDLE_PATH = join(SHELL_ROOT, "ui", "bridge.bundle.js");
const APP_HTML_PATH = join(SHELL_ROOT, "ui", "app.html");

class StdioMcpClient {
  constructor(scriptPath, env) {
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutNoise = [];
    this.stderrLines = [];
    this.child = spawn(process.execPath, [scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: "",
        ANTIGRAVITY_CSRF_TOKEN: "",
        ANTIGRAVITY_CONVERSATION_ID: "",
        EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY: "1",
        ...env,
      },
    });
    this.rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        this.stdoutNoise.push(line);
        return;
      }
      if (msg && typeof msg.id === "number" && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      }
    });
    this.child.stderr.on("data", (chunk) => this.stderrLines.push(String(chunk)));
  }

  request(method, params = {}, timeoutMs = 10000) {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`Timeout on ${method}: ${this.stderrLines.join("")}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async close() {
    if (this.child.exitCode !== null) return;
    await new Promise((done) => {
      const t = setTimeout(() => {
        try { this.child.kill("SIGKILL"); } catch {}
        done();
      }, 3000);
      this.child.once("exit", () => {
        clearTimeout(t);
        done();
      });
      try { this.child.stdin.end(); } catch {}
    });
  }
}

async function startMockDaemon(handler) {
  let port = 0;
  let origin = "";
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", origin || "http://127.0.0.1");
    if (u.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, pid: process.pid, version: "0.7.0", port, origin, apiBase: `${origin}/api/workbench-v2`, uiUrl: `${origin}/` }));
      return;
    }
    if (u.pathname === "/api/workbench-v2/shell/register" || u.pathname === "/api/workbench-v2/shell/unregister") {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    handler(req, res, u);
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
    async close() {
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done));
    },
  };
}

async function run() {
  assert.ok(existsSync(BRIDGE_BUNDLE_PATH), "shells/antigravity/ui/bridge.bundle.js must exist after build");
  assert.ok(!existsSync(APP_HTML_PATH), "static 1MB shells/antigravity/ui/app.html must be retired");
  const bridgeBundleText = readFileSync(BRIDGE_BUNDLE_PATH, "utf8");
  assert.ok(bridgeBundleText.includes("exo_app_rpc"), "bridge.bundle.js must contain exo_app_rpc bridge");

  const tmpRoot = mkdtempSync(join(tmpdir(), "exo-live-thin-shell-"));
  const tmpHome = join(tmpRoot, "home");
  const tmpWs = join(tmpRoot, "ws");
  mkdirSync(tmpHome, { recursive: true });
  mkdirSync(tmpWs, { recursive: true });

  let mode = "live-v1";
  const observedQueries = [];
  const mock = await startMockDaemon((_req, res, u) => {
    if (u.pathname !== "/api/exoskeleton/ui/shell-html") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "not found" }));
      return;
    }
    observedQueries.push(u.search);
    if (mode === "404") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "route not supported in legacy daemon" }));
      return;
    }
    if (mode === "oversized") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-exoskeleton-ui-build": "huge9999" });
      res.end(`<!doctype html><html><head><!--EXOSKELETON_BRIDGE_SLOT--></head><body>${"A".repeat(10 * 1024 * 1024)}</body></html>`);
      return;
    }
    const buildId = mode === "live-v2" ? "feed0002" : "feed0001";
    const marker = mode === "live-v2" ? "LIVE_HOT_UI_RELEASE_V2" : "LIVE_HOT_UI_RELEASE_V1";
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-exoskeleton-ui-build": buildId,
    });
    res.end(
      `<!doctype html><html lang="zh-CN" data-embedded-host="antigravity"><head><meta charset="utf-8" /><!--EXOSKELETON_BRIDGE_SLOT--></head><body><div id="liveBanner">${marker}</div></body></html>`,
    );
  });

  const runtimeFile = join(tmpHome, "runtime.json");
  writeFileSync(
    runtimeFile,
    JSON.stringify({ origin: mock.origin, apiBase: `${mock.origin}/api/workbench-v2`, uiUrl: `${mock.origin}/`, pid: process.pid }),
    "utf8",
  );

  let client = null;
  let offlineClient = null;
  let bareOfflineClient = null;

  try {
    // 1. Live hot-fetch v1 -> v2 with bridge.bundle.js injection
    client = new StdioMcpClient(MCP_SERVER_SCRIPT, {
      EXOSKELETON_HOME: tmpHome,
      EXOSKELETON_RUNTIME_FILE: runtimeFile,
      EXOSKELETON_WORKSPACE: tmpWs,
      EXOSKELETON_NO_AUTO_START: "1",
    });
    await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "live-test", version: "1.0" } });

    const r1 = await client.request("resources/read", { uri: "ui://exoskeleton/panel.html" });
    const html1 = r1.contents?.[0]?.text || "";
    assert.ok(html1.includes("LIVE_HOT_UI_RELEASE_V1"), "should live-fetch v1 HTML from daemon");
    assert.ok(html1.includes('data-exoskeleton-bridge="antigravity"'), "should inject bridge script tag");
    assert.ok(html1.includes("exo_app_rpc"), "injected bridge must include local bridge.bundle.js code");
    assert.ok(!html1.includes("<!--EXOSKELETON_BRIDGE_SLOT-->"), "bridge anchor must be replaced");
    assert.ok(Buffer.byteLength(html1, "utf8") < 10 * 1024 * 1024, "merged HTML must stay under 10 MiB");
    assert.ok(observedQueries[0]?.includes("host=antigravity"), "request must include host=antigravity query param");

    // Switch daemon response to v2 without restarting thin shell or rebuilding app.html
    mode = "live-v2";
    const r2 = await client.request("resources/read", { uri: "ui://exoskeleton/panel.html" });
    const html2 = r2.contents?.[0]?.text || "";
    assert.ok(html2.includes("LIVE_HOT_UI_RELEASE_V2"), "next resources/read must reflect updated daemon UI immediately");
    assert.ok(html2.includes("exo_app_rpc"), "v2 response must also receive injected local bridge.bundle.js");
    console.log("[pass] 1. live hot-fetch reflects daemon updates v1 -> v2 with automatic bridge.bundle.js injection");

    // 2. Legacy daemon returning 404 falls back cleanly to lightweight offline reconnect shell
    mode = "404";
    const r404 = await client.request("resources/read", { uri: "ui://exoskeleton/panel.html" });
    const html404 = r404.contents?.[0]?.text || "";
    assert.ok(html404.includes('data-exoskeleton-offline-shell="1"'), "404 must fall back to lightweight offline reconnect shell");
    assert.ok(html404.includes("重试连接"), "404 fallback shell must include retry action");
    assert.ok(html404.includes("runtime.json"), "404 fallback shell must include daemon address guide");
    assert.ok(html404.includes("exo_app_rpc"), "404 fallback shell must still inject local bridge.bundle.js");
    assert.ok(!html404.includes("LIVE_HOT_UI_RELEASE_"), "404 fallback must not include live marker");
    assert.ok(!html404.includes("localStorage"), "404 fallback shell must not touch localStorage");
    console.log("[pass] 2. legacy daemon 404 gracefully falls back to lightweight offline reconnect shell");

    // 3. Oversized (> 10 MiB) live response triggers size limit guard and falls back to offline reconnect shell
    mode = "oversized";
    const rHuge = await client.request("resources/read", { uri: "ui://exoskeleton/panel.html" });
    const htmlHuge = rHuge.contents?.[0]?.text || "";
    assert.ok(Buffer.byteLength(htmlHuge, "utf8") < 10 * 1024 * 1024, "oversized response must be rejected and fall back");
    assert.ok(htmlHuge.includes('data-exoskeleton-offline-shell="1"'), "oversized guard must fall back to lightweight offline reconnect shell");
    assert.ok(htmlHuge.includes("重试连接"), "oversized fallback must include retry action");
    assert.equal(client.stdoutNoise.length, 0, "stdout must remain clean JSON-RPC");
    console.log("[pass] 3. >10 MiB guard safely falls back to lightweight offline reconnect shell");

    // 4. Offline daemon gracefully falls back to lightweight offline reconnect shell with bridge injection
    offlineClient = new StdioMcpClient(MCP_SERVER_SCRIPT, {
      EXOSKELETON_HOME: join(tmpRoot, "offline-home"),
      EXOSKELETON_RUNTIME_FILE: join(tmpRoot, "offline-home", "missing-runtime.json"),
      EXOSKELETON_NO_AUTO_START: "1",
    });
    await offlineClient.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "offline-test", version: "1.0" } });
    const rOff = await offlineClient.request("resources/read", { uri: "ui://exoskeleton/panel.html" });
    const htmlOff = rOff.contents?.[0]?.text || "";
    assert.ok(htmlOff.includes('data-exoskeleton-offline-shell="1"'), "offline daemon must serve lightweight offline reconnect shell");
    assert.ok(htmlOff.includes("重试连接"), "offline shell must include retry action");
    assert.ok(htmlOff.includes("exo_app_rpc"), "offline shell must inject local bridge.bundle.js");
    assert.ok(!htmlOff.includes("localStorage"), "offline shell must not touch localStorage");
    assert.equal(offlineClient.stdoutNoise.length, 0);
    console.log("[pass] 4. offline daemon gracefully serves lightweight reconnect shell with bridge");

    // 5. Offline daemon AND missing bridge.bundle.js still serves lightweight reconnect shell without crashing
    bareOfflineClient = new StdioMcpClient(MCP_SERVER_SCRIPT, {
      EXOSKELETON_HOME: join(tmpRoot, "bare-home"),
      EXOSKELETON_RUNTIME_FILE: join(tmpRoot, "bare-home", "missing-runtime.json"),
      EXOSKELETON_BRIDGE_BUNDLE: join(tmpRoot, "does-not-exist-bridge.js"),
      EXOSKELETON_NO_AUTO_START: "1",
    });
    await bareOfflineClient.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "bare-test", version: "1.0" } });
    const rBare = await bareOfflineClient.request("resources/read", { uri: "ui://exoskeleton/panel.html" });
    const htmlBare = rBare.contents?.[0]?.text || "";
    assert.ok(htmlBare.includes('data-exoskeleton-offline-shell="1"'), "must serve offline reconnect shell even when bridge.bundle.js is missing");
    assert.ok(htmlBare.includes("重试连接"), "bare offline shell must include retry action");
    assert.ok(htmlBare.includes("runtime.json"), "bare offline shell must include daemon guide");
    assert.ok(!htmlBare.includes("localStorage"), "bare offline shell must not touch localStorage");
    assert.ok(Buffer.byteLength(htmlBare, "utf8") < 16 * 1024, "bare offline shell without bridge must stay tiny (< 16 KB)");
    assert.equal(bareOfflineClient.stdoutNoise.length, 0);
    console.log("[pass] 5. offline daemon + missing bridge.bundle.js serves tiny reconnect shell (< 16 KB)");

    console.log("\nALL LIVE THIN-SHELL TESTS PASSED.");
  } finally {
    await client?.close().catch(() => {});
    await offlineClient?.close().catch(() => {});
    await bareOfflineClient?.close().catch(() => {});
    await mock.close().catch(() => {});
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

run().catch((err) => {
  console.error("LIVE THIN-SHELL TEST FAILED:", err);
  process.exit(1);
});
