import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CdpClient,
  HUMAN_AUTH_PROMPT,
  WEB_AI_HOST_ID,
  WEB_AI_HOST_NAME,
  WEB_AI_PROVIDERS,
  classifyPageInspection,
  connectPlaywrightOverCdp,
  createBrowserWebAiHost,
  detectLocalBrowsers,
  detectOptionalPlaywright,
  mountBrowserWebAiRoutes,
  sanitizePageUrl,
  sanitizePersistedSession,
} from "./browser-web-ai.mjs";
import { computeWsAccept, createWsFrameParser, encodeWsClose, encodeWsFrame } from "./e2ee-stream.mjs";
import { createHttpWebServerAdapter } from "./server.mjs";

interface MockTabScriptStep {
  generating: boolean;
  responseCount: number;
  lastResponseText: string;
  captcha?: { detected: boolean; signal: string };
  login?: { detected: boolean; strong?: boolean; signal: string };
  inputFound?: boolean;
  url?: string;
  title?: string;
}

interface MockTabState {
  id: string;
  url: string;
  title: string;
  readyState: string;
  inputFound: boolean;
  inputSelector: string;
  captcha: { detected: boolean; signal: string };
  login: { detected: boolean; strong?: boolean; signal: string };
  generating: boolean;
  responseCount: number;
  lastResponseText: string;
  sendCalls: string[];
  inspectCalls: number;
  afterSendSteps: MockTabScriptStep[];
  afterSendIndex: number;
}

interface MockCdpServerHandle {
  port: number;
  tabs: MockTabState[];
  addTab: (partial: Partial<MockTabState> & { id: string; url: string }) => MockTabState;
  close: () => Promise<void>;
}

const tempDirs: string[] = [];
const activeClosers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createDefaultTab(partial: Partial<MockTabState> & { id: string; url: string }): MockTabState {
  return {
    id: partial.id,
    url: partial.url,
    title: partial.title ?? "Web AI",
    readyState: partial.readyState ?? "complete",
    inputFound: partial.inputFound ?? true,
    inputSelector: partial.inputSelector ?? "#prompt-textarea",
    captcha: partial.captcha ?? { detected: false, signal: "" },
    login: partial.login ?? { detected: false, strong: false, signal: "" },
    generating: partial.generating ?? false,
    responseCount: partial.responseCount ?? 0,
    lastResponseText: partial.lastResponseText ?? "",
    sendCalls: partial.sendCalls ?? [],
    inspectCalls: partial.inspectCalls ?? 0,
    afterSendSteps: partial.afterSendSteps ?? [],
    afterSendIndex: partial.afterSendIndex ?? 0,
  };
}

/**
 * Real local HTTP + RFC 6455 WebSocket mock CDP server for deterministic offline tests.
 */
async function startMockCdpServer(initialTabs: Array<Partial<MockTabState> & { id: string; url: string }> = []): Promise<MockCdpServerHandle> {
  const tabs: MockTabState[] = initialTabs.map(createDefaultTab);
  const sockets = new Set<Duplex>();
  let port = 0;

  const formatTarget = (tab: MockTabState) => ({
    id: tab.id,
    type: "page",
    title: tab.title,
    url: tab.url,
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${tab.id}`,
  });

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    res.setHeader("content-type", "application/json; charset=utf-8");

    if (parsed.pathname === "/json/version") {
      res.statusCode = 200;
      res.end(JSON.stringify({
        Browser: "Mock-Edge/132.0.0.0",
        "Protocol-Version": "1.3",
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
      }));
      return;
    }

    if (parsed.pathname === "/json/list" || parsed.pathname === "/json") {
      res.statusCode = 200;
      res.end(JSON.stringify(tabs.map(formatTarget)));
      return;
    }

    if (parsed.pathname === "/json/new") {
      const rawUrl = parsed.search ? decodeURIComponent(parsed.search.slice(1)) : "about:blank";
      const created = createDefaultTab({
        id: `tab-${tabs.length + 1}`,
        url: rawUrl,
        title: `New Tab (${rawUrl})`,
      });
      tabs.push(created);
      res.statusCode = 200;
      res.end(JSON.stringify(formatTarget(created)));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not_found" }));
  });

  server.on("upgrade", (req, socket) => {
    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    const match = /^\/devtools\/page\/([^/]+)$/.exec(parsed.pathname);
    const key = String(req.headers["sec-websocket-key"] || "");
    if (!match || !key) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const tabId = decodeURIComponent(match[1]);
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = computeWsAccept(key);
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n"
      + "Upgrade: websocket\r\n"
      + "Connection: Upgrade\r\n"
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);

    const sendJsonFrame = (obj: Record<string, unknown>) => {
      if (socket.destroyed) return;
      socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8"), { mask: false }));
    };

    const feed = createWsFrameParser({
      requireMask: true,
      onProtocolError: (code, reason) => {
        try { socket.write(encodeWsClose(code, reason, { mask: false })); } catch { /* ignore */ }
        socket.destroy();
      },
      onFrame: ({ opcode, payload }) => {
        if (opcode === 0x8) {
          try { socket.write(encodeWsClose(1000, "bye", { mask: false })); } catch { /* ignore */ }
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, payload, { mask: false }));
          return;
        }
        if (opcode !== 0x1) return;

        let msg: { id?: number; method?: string; params?: Record<string, unknown> };
        try { msg = JSON.parse(payload.toString("utf8")); } catch { return; }
        if (typeof msg.id !== "number") return;

        if (msg.method === "Page.bringToFront" || msg.method === "Page.enable") {
          sendJsonFrame({ id: msg.id, result: {} });
          return;
        }
        if (msg.method === "Page.navigate") {
          if (typeof msg.params?.url === "string") tab.url = msg.params.url;
          sendJsonFrame({ id: msg.id, result: { frameId: "main" } });
          return;
        }
        if (msg.method === "Runtime.evaluate") {
          const expr = String(msg.params?.expression || "");
          if (expr.includes("exo:web-ai:inspect")) {
            tab.inspectCalls += 1;
            if (tab.sendCalls.length > 0 && tab.afterSendSteps.length > 0) {
              const idx = Math.min(tab.afterSendIndex, tab.afterSendSteps.length - 1);
              const step = tab.afterSendSteps[idx];
              tab.afterSendIndex += 1;
              if (step) {
                tab.generating = step.generating;
                tab.responseCount = step.responseCount;
                tab.lastResponseText = step.lastResponseText;
                if (step.captcha) tab.captcha = step.captcha;
                if (step.login) tab.login = step.login;
                if (typeof step.inputFound === "boolean") tab.inputFound = step.inputFound;
                if (step.url) tab.url = step.url;
                if (step.title) tab.title = step.title;
              }
            }
            sendJsonFrame({
              id: msg.id,
              result: {
                result: {
                  type: "object",
                  value: {
                    url: tab.url,
                    title: tab.title,
                    readyState: tab.readyState,
                    captcha: tab.captcha,
                    login: tab.login,
                    input: { found: tab.inputFound, selector: tab.inputSelector, isContentEditable: true },
                    generating: tab.generating,
                    responseCount: tab.responseCount,
                    lastResponseText: tab.lastResponseText,
                  },
                },
              },
            });
            return;
          }

          if (expr.includes("exo:web-ai:send")) {
            const textMatch = /"text":("(?:[^"\\]|\\.)*")/.exec(expr);
            const sentText = textMatch ? (JSON.parse(textMatch[1]) as string) : "";
            tab.sendCalls.push(sentText);
            sendJsonFrame({
              id: msg.id,
              result: {
                result: {
                  type: "object",
                  value: { submitted: true, method: "button" },
                },
              },
            });
            return;
          }

          sendJsonFrame({ id: msg.id, result: { result: { type: "string", value: "ok" } } });
          return;
        }

        sendJsonFrame({ id: msg.id, error: { code: -32601, message: `Unsupported mock method: ${msg.method}` } });
      },
    });

    socket.on("data", feed);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address();
  port = typeof addr === "object" && addr ? addr.port : 0;

  const close = async () => {
    for (const s of sockets) {
      try { s.destroy(); } catch { /* ignore */ }
    }
    sockets.clear();
    await new Promise<void>((resolveClose) => {
      try {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      } catch {
        resolveClose();
      }
    });
  };
  activeClosers.push(close);

  return {
    port,
    tabs,
    addTab(partial) {
      const created = createDefaultTab(partial);
      tabs.push(created);
      return created;
    },
    close,
  };
}

async function startRouteServer(webServer: ReturnType<typeof createHttpWebServerAdapter>) {
  const server = http.createServer((req, res) => {
    void webServer.dispatch(req, res);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  webServer.setAddress("127.0.0.1", port);
  const close = async () => {
    await new Promise<void>((resolveClose) => {
      try {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      } catch {
        resolveClose();
      }
    });
  };
  activeClosers.push(close);
  return { port, origin: `http://127.0.0.1:${port}`, close };
}

afterEach(async () => {
  while (activeClosers.length > 0) {
    const close = activeClosers.pop();
    if (close) await close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("Browser Web AI CDP Bridge (`daemon/browser-web-ai.mjs`)", () => {
  it("detects local Edge/Chrome browsers cleanly and probes optional Playwright without requiring npm install", async () => {
    const winEnv = {
      PROGRAMFILES: "C:\\Program Files",
      "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
      PATH: "C:\\CustomTools",
    };
    const fakePaths = new Set([
      "c:\\program files (x86)\\microsoft\\edge\\application\\msedge.exe",
      "c:\\program files\\google\\chrome\\application\\chrome.exe",
    ]);
    const detected = detectLocalBrowsers({
      platform: "win32",
      env: winEnv,
      existsSyncFn: (p: string) => fakePaths.has(p.toLowerCase()),
    });
    expect(detected.count).toBe(2);
    expect(detected.preferred?.id).toBe("edge");
    expect(detected.available.map((b: { id: string }) => b.id)).toEqual(["edge", "chrome"]);

    const empty = detectLocalBrowsers({
      platform: "win32",
      env: winEnv,
      existsSyncFn: () => false,
    });
    expect(empty.count).toBe(0);
    expect(empty.preferred).toBeNull();

    // Optional Playwright probe never throws when absent
    const noPw = await detectOptionalPlaywright(async () => {
      throw new Error("MODULE_NOT_FOUND");
    });
    expect(noPw.available).toBe(false);

    // Optional Playwright connectOverCDP works seamlessly when present
    let connectedEndpoint = "";
    const pwRes = await connectPlaywrightOverCdp({
      port: 19222,
      importImpl: async (pkg: string) => {
        if (pkg !== "playwright-core") throw new Error("skip");
        return {
          chromium: {
            connectOverCDP: async (ep: string) => {
              connectedEndpoint = ep;
              return { connected: true };
            },
          },
        };
      },
    });
    expect(pwRes.ok).toBe(true);
    expect(pwRes.packageName).toBe("playwright-core");
    expect(connectedEndpoint).toBe("http://127.0.0.1:19222");
  });

  it("exposes all 7 mainstream providers including Qwen, sanitizes URLs/metadata strictly, and blocks non-loopback CDP URLs", () => {
    expect(Object.keys(WEB_AI_PROVIDERS).sort()).toEqual(["chatgpt", "claude", "deepseek", "doubao", "gemini", "kimi", "qwen"]);
    expect(WEB_AI_PROVIDERS.qwen.name).toContain("通义千问");
    expect(WEB_AI_PROVIDERS.qwen.url).toBe("https://tongyi.aliyun.com/qianwen/");
    expect(sanitizePageUrl("https://chatgpt.com/c/abc-123?token=secret&code=oauth#access_token=xyz")).toBe("https://chatgpt.com/c/abc-123");
    expect(sanitizePageUrl("javascript:alert(1)")).toBe("");

    const cleanRec = sanitizePersistedSession({
      sessionId: "webai-chatgpt-1",
      providerId: "chatgpt",
      providerName: "ChatGPT 网页版",
      pageUrl: "https://chatgpt.com/c/room1?auth=secret",
      status: "ready",
      cookies: [{ name: "sid", value: "top-secret" }],
      password: "never-persist-password",
      authorization: "Bearer abc",
      token: "xyz",
    });
    expect(cleanRec).not.toBeNull();
    expect(cleanRec?.pageUrl).toBe("https://chatgpt.com/c/room1");
    expect(JSON.stringify(cleanRec)).not.toContain("top-secret");
    expect(JSON.stringify(cleanRec)).not.toContain("never-persist-password");
    expect(JSON.stringify(cleanRec)).not.toContain("Bearer");

    expect(() => new CdpClient("ws://evil.example.com:9222/devtools/page/1")).toThrow(/本机回环/);
  });

  it("launches a visible local browser (never headless/stealth), connects ChatGPT, and persists non-sensitive metadata only", async () => {
    const exoHome = makeTempDir("exo-webai-launch-");
    let cdpReady = false;
    const mockCdp = await startMockCdpServer([
      {
        id: "tab-chatgpt-1",
        url: "https://chatgpt.com/c/proj-42?session_ticket=secret_should_not_persist",
        title: "ChatGPT - 架构讨论",
        inputFound: true,
        inputSelector: "#prompt-textarea",
      },
    ]);

    const spawnedCalls: Array<{ exe: string; args: string[]; opts: Record<string, unknown> }> = [];
    const gatedFetch: typeof fetch = async (input, init) => {
      if (!cdpReady) throw new Error("ECONNREFUSED");
      return fetch(input, init);
    };

    const host = createBrowserWebAiHost({
      exoHome,
      cdpPort: mockCdp.port,
      probePorts: [mockCdp.port],
      fetchImpl: gatedFetch,
      detectBrowsersFn: () => ({
        platform: "win32",
        count: 1,
        preferred: { id: "edge", name: "Microsoft Edge", executablePath: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", exists: true },
        available: [{ id: "edge", name: "Microsoft Edge", executablePath: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", exists: true }],
      }),
      spawnImpl: (exe: string, args: string[], opts: Record<string, unknown>) => {
        spawnedCalls.push({ exe, args, opts });
        cdpReady = true;
        return { unref() {} };
      },
      pollIntervalMs: 15,
      stableMs: 25,
      launchWaitMs: 1500,
    });

    const connected = await host.connectProvider({ providerId: "chatgpt", label: "ChatGPT 评审搭子" });
    expect(connected.ok).toBe(true);
    expect(connected.status).toBe("ready");
    expect(connected.pageState).toBe("ready");
    expect(connected.sessionId).toMatch(/^webai-chatgpt-/);

    // Verify browser launch strictly respected visible-window compliance
    expect(spawnedCalls).toHaveLength(1);
    expect(spawnedCalls[0].args).toContain(`--remote-debugging-port=${mockCdp.port}`);
    expect(spawnedCalls[0].args.some((a) => a.startsWith("--user-data-dir="))).toBe(true);
    const joinedArgs = spawnedCalls[0].args.join(" ").toLowerCase();
    expect(joinedArgs).not.toContain("headless");
    expect(joinedArgs).not.toContain("automationcontrolled");
    expect(joinedArgs).not.toContain("stealth");
    expect(spawnedCalls[0].opts.windowsHide).toBe(false);

    // Verify persisted session store contains only clean metadata with query stripped
    const storeFile = join(exoHome, "tape", "web-ai-sessions.json");
    expect(existsSync(storeFile)).toBe(true);
    const rawDisk = readFileSync(storeFile, "utf8");
    expect(rawDisk).not.toContain("secret_should_not_persist");
    expect(rawDisk).not.toContain("cookie");
    const parsedDisk = JSON.parse(rawDisk) as { sessions: Array<{ sessionId: string; pageUrl: string; status: string }> };
    expect(parsedDisk.sessions).toHaveLength(1);
    expect(parsedDisk.sessions[0].pageUrl).toBe("https://chatgpt.com/c/proj-42");
    expect(parsedDisk.sessions[0].status).toBe("ready");
  });

  it("strictly stops and returns needs_human_auth on login pages, Cloudflare/Turnstile/hCaptcha/reCAPTCHA pages, and mid-flight challenges", async () => {
    const exoHome = makeTempDir("exo-webai-compliance-");
    const mockCdp = await startMockCdpServer([
      {
        id: "tab-claude-login",
        url: "https://claude.ai/login",
        title: "Sign in to Claude",
        inputFound: false,
        login: { detected: true, strong: true, signal: "url:/login" },
      },
      {
        id: "tab-chatgpt-captcha",
        url: "https://chatgpt.com/",
        title: "Just a moment...",
        inputFound: false,
        captcha: { detected: true, signal: "selector:iframe[src*='challenges.cloudflare.com']" },
      },
      {
        id: "tab-gemini-midflight",
        url: "https://gemini.google.com/app",
        title: "Gemini",
        inputFound: true,
        afterSendSteps: [
          {
            generating: false,
            responseCount: 0,
            lastResponseText: "",
            inputFound: false,
            title: "安全验证",
            captcha: { detected: true, signal: "selector:.h-captcha" },
          },
        ],
      },
    ]);

    const host = createBrowserWebAiHost({
      exoHome,
      cdpPort: mockCdp.port,
      probePorts: [mockCdp.port],
      pollIntervalMs: 15,
      stableMs: 25,
    });

    // 1. Login page on connect -> immediate stop with needs_human_auth
    const loginRes = await host.connectProvider({ providerId: "claude" });
    expect(loginRes.ok).toBe(false);
    expect(loginRes.status).toBe("needs_human_auth");
    expect(loginRes.pageState).toBe("needs_human_auth");
    expect(loginRes.reason).toBe("login_required");
    expect(loginRes.needsHumanAuth).toBe(true);
    expect(loginRes.message).toContain(HUMAN_AUTH_PROMPT);
    expect(mockCdp.tabs[0].sendCalls).toHaveLength(0);

    // 2. Cloudflare Turnstile / CAPTCHA on connect -> immediate stop with needs_human_auth + captcha_blocked
    const captchaRes = await host.connectProvider({ providerId: "chatgpt" });
    expect(captchaRes.ok).toBe(false);
    expect(captchaRes.status).toBe("needs_human_auth");
    expect(captchaRes.pageState).toBe("captcha_blocked");
    expect(captchaRes.blockedByCaptcha).toBe(true);
    expect(captchaRes.needsHumanAuth).toBe(true);
    expect(captchaRes.message).toContain(HUMAN_AUTH_PROMPT);
    expect(mockCdp.tabs[1].sendCalls).toHaveLength(0);

    // 3. Attempting sendMessage while page is still CAPTCHA-blocked -> pre-send gate blocks with 0 sendCalls
    const blockedSend = await host.sendMessage({
      sessionId: captchaRes.sessionId,
      text: "请帮我审阅这份代码",
    });
    expect(blockedSend.ok).toBe(false);
    expect(blockedSend.sent).toBe(false);
    expect(blockedSend.status).toBe("needs_human_auth");
    expect(blockedSend.pageState).toBe("captcha_blocked");
    expect(blockedSend.message).toContain(HUMAN_AUTH_PROMPT);
    expect(mockCdp.tabs[1].sendCalls).toHaveLength(0);

    // 4. Mid-flight hCaptcha popup after send -> immediately aborts polling and returns needs_human_auth
    const geminiConn = await host.connectProvider({ providerId: "gemini" });
    expect(geminiConn.ok).toBe(true);
    const midRes = await host.sendMessage({
      sessionId: geminiConn.sessionId,
      text: "列出三个实验建议",
      timeoutMs: 2000,
    });
    expect(midRes.ok).toBe(false);
    expect(midRes.status).toBe("needs_human_auth");
    expect(midRes.pageState).toBe("captcha_blocked");
    expect(midRes.needsHumanAuth).toBe(true);
    expect(midRes.message).toContain(HUMAN_AUTH_PROMPT);

    // 5. Discussing Cloudflare/reCAPTCHA in a normal ready chat must NOT false-positive as CAPTCHA
    const normalVerdict = classifyPageInspection({
      url: "https://chatgpt.com/c/tech-chat",
      title: "ChatGPT",
      captcha: { detected: false, signal: "" },
      login: { detected: false, strong: false, signal: "" },
      input: { found: true, selector: "#prompt-textarea" },
    }, WEB_AI_PROVIDERS.chatgpt);
    expect(normalVerdict.status).toBe("ready");
  });

  it("sends message, waits past streaming chunks for stable complete reply, and enforces idempotency deduplication & conflict checks", async () => {
    const exoHome = makeTempDir("exo-webai-send-");
    const mockCdp = await startMockCdpServer([
      {
        id: "tab-deepseek-1",
        url: "https://chat.deepseek.com/a/chat/s/demo-1",
        title: "DeepSeek",
        inputFound: true,
        responseCount: 1,
        lastResponseText: "上一轮历史回复",
        afterSendSteps: [
          { generating: true, responseCount: 2, lastResponseText: "第一段草稿..." },
          { generating: true, responseCount: 2, lastResponseText: "第一段草稿...正在补充关键结论" },
          { generating: false, responseCount: 2, lastResponseText: "完整盲审意见：方案 B 在并发安全边界上更稳妥。" },
          { generating: false, responseCount: 2, lastResponseText: "完整盲审意见：方案 B 在并发安全边界上更稳妥。" },
        ],
      },
    ]);

    const host = createBrowserWebAiHost({
      exoHome,
      cdpPort: mockCdp.port,
      probePorts: [mockCdp.port],
      pollIntervalMs: 15,
      stableMs: 25,
    });

    const conn = await host.connectProvider({ providerId: "deepseek" });
    expect(conn.ok).toBe(true);

    const first = await host.sendMessage({
      sessionId: conn.sessionId,
      text: "请对比方案 A 与方案 B 的并发安全性",
      requestId: "req-blind-review-001",
      timeoutMs: 3000,
    });
    expect(first.ok).toBe(true);
    expect(first.idempotent).toBe(false);
    expect(first.completed).toBe(true);
    expect(first.reply).toBe("完整盲审意见：方案 B 在并发安全边界上更稳妥。");
    expect(mockCdp.tabs[0].sendCalls).toEqual(["请对比方案 A 与方案 B 的并发安全性"]);

    // Same requestId + same text -> deduplicated cached reply, zero duplicate browser sends
    const retry = await host.sendMessage({
      sessionId: conn.sessionId,
      text: "请对比方案 A 与方案 B 的并发安全性",
      requestId: "req-blind-review-001",
    });
    expect(retry.ok).toBe(true);
    expect(retry.idempotent).toBe(true);
    expect(retry.reply).toBe(first.reply);
    expect(mockCdp.tabs[0].sendCalls).toHaveLength(1);

    // Same requestId + different text -> strict 409 conflict
    const conflict = await host.sendMessage({
      sessionId: conn.sessionId,
      text: "改问一个完全不同的问题",
      requestId: "req-blind-review-001",
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.httpStatus).toBe(409);
    expect(conflict.conflict).toBe(true);
    expect(conflict.reason).toBe("idempotency_key_conflict");
    expect(mockCdp.tabs[0].sendCalls).toHaveLength(1);
  });

  it("normalizes listSessions for session-relay and serves all HTTP routes end-to-end", async () => {
    const exoHome = makeTempDir("exo-webai-routes-");
    const mockCdp = await startMockCdpServer([
      {
        id: "tab-kimi-1",
        url: "https://kimi.moonshot.cn/chat/room-9",
        title: "Kimi 文献助手",
        inputFound: true,
        afterSendSteps: [
          { generating: false, responseCount: 1, lastResponseText: "Kimi 回复：已完成文献要点提炼。" },
          { generating: false, responseCount: 1, lastResponseText: "Kimi 回复：已完成文献要点提炼。" },
        ],
      },
    ]);

    const webServer = createHttpWebServerAdapter();
    let allowAccess = true;
    const mounted = mountBrowserWebAiRoutes(webServer, {
      exoHome,
      cdpPort: mockCdp.port,
      probePorts: [mockCdp.port],
      pollIntervalMs: 15,
      stableMs: 25,
      detectBrowsersFn: () => ({
        platform: "win32",
        count: 1,
        preferred: { id: "chrome", name: "Google Chrome", executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", exists: true },
        available: [{ id: "chrome", name: "Google Chrome", executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", exists: true }],
      }),
      checkAccess: () => (allowAccess ? { ok: true, status: 200, error: "" } : { ok: false, status: 403, error: "仅允许本机访问" }),
    });
    const { origin } = await startRouteServer(webServer);

    try {
      // 1. GET /api/exoskeleton/web-ai/status
      const stRes = await fetch(`${origin}/api/exoskeleton/web-ai/status`);
      expect(stRes.status).toBe(200);
      const stData = (await stRes.json()) as {
        ok: boolean;
        cdp: { connected: boolean; port: number };
        providers: Array<{ id: string }>;
        browsers: { count: number };
      };
      expect(stData.ok).toBe(true);
      expect(stData.cdp.connected).toBe(true);
      expect(stData.cdp.port).toBe(mockCdp.port);
      expect(stData.browsers.count).toBe(1);
      expect(stData.providers.map((p) => p.id)).toContain("kimi");
      expect(stData.providers.map((p) => p.id)).toContain("doubao");
      expect(stData.providers.map((p) => p.id)).toContain("qwen");

      // 2. POST /api/exoskeleton/web-ai/connect (existing kimi tab + opens new doubao tab via /json/new)
      const connKimiRes = await fetch(`${origin}/api/exoskeleton/web-ai/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providerId: "kimi", label: "Kimi 论文助手" }),
      });
      expect(connKimiRes.status).toBe(200);
      const connKimi = (await connKimiRes.json()) as { ok: boolean; sessionId: string; status: string };
      expect(connKimi.ok).toBe(true);
      expect(connKimi.status).toBe("ready");

      const connDoubaoRes = await fetch(`${origin}/api/exoskeleton/web-ai/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providerId: "doubao" }),
      });
      expect(connDoubaoRes.status).toBe(200);
      const connDoubao = (await connDoubaoRes.json()) as { ok: boolean; sessionId: string; openedNewTab: boolean };
      expect(connDoubao.ok).toBe(true);
      expect(connDoubao.openedNewTab).toBe(true);

      // 3. listSessions() aligns 100% with session-relay host shape
      const listed = mounted.listSessions();
      expect(listed.hostId).toBe(WEB_AI_HOST_ID);
      expect(listed.hostName).toBe(WEB_AI_HOST_NAME);
      expect(listed.online).toBe(true);
      expect(listed.callable).toBe(true);
      expect(listed.sessionCount).toBe(2);
      expect(listed.sessions[0]).toMatchObject({
        id: connKimi.sessionId,
        sessionId: connKimi.sessionId,
        hostId: "web-ai",
        providerId: "kimi",
        title: "Kimi 论文助手",
        model: "kimi",
        runState: "RUN_STATE_IDLE",
        source: "browser_cdp",
      });

      // 4. POST /api/exoskeleton/web-ai/send
      const sendRes = await fetch(`${origin}/api/exoskeleton/web-ai/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: connKimi.sessionId,
          text: "请总结这篇论文的核心创新点",
          requestId: "http-req-1",
        }),
      });
      expect(sendRes.status).toBe(200);
      const sendData = (await sendRes.json()) as { ok: boolean; reply: string; completed: boolean };
      expect(sendData.ok).toBe(true);
      expect(sendData.completed).toBe(true);
      expect(sendData.reply).toBe("Kimi 回复：已完成文献要点提炼。");

      // 5. POST /api/exoskeleton/web-ai/disconnect
      const discRes = await fetch(`${origin}/api/exoskeleton/web-ai/disconnect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: connKimi.sessionId }),
      });
      expect(discRes.status).toBe(200);
      const discData = (await discRes.json()) as { ok: boolean; disconnected: boolean; remainingCount: number };
      expect(discData.ok).toBe(true);
      expect(discData.disconnected).toBe(true);
      expect(discData.remainingCount).toBe(1);

      // 6. HTTP method & access guard checks
      const wrongMethod = await fetch(`${origin}/api/exoskeleton/web-ai/connect`, { method: "GET" });
      expect(wrongMethod.status).toBe(405);

      allowAccess = false;
      const denied = await fetch(`${origin}/api/exoskeleton/web-ai/status`);
      expect(denied.status).toBe(403);
    } finally {
      mounted.dispose();
    }
  });

  it("handles browser_unavailable honestly, resumes after human login, restores persisted sessions, and deduplicates concurrent in-flight sends", async () => {
    const exoHome = makeTempDir("exo-webai-edge-");

    // 1. No browser installed & CDP unreachable -> honest browser_unavailable (503)
    const offlineHost = createBrowserWebAiHost({
      exoHome,
      cdpPort: 19991,
      probePorts: [19991],
      fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
      detectBrowsersFn: () => ({ platform: "win32", count: 0, preferred: null, available: [] }),
    });
    const unavailable = await offlineHost.connectProvider({ providerId: "chatgpt" });
    expect(unavailable.ok).toBe(false);
    expect(unavailable.httpStatus).toBe(503);
    expect(unavailable.status).toBe("browser_unavailable");
    expect(unavailable.pageState).toBe("browser_unavailable");

    // 2. Human completes login -> second connect reuses same sessionId and transitions to ready
    const mockCdp = await startMockCdpServer([
      {
        id: "tab-custom-1",
        url: "https://my-internal-ai.example.com/login",
        title: "登录",
        inputFound: false,
        login: { detected: true, strong: true, signal: "url:/login" },
      },
    ]);
    const host1 = createBrowserWebAiHost({
      exoHome,
      cdpPort: mockCdp.port,
      probePorts: [mockCdp.port],
      pollIntervalMs: 15,
      stableMs: 25,
    });
    host1.registerProvider({
      id: "lab-ai",
      name: "实验室内部网页 AI",
      url: "https://my-internal-ai.example.com/chat",
      urlPatterns: ["my-internal-ai.example.com"],
      loginUrlPatterns: ["/login"],
      inputSelectors: ["#chat-box"],
      responseSelectors: [".ai-msg"],
    });

    const beforeAuth = await host1.connectProvider({ providerId: "lab-ai" });
    expect(beforeAuth.ok).toBe(false);
    expect(beforeAuth.status).toBe("needs_human_auth");
    const firstSessionId = beforeAuth.sessionId;

    // Simulate user finishing login manually in the visible browser window
    mockCdp.tabs[0].url = "https://my-internal-ai.example.com/chat/42";
    mockCdp.tabs[0].title = "实验室 AI";
    mockCdp.tabs[0].inputFound = true;
    mockCdp.tabs[0].login = { detected: false, strong: false, signal: "" };
    mockCdp.tabs[0].afterSendSteps = [
      { generating: true, responseCount: 1, lastResponseText: "处理中..." },
      { generating: false, responseCount: 1, lastResponseText: "并发请求合并完成。" },
      { generating: false, responseCount: 1, lastResponseText: "并发请求合并完成。" },
    ];

    const afterAuth = await host1.connectProvider({ providerId: "lab-ai" });
    expect(afterAuth.ok).toBe(true);
    expect(afterAuth.status).toBe("ready");
    expect(afterAuth.sessionId).toBe(firstSessionId);

    // 3. New host instance restores persisted session metadata from disk
    const host2 = createBrowserWebAiHost({
      exoHome,
      cdpPort: mockCdp.port,
      probePorts: [mockCdp.port],
      pollIntervalMs: 15,
      stableMs: 25,
    });
    expect(host2.listSessions().sessions.some((s: { sessionId: string; status: string }) => s.sessionId === firstSessionId && s.status === "ready")).toBe(true);

    // 4. Two concurrent sends with identical requestId merge into a single real browser send
    const [r1, r2] = await Promise.all([
      host2.sendMessage({ sessionId: firstSessionId, text: "只发送一次测试", requestId: "concurrent-req-1", timeoutMs: 3000 }),
      host2.sendMessage({ sessionId: firstSessionId, text: "只发送一次测试", requestId: "concurrent-req-1", timeoutMs: 3000 }),
    ]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r1.reply).toBe("并发请求合并完成。");
    expect(r2.reply).toBe("并发请求合并完成。");
    expect(r2.idempotent).toBe(true);
    expect(mockCdp.tabs[0].sendCalls).toHaveLength(1);
  });
});
