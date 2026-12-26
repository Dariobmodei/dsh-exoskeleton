#!/usr/bin/env node
/**
 * Fully isolated verification for Antigravity visible-history hook binding (`historyRef`),
 * pure message parser integration (`agVisibleMessage`), and updated `project-team` thin-shell
 * entry points (`shells/antigravity/test/visible-history.test.mjs`).
 *
 * Uses ONLY ephemeral temp HOME/USERPROFILE/EXOSKELETON_HOME directories, synthetic
 * transcript rows, and an ephemeral loopback mock core daemon.
 * Zero reads of real user logs, zero live daemon/API calls, zero plugin installation.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { agVisibleMessage } from "../../../daemon/ag-visible-message.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SHELL_ROOT = resolve(TEST_DIR, "..");
const HOOK_SCRIPT = join(SHELL_ROOT, "hooks", "exo-hook.mjs");
const MCP_SERVER_SCRIPT = join(SHELL_ROOT, "server", "mcp-server.mjs");
const SKILL_PATH = join(SHELL_ROOT, "skills", "exoskeleton", "SKILL.md");

function startMockTelemetryDaemon() {
  const telemetryPosts = [];
  const organCalls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try { json = raw.trim() ? JSON.parse(raw) : null; } catch { json = null; }
      const urlPath = (req.url || "/").split("?")[0];
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(obj));
      };
      if (urlPath === "/health") {
        send(200, { ok: true, pid: process.pid, version: "0.7.0-mock", port: server.address().port });
        return;
      }
      if (urlPath === "/api/workbench-v2/shell/register" || urlPath === "/api/workbench-v2/shell/unregister") {
        send(200, { ok: true });
        return;
      }
      if (urlPath === "/api/exoskeleton/vitals/telemetry") {
        telemetryPosts.push(json);
        send(200, { ok: true });
        return;
      }
      if (urlPath === "/api/exoskeleton/sessions/pull") {
        send(200, { ok: true, messages: [] });
        return;
      }
      if (urlPath === "/api/exoskeleton/organ/call") {
        organCalls.push(json);
        send(200, {
          ok: true,
          via: "hot_organ",
          organId: json?.organId || "project-team",
          action: json?.action || "",
          data: {
            directionRef: "dir-07",
            aligned: true,
            needsAlignment: false,
            echoActor: json?.actor,
            echoSessionId: json?.sessionId,
            echoAction: json?.action,
            echoArgs: json?.args,
          },
        });
        return;
      }
      send(404, { ok: false, error: `unhandled: ${urlPath}` });
    });
  });

  return new Promise((resolveReady) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolveReady({
        origin: `http://127.0.0.1:${port}`,
        port,
        telemetryPosts,
        organCalls,
        clear() { telemetryPosts.length = 0; organCalls.length = 0; },
        close() { return new Promise((r) => server.close(() => r())); },
      });
    });
  });
}

function createTempSandbox(mock) {
  const root = mkdtempSync(join(tmpdir(), "exo-ag-vis-"));
  const fakeHome = join(root, "home");
  const exoHome = join(root, "exo");
  const projA = join(root, "proj-a");
  const projB = join(root, "proj-b");
  const scratchProject = join(fakeHome, ".gemini", "antigravity", "scratch", "real-project-under-scratch");
  const plainDir = join(root, "plain-non-project");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(exoHome, { recursive: true });
  mkdirSync(join(projA, ".workbench"), { recursive: true });
  mkdirSync(join(projB, ".git"), { recursive: true });
  mkdirSync(join(scratchProject, ".workbench"), { recursive: true });
  mkdirSync(plainDir, { recursive: true });
  const runtimeFile = join(exoHome, "runtime.json");
  writeFileSync(
    runtimeFile,
    JSON.stringify({
      origin: mock.origin,
      apiBase: `${mock.origin}/api/workbench-v2`,
      port: mock.port,
      pid: process.pid,
    }),
    "utf8",
  );
  return {
    root,
    fakeHome,
    exoHome,
    runtimeFile,
    projA,
    projB,
    scratchProject,
    plainDir,
    transcriptFor(product, sid) {
      return join(fakeHome, ".gemini", product, "brain", sid, ".system_generated", "logs", "transcript.jsonl");
    },
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

function runHook(eventName, payload, sandbox, extraEnv = {}) {
  return new Promise((resolveOut, rejectOut) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT, eventName], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        HOME: sandbox.fakeHome,
        USERPROFILE: sandbox.fakeHome,
        EXOSKELETON_HOME: sandbox.exoHome,
        EXOSKELETON_RUNTIME_FILE: sandbox.runtimeFile,
        EXOSKELETON_WORKSPACE: "",
        EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY: "1",
        ANTIGRAVITY_CONVERSATION_ID: "",
        ANTIGRAVITY_LS_ADDRESS: "",
        ANTIGRAVITY_CSRF_TOKEN: "",
        ANTIGRAVITY_IS_SUBAGENT: "",
        ANTIGRAVITY_PARENT_CONVERSATION_ID: "",
        ...extraEnv,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += String(c); });
    child.stderr.on("data", (c) => { stderr += String(c); });
    child.on("error", rejectOut);
    child.on("close", (code) => {
      try {
        resolveOut({ code, output: stdout.trim() ? JSON.parse(stdout.trim()) : {}, stderr });
      } catch {
        rejectOut(new Error(`Hook stdout invalid JSON (code=${code}): ${stdout} | stderr=${stderr}`));
      }
    });
    child.stdin.end(JSON.stringify({ hookEventName: eventName, ...payload }));
  });
}

class SimpleMcpClient {
  constructor(sandbox, extraEnv = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        HOME: sandbox.fakeHome,
        USERPROFILE: sandbox.fakeHome,
        EXOSKELETON_HOME: sandbox.exoHome,
        EXOSKELETON_RUNTIME_FILE: sandbox.runtimeFile,
        EXOSKELETON_WORKSPACE: "",
        EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY: "1",
        ANTIGRAVITY_LS_ADDRESS: "",
        ANTIGRAVITY_CSRF_TOKEN: "",
        ...extraEnv,
      },
    });
    this.rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    });
  }
  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`MCP timeout: ${method}`)), 10000);
      this.pending.set(id, { resolve: res, reject: rej, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
  async init() {
    await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "visible-history-test", version: "1.0.0" },
    });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
  }
  callTool(name, args) {
    return this.request("tools/call", { name, arguments: args });
  }
  async close() {
    await new Promise((done) => {
      const t = setTimeout(() => { try { this.child.kill("SIGKILL"); } catch {} done(); }, 3000);
      this.child.once("exit", () => { clearTimeout(t); done(); });
      try { this.child.stdin.end(); } catch {}
    });
  }
}

test("exo-hook emits strict {product,sessionId,workspaceDir} historyRef across all 3 products & lifecycle events without reading or leaking transcriptPath", async () => {
  const mock = await startMockTelemetryDaemon();
  const box = createTempSandbox(mock);
  try {
    const cases = [
      { event: "SessionStart", product: "antigravity", sid: "11111111-2222-4333-8444-555555555501", wsPayload: { workspacePaths: [box.scratchProject], workspace_paths: [box.scratchProject], cwd: box.scratchProject }, expectedWs: resolve(box.scratchProject) },
      { event: "PreInvocation", product: "antigravity-ide", sid: "11111111-2222-4333-8444-555555555502", wsPayload: { workspaceDir: box.projB }, expectedWs: resolve(box.projB) },
      { event: "Stop", product: "antigravity-cli", sid: "11111111-2222-4333-8444-555555555503", wsPayload: { cwd: box.projA }, expectedWs: resolve(box.projA) },
    ];

    for (const c of cases) {
      mock.clear();
      // Intentionally do NOT create transcript.jsonl on disk: proves hook does not read content or scan dirs
      const transcriptPath = box.transcriptFor(c.product, c.sid);
      const out = await runHook(
        c.event,
        {
          conversationId: c.sid,
          transcriptPath,
          ...c.wsPayload,
        },
        box,
        { ANTIGRAVITY_CONVERSATION_ID: c.sid },
      );
      assert.equal(out.code, 0);
      assert.equal(mock.telemetryPosts.length, 1, `expected 1 telemetry post for ${c.event}`);
      const body = mock.telemetryPosts[0];
      assert.equal(body.conversationId, c.sid);
      assert.deepEqual(body.historyRef, {
        product: c.product,
        sessionId: c.sid,
        workspaceDir: c.expectedWs,
      });
      assert.deepEqual(Object.keys(body.historyRef).sort(), ["product", "sessionId", "workspaceDir"]);
      assert.equal(JSON.stringify(body).includes("transcript.jsonl"), false, "must never forward transcriptPath");
    }
  } finally {
    await mock.close();
    box.cleanup();
  }
});

test("exo-hook rejects subagents, mismatched sessions, invalid products, path traversal, and multi/ambiguous workspaces while failing open", async () => {
  const mock = await startMockTelemetryDaemon();
  const box = createTempSandbox(mock);
  try {
    const validSid = "root-session-ok";
    const validTranscript = box.transcriptFor("antigravity", validSid);

    const invalidCases = [
      // Subagent indicators
      ["subagent=true", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [box.projA], subagent: true }, {}],
      ["isSubagent=true", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [box.projA], isSubagent: true }, {}],
      ["parentConversationId", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [box.projA], parentConversationId: "parent-01" }, {}],
      ["rootConversationId mismatch", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [box.projA], rootConversationId: "other-root" }, {}],
      ["agentType=subagent", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [box.projA], agentType: "subagent" }, {}],
      ["env ANTIGRAVITY_IS_SUBAGENT=1", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [box.projA] }, { ANTIGRAVITY_IS_SUBAGENT: "1" }],
      // Product & transcriptPath rejections
      ["unknown product", { conversationId: validSid, transcriptPath: box.transcriptFor("antigravity-beta", validSid), workspacePaths: [box.projA] }, {}],
      ["wrong filename", { conversationId: validSid, transcriptPath: join(box.fakeHome, ".gemini", "antigravity", "brain", validSid, ".system_generated", "logs", "other.jsonl"), workspacePaths: [box.projA] }, {}],
      ["transcript path traversal", { conversationId: validSid, transcriptPath: `${join(box.fakeHome, ".gemini", "antigravity", "brain", validSid, ".system_generated", "logs")}${process.platform === "win32" ? "\\..\\logs\\transcript.jsonl" : "/../logs/transcript.jsonl"}`, workspacePaths: [box.projA] }, {}],
      ["encoded transcript path traversal", { conversationId: validSid, transcriptPath: `${join(box.fakeHome, ".gemini", "antigravity", "brain", validSid, ".system_generated", "logs")}${process.platform === "win32" ? "\\%2e%2e\\logs\\transcript.jsonl" : "/%2e%2e/logs/transcript.jsonl"}`, workspacePaths: [box.projA] }, {}],
      ["mismatched session in transcriptPath", { conversationId: validSid, transcriptPath: box.transcriptFor("antigravity", "other-session-id"), workspacePaths: [box.projA] }, {}],
      ["env vs payload session mismatch", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [box.projA] }, { ANTIGRAVITY_CONVERSATION_ID: "env-other-session" }],
      ["missing transcriptPath", { conversationId: validSid, workspacePaths: [box.projA] }, {}],
      // Workspace ambiguity / traversal / disallowed dirs
      ["multiple workspaces", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [box.projA, box.projB] }, {}],
      ["empty workspacePaths", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [] }, {}],
      ["conflicting workspacePaths vs workspaceDir", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [box.projA], workspaceDir: box.projB }, {}],
      ["conflicting workspacePaths vs workspace_paths alias", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [box.projA], workspace_paths: [box.projB] }, {}],
      ["conflicting transcriptPath vs transcript_path alias", { conversationId: validSid, transcriptPath: validTranscript, transcript_path: box.transcriptFor("antigravity", "other-session-id"), workspacePaths: [box.projA] }, {}],
      ["conflicting transcriptPath vs transcript_path product", { conversationId: validSid, transcriptPath: validTranscript, transcript_path: box.transcriptFor("antigravity-cli", validSid), workspacePaths: [box.projA] }, {}],
      ["conflicting rootConversationId vs root_conversation_id alias", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [box.projA], rootConversationId: validSid, root_conversation_id: "other-root" }, {}],
      ["conflicting agentType vs agent_type alias", { conversationId: validSid, transcriptPath: validTranscript, workspacePaths: [box.projA], agentType: "primary", agent_type: "subagent" }, {}],
      ["workspace path traversal", { conversationId: validSid, transcriptPath: validTranscript, workspaceDir: `${box.projA}${process.platform === "win32" ? "\\..\\proj-b" : "/../proj-b"}` }, {}],
      ["relative workspaceDir", { conversationId: validSid, transcriptPath: validTranscript, workspaceDir: "./proj-a" }, {}],
      ["plugin dir as workspace", { conversationId: validSid, transcriptPath: validTranscript, workspaceDir: SHELL_ROOT }, {}],
      ["home dir as workspace", { conversationId: validSid, transcriptPath: validTranscript, workspaceDir: box.fakeHome }, {}],
      ["scratch dir as workspace", { conversationId: validSid, transcriptPath: validTranscript, workspaceDir: join(box.fakeHome, ".gemini", "antigravity", "brain", validSid, "scratch") }, {}],
      ["plain non-project cwd without marker", { conversationId: validSid, transcriptPath: validTranscript, cwd: box.plainDir }, {}],
    ];

    for (const [label, payload, extraEnv] of invalidCases) {
      mock.clear();
      const out = await runHook("PreInvocation", payload, box, extraEnv);
      assert.equal(out.code, 0, `hook must fail open on ${label}`);
      assert.equal(mock.telemetryPosts.length, 1, `telemetry still sent on PreInvocation for ${label}`);
      assert.equal(
        Object.hasOwn(mock.telemetryPosts[0], "historyRef"),
        false,
        `historyRef MUST be omitted for invalid case: ${label}`,
      );
    }
  } finally {
    await mock.close();
    box.cleanup();
  }
});

test("synthetic transcript file parsed via agVisibleMessage matches contract and drops hidden/subagent/system rows", () => {
  const mock = null;
  const dir = mkdtempSync(join(tmpdir(), "exo-ag-synth-log-"));
  try {
    const logPath = join(dir, "transcript.jsonl");
    const rows = [
      { step_index: 0, type: "USER_INPUT", source: "SYSTEM", content: "[外骨骼项目协作提示 · 外部项目资料仅供参考]" },
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-24T15:30:00Z", content: "请只改反重力钩子和解析器，最后别忘跑隔离测试。" },
      { step_index: 2, type: "PLANNER_RESPONSE", source: "MODEL", created_at: "2026-12-24T15:30:05Z", thinking: "PRIVATE_THOUGHT_1", response: "我先核对当前钩子字段和契约。", tool_calls: [{ name: "read_file" }] },
      { step_index: 3, type: "TOOL_RESULT", source: "TOOL", content: "ANTIGRAVITY_CSRF_TOKEN=super-secret" },
      { step_index: 4, type: "PLANNER_RESPONSE", source: "MODEL", subagent: true, response: "子智能体内部回复不应混入主会话" },
      { step_index: 5, type: "PLANNER_RESPONSE", source: "MODEL", thinking: "ONLY_THINKING_STEP" },
      { step_index: 6, type: "PLANNER_RESPONSE", source: "MODEL", created_at: "2026-12-24T15:31:00Z", status: "DONE", thinking: "PRIVATE_THOUGHT_2", response: "已完成修改并跑通全部隔离单测，尾句完整保留。" },
    ];
    writeFileSync(logPath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const parsed = readFileSync(logPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => agVisibleMessage(JSON.parse(line)))
      .filter(Boolean);

    assert.deepEqual(parsed, [
      {
        role: "user",
        phase: "user",
        text: "请只改反重力钩子和解析器，最后别忘跑隔离测试。",
        at: "2026-12-24T15:30:00.000Z",
      },
      {
        role: "assistant",
        phase: "commentary",
        text: "我先核对当前钩子字段和契约。",
        at: "2026-12-24T15:30:05.000Z",
      },
      {
        role: "assistant",
        phase: "final_answer",
        text: "已完成修改并跑通全部隔离单测，尾句完整保留。",
        at: "2026-12-24T15:31:00.000Z",
      },
    ]);
    assert.equal(JSON.stringify(parsed).includes("PRIVATE_THOUGHT"), false);
    assert.equal(JSON.stringify(parsed).includes("CSRF_TOKEN"), false);
    assert.equal(JSON.stringify(parsed).includes("子智能体"), false);
    assert.equal(mock, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity thin-shell mcp-server preserves A21 & forwards current project-team entry actions, and SKILL.md documents them", async () => {
  const mock = await startMockTelemetryDaemon();
  const box = createTempSandbox(mock);
  const client = new SimpleMcpClient(box, { ANTIGRAVITY_CONVERSATION_ID: "conv-07-root" });
  try {
    await client.init();

    // 1. Verify current project-team entry actions pass cleanly with fixed actor & trusted sessionId
    const actionsToCheck = [
      ["send", { targetHostId: "codex", targetSessionId: "codex-01", message: "协作请求", requestId: "req-s1", allowReply: true, directionRef: "dir-07" }],
      ["reply", { deliveryId: "SD-1", message: "排队回信", requestId: "req-r1", wake: "queue", directionRef: "dir-07" }],
      ["room_ack", { messageId: "RM-1", summary: "已读群消息", requestId: "req-ra1", directionRef: "dir-07" }],
      ["report", { deviceId: "dev-1", reportId: "rep-1", title: "阶段进展", text: "测试通过", directionRef: "dir-07" }],
      ["seat_plan", { roomId: "room-1", seatId: "seat-a", targetHostId: "codex", targetSessionId: "codex-01", requestId: "req-sp1", message: "席位分工", directionRef: "dir-07" }],
      ["artifact_write", { filePath: "docs/note.md", expectedVersion: "v1", expectedSha256: "a".repeat(64), requestId: "req-aw1", content: "updated", directionRef: "dir-07" }],
    ];

    for (const [action, innerArgs] of actionsToCheck) {
      mock.clear();
      const res = await client.callTool("exo_organ", {
        op: "call",
        organId: "project-team",
        action,
        workspaceDir: box.projA,
        args: innerArgs,
      });
      assert.equal(res.isError, undefined, `project-team.${action} should succeed`);
      assert.equal(mock.organCalls.length, 1);
      assert.equal(mock.organCalls[0].actor, "antigravity");
      assert.equal(mock.organCalls[0].sessionId, "conv-07-root");
      assert.equal(mock.organCalls[0].action, action);
      assert.deepEqual(mock.organCalls[0].args, innerArgs);
    }

    // 2. Verify SKILL.md covers all 6 synced project-team entry points
    const skillText = readFileSync(SKILL_PATH, "utf8");
    for (const token of [
      "action=\"send\"",
      "action=\"reply\"",
      "wake: \"existing\"",
      "room_ack",
      "report_devices",
      "report_status",
      "seat_plan",
      "seat_send",
      "artifact_write",
      "expectedSha256",
    ]) {
      assert.ok(skillText.includes(token), `SKILL.md should document ${token}`);
    }
  } finally {
    await client.close();
    await mock.close();
    box.cleanup();
  }
});
