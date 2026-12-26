import { testHostEnv } from "../scripts/test-support/host-env.mjs";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { createExoskeletonShellBridge } from "../shells/core-bridge.mjs";
import { startExoskeletonDaemon } from "./server.mjs";

const REPO_ROOT = resolve(process.cwd());
const MCP_BRIDGE_SCRIPT = join(REPO_ROOT, "scripts", "mcp-bridge.mjs");

const tempDirs: string[] = [];
const liveDaemons: Array<{ close: () => Promise<void> }> = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function normPath(p: string): string {
  const clean = resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? clean.toLowerCase() : clean;
}

class StdioMcpBridgeClient {
  nextId = 1;
  pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  stderrLines: string[] = [];
  child: ReturnType<typeof spawn>;
  rl: ReturnType<typeof createInterface>;

  constructor(env: Record<string, string>) {
    this.child = spawn(process.execPath, [MCP_BRIDGE_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: testHostEnv(env.EXOSKELETON_HOME, env),
    });
    this.rl = createInterface({ input: this.child.stdout!, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: any;
      try { msg = JSON.parse(trimmed); } catch { return; }
      if (msg && typeof msg.id === "number" && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      }
    });
    this.child.stderr?.on("data", (chunk) => this.stderrLines.push(String(chunk)));
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`Timeout waiting for ${method}: ${this.stderrLines.join("")}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null) return;
    await new Promise<void>((done) => {
      const t = setTimeout(() => {
        try { this.child.kill("SIGKILL"); } catch {}
        done();
      }, 3000);
      this.child.once("exit", () => {
        clearTimeout(t);
        done();
      });
      try { this.child.stdin?.end(); } catch {}
    });
  }
}

async function mcpHttpCall(origin: string, name: string, args: Record<string, unknown>, id = 1): Promise<any> {
  const res = await fetch(`${origin}/api/exoskeleton/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: any };
  return body.result;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) { try { await fn(); } catch {} }
  }
  while (liveDaemons.length > 0) {
    const d = liveDaemons.pop();
    if (d) await d.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }
  }
});

describe("Multi-workspace routing & MCP closure regression matrix (R1–R6 + ChemSmith #1–#5 + EXO-01–05)", () => {
  it("R1 + R2: routes HTTP /state, HTTP MCP, and stdio mcp-bridge consistently to workspace B and distinguishes two 8-section workspaces", async () => {
    const root = makeTempDir("exo-r1-r2-");
    const exoHome = join(root, "exo-home");
    const wsA = join(root, "ws-a");
    const wsB = join(root, "ws-b");
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const daemon = await startExoskeletonDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir: exoHome,
      workspaceDir: wsA,
      runtimeFilePath: join(exoHome, "runtime.json"),
      legacyEndpointPath: null,
    });
    liveDaemons.push(daemon);

    // Seed 8 distinct sections in A and 8 completely different sections in B via MCP exo_organ(call, wb_plan)
    const idsA: string[] = [];
    const idsB: string[] = [];
    for (let i = 1; i <= 8; i += 1) {
      const idA = `alpha-sec-${i}`;
      const idB = `beta-sec-${i}`;
      idsA.push(idA);
      idsB.push(idB);
      const rA = await mcpHttpCall(daemon.origin, "exo_organ", {
        op: "call",
        organId: "wb_plan",
        workspaceDir: wsA,
        args: { action: "commit", node: { id: idA, title: `A 章节 ${i}`, summary: `A 内容 ${i}` } },
      }, i * 2);
      expect(rA.isError).not.toBe(true);
      expect(normPath(rA.structuredContent.workspaceDir)).toBe(normPath(wsA));

      const rB = await mcpHttpCall(daemon.origin, "exo_organ", {
        op: "call",
        organId: "wb_plan",
        workspaceDir: wsB,
        args: { action: "commit", node: { id: idB, title: `B 章节 ${i}`, summary: `B 内容 ${i}` } },
      }, i * 2 + 1);
      expect(rB.isError).not.toBe(true);
      expect(normPath(rB.structuredContent.workspaceDir)).toBe(normPath(wsB));
      expect(String(rB.structuredContent.data?.workbenchUrl || "")).toContain("workspaceDir=");
    }

    // 1. HTTP GET /state?workspaceDir=B
    const httpStateB = (await (await fetch(`${daemon.apiBase}/state?workspaceDir=${encodeURIComponent(wsB)}`)).json()) as any;
    expect(normPath(httpStateB.workspaceDir)).toBe(normPath(wsB));
    const httpIdsB = httpStateB.blueprint.nodes.map((n: any) => n.id);
    expect(httpIdsB).toEqual(idsB);

    const httpStateA = (await (await fetch(`${daemon.apiBase}/state?workspaceDir=${encodeURIComponent(wsA)}`)).json()) as any;
    expect(normPath(httpStateA.workspaceDir)).toBe(normPath(wsA));
    expect(httpStateA.blueprint.nodes.map((n: any) => n.id)).toEqual(idsA);

    // 2. HTTP MCP exo_exec(state, workspaceDir=B)
    const mcpStateB = await mcpHttpCall(daemon.origin, "exo_exec", { op: "state", workspaceDir: wsB }, 50);
    expect(mcpStateB.isError).not.toBe(true);
    expect(normPath(mcpStateB.structuredContent.workspaceDir)).toBe(normPath(wsB));
    expect(mcpStateB.content[0].text).toContain(wsB);
    expect(mcpStateB.structuredContent.state.blueprint.nodes.map((n: any) => n.id)).toEqual(idsB);

    // 3. stdio scripts/mcp-bridge.mjs with env pointing at A, explicit workspaceDir=B must win
    const bridge = new StdioMcpBridgeClient({
      EXOSKELETON_HOME: exoHome,
      EXOSKELETON_RUNTIME_FILE: daemon.runtimeFilePath,
      EXOSKELETON_WORKSPACE: wsA,
    });
    cleanups.push(() => bridge.close());
    await bridge.request("initialize", { protocolVersion: "2025-03-26" });

    const stdioStateB = await bridge.request("tools/call", {
      name: "exo_exec",
      arguments: { op: "state", workspaceDir: wsB },
    });
    expect(stdioStateB.isError).not.toBe(true);
    expect(normPath(stdioStateB.structuredContent.workspaceDir)).toBe(normPath(wsB));
    expect(stdioStateB.structuredContent.state.blueprint.nodes.map((n: any) => n.id)).toEqual(idsB);

    // Confirm /workspaces lists both A and B with accurate blueprint node counts
    const wsList = (await (await fetch(`${daemon.apiBase}/workspaces`)).json()) as any;
    expect(wsList.ok).toBe(true);
    expect(wsList.workspaces.some((w: any) => normPath(w.workspaceDir) === normPath(wsA) && w.blueprintNodeCount === 8)).toBe(true);
    expect(wsList.workspaces.some((w: any) => normPath(w.workspaceDir) === normPath(wsB) && w.blueprintNodeCount === 8)).toBe(true);
  }, 30_000);

  it("R3 + R4: isolates alternating multi-host writes (draft/commit/annotate/sync) and identical-name previews across A & B with zero leakage into active C", async () => {
    const root = makeTempDir("exo-r3-r4-");
    const exoHome = join(root, "exo-home");
    const wsA = join(root, "ws-a");
    const wsB = join(root, "ws-b");
    const wsC = join(root, "ws-c");
    mkdirSync(join(wsA, "sandbox"), { recursive: true });
    mkdirSync(join(wsB, "sandbox"), { recursive: true });
    mkdirSync(wsC, { recursive: true });

    writeFileSync(join(wsA, "sandbox", "v1.html"), "<h1>Preview A v1</h1>", "utf8");
    writeFileSync(join(wsA, "sandbox", "v2.html"), "<h1>Preview A v2</h1>", "utf8");
    writeFileSync(join(wsB, "sandbox", "v1.html"), "<h1>Preview B v1</h1>", "utf8");
    writeFileSync(join(wsB, "sandbox", "v2.html"), "<h1>Preview B v2</h1>", "utf8");

    const daemon = await startExoskeletonDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir: exoHome,
      workspaceDir: wsC, // C is active/primary workspace, must stay completely untouched
      runtimeFilePath: join(exoHome, "runtime.json"),
      legacyEndpointPath: null,
    });
    liveDaemons.push(daemon);

    // R3: Two hosts alternate writes to A and B
    const commitA = await fetch(`${daemon.apiBase}/tool`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tool: "wb_plan",
        actor: "host-codex",
        workspaceDir: wsA,
        args: { action: "commit", node: { id: "shared-id", title: "A 独占节点", summary: "仅属于 A" } },
      }),
    });
    expect(commitA.status).toBe(200);
    const commitB = await mcpHttpCall(daemon.origin, "exo_organ", {
      op: "call",
      organId: "wb_plan",
      workspaceDir: wsB,
      payload: { action: "commit", node: { id: "shared-id", title: "B 独占节点", summary: "仅属于 B" } },
    }, 10);
    expect(commitB.isError).not.toBe(true);

    // Alternating draft + annotate + sync
    await mcpHttpCall(daemon.origin, "exo_organ", {
      op: "call", organId: "wb_plan", workspaceDir: wsA,
      args: { action: "draft", topic: "shared-id", summary: "A 草稿内容" },
    }, 11);
    await mcpHttpCall(daemon.origin, "exo_organ", {
      op: "call", organId: "wb_plan", workspaceDir: wsB,
      args: { action: "annotate", nodeId: "shared-id", text: "B 专属批注" },
    }, 12);
    const syncA = await mcpHttpCall(daemon.origin, "exo_bus", {
      op: "sync", workspaceDir: wsA, to: "@host-b", topic: "sync-a", message: "仅 A 时间线消息",
    }, 13);
    expect(syncA.isError).not.toBe(true);
    expect(normPath(syncA.structuredContent.workspaceDir)).toBe(normPath(wsA));

    // Verify A, B isolation and zero contamination in C
    const stA = (await (await fetch(`${daemon.apiBase}/state?workspaceDir=${encodeURIComponent(wsA)}`)).json()) as any;
    const stB = (await (await fetch(`${daemon.apiBase}/state?workspaceDir=${encodeURIComponent(wsB)}`)).json()) as any;
    const stC = (await (await fetch(`${daemon.apiBase}/state?workspaceDir=${encodeURIComponent(wsC)}`)).json()) as any;
    expect(stA.blueprint.nodes[0].title).toBe("A 独占节点");
    expect(stA.blueprint.nodes[0].notes).toBeUndefined();
    expect(stA.blueprint.scratchpad.some((d: any) => d.summary === "A 草稿内容")).toBe(true);

    expect(stB.blueprint.nodes[0].title).toBe("B 独占节点");
    expect(stB.blueprint.nodes[0].notes?.[0]?.text).toBe("B 专属批注");
    expect(stB.blueprint.scratchpad).toEqual([]);

    expect(stC.blueprint.nodes).toEqual([]);
    expect(existsSync(join(wsC, ".workbench", "blueprint.json"))).toBe(false);

    const tlA = await mcpHttpCall(daemon.origin, "exo_bus", { op: "timeline", workspaceDir: wsA }, 14);
    const tlB = await mcpHttpCall(daemon.origin, "exo_bus", { op: "timeline", workspaceDir: wsB }, 15);
    expect(normPath(tlA.structuredContent.workspaceDir)).toBe(normPath(wsA));
    expect(tlA.structuredContent.timeline.some((e: any) => e.topic === "sync-a")).toBe(true);
    expect(tlB.structuredContent.timeline.some((e: any) => e.topic === "sync-a")).toBe(false);

    // R4: Register identical versionIds ("same-v1", "same-v2") with distinct HTML in A and B, switch & approve independently
    for (const [ws, tag] of [[wsA, "A"], [wsB, "B"]] as const) {
      const r1 = await mcpHttpCall(daemon.origin, "exo_exec", {
        op: "preview", previewOp: "register", workspaceDir: ws,
        versionId: "same-v1", filePath: "sandbox/v1.html", label: `${tag} v1`,
      }, 20);
      expect(r1.isError).not.toBe(true);
      expect(normPath(r1.structuredContent.workspaceDir)).toBe(normPath(ws));
      expect(r1.content[0].text).toContain(ws);

      const r2 = await mcpHttpCall(daemon.origin, "exo_exec", {
        op: "preview", previewOp: "register", workspaceDir: ws,
        versionId: "same-v2", filePath: "sandbox/v2.html", label: `${tag} v2`,
      }, 21);
      expect(r2.isError).not.toBe(true);
    }

    // Switch A to same-v1 & approve same-v1; switch B to same-v2 (unapproved)
    await mcpHttpCall(daemon.origin, "exo_exec", { op: "preview", previewOp: "approve", workspaceDir: wsA, versionId: "same-v1" }, 22);
    await mcpHttpCall(daemon.origin, "exo_exec", { op: "preview", previewOp: "switch", workspaceDir: wsB, versionId: "same-v2" }, 23);

    const listA = await mcpHttpCall(daemon.origin, "exo_exec", { op: "preview", previewOp: "list", workspaceDir: wsA }, 24);
    const listB = await mcpHttpCall(daemon.origin, "exo_exec", { op: "preview", previewOp: "list", workspaceDir: wsB }, 25);
    expect(listA.structuredContent.previews.currentVersionId).toBe("same-v1");
    expect(listA.structuredContent.previews.approvedVersionId).toBe("same-v1");
    expect(listB.structuredContent.previews.currentVersionId).toBe("same-v2");
    expect(listB.structuredContent.previews.approvedVersionId).toBeNull();

    const htmlA = await (await fetch(`${daemon.apiBase}/preview?workspaceDir=${encodeURIComponent(wsA)}&versionId=same-v1`)).text();
    const htmlB = await (await fetch(`${daemon.apiBase}/preview?workspaceDir=${encodeURIComponent(wsB)}&versionId=same-v1`)).text();
    expect(htmlA).toBe("<h1>Preview A v1</h1>");
    expect(htmlB).toBe("<h1>Preview B v1</h1>");
  }, 30_000);

  it("R5 + R6: preserves explicit B after active switch/reconnect, rejects sessionId conflict & invalid/plugin dirs without silent fallback, and persists across restart", async () => {
    const root = makeTempDir("exo-r5-r6-");
    const exoHome = join(root, "exo-home");
    const wsA = join(root, "ws-a");
    const wsB = join(root, "ws-b");
    const wsC = join(root, "ws-c");
    const fakePluginDir = join(root, "plugins", "exoskeleton-shell");
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });
    mkdirSync(wsC, { recursive: true });
    mkdirSync(fakePluginDir, { recursive: true });
    writeFileSync(join(fakePluginDir, "plugin.json"), JSON.stringify({ name: "exoskeleton-shell" }), "utf8");
    writeFileSync(join(wsB, "demo.html"), "<h1>Persistent B</h1>", "utf8");

    const daemon1 = await startExoskeletonDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir: exoHome,
      workspaceDir: wsA,
      runtimeFilePath: join(exoHome, "runtime.json"),
      legacyEndpointPath: null,
    });
    liveDaemons.push(daemon1);

    await mcpHttpCall(daemon1.origin, "exo_organ", {
      op: "call", organId: "wb_plan", workspaceDir: wsB,
      args: { action: "commit", node: { id: "persist-b", title: "持久化章节 B", summary: "重启后仍在" } },
    }, 1);
    // Register preview WITHOUT versionId -> auto-generated safe versionId
    const autoPrev = await mcpHttpCall(daemon1.origin, "exo_exec", {
      op: "preview", previewOp: "register", workspaceDir: wsB, filePath: "demo.html", label: "缺省版本号预览",
    }, 2);
    expect(autoPrev.isError).not.toBe(true);
    const autoVersionId = String(autoPrev.structuredContent?.data?.versionId || "");
    expect(autoVersionId).toMatch(/^demo-[a-z0-9-]+$/);
    expect(String(autoPrev.structuredContent?.data?.previewUrl || "")).toContain(`versionId=${encodeURIComponent(autoVersionId)}`);
    expect(String(autoPrev.structuredContent?.data?.workbenchUrl || "")).toContain("workspaceDir=");

    // R5.1: Switch active workspace to C, reconnect stdio bridge, explicit read B still hits B
    const swRes = await fetch(`${daemon1.apiBase}/workspaces/active`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceDir: wsC }),
    });
    expect(swRes.status).toBe(200);

    const bridge = new StdioMcpBridgeClient({
      EXOSKELETON_HOME: exoHome,
      EXOSKELETON_RUNTIME_FILE: daemon1.runtimeFilePath,
    });
    cleanups.push(() => bridge.close());
    await bridge.request("initialize", { protocolVersion: "2025-03-26" });
    const afterSwitchB = await bridge.request("tools/call", {
      name: "exo_exec",
      arguments: { op: "state", workspaceDir: wsB },
    });
    expect(afterSwitchB.isError).not.toBe(true);
    expect(normPath(afterSwitchB.structuredContent.workspaceDir)).toBe(normPath(wsB));
    expect(afterSwitchB.structuredContent.state.blueprint.nodes.map((n: any) => n.id)).toEqual(["persist-b"]);

    // R6.1: Omitting workspaceDir follows active workspace (C)
    const defaultActive = await mcpHttpCall(daemon1.origin, "exo_exec", { op: "state" }, 3);
    expect(defaultActive.isError).not.toBe(true);
    expect(normPath(defaultActive.structuredContent.workspaceDir)).toBe(normPath(wsC));

    // R5.2: sessionId bound to A + explicit workspaceDir B -> explicit conflict error (never silent fallback)
    daemon1.pool.bindSessionWorkspace("sess-bound-a", wsA);
    const conflictHttp = await fetch(
      `${daemon1.apiBase}/state?workspaceDir=${encodeURIComponent(wsB)}&sessionId=sess-bound-a`,
    );
    expect(conflictHttp.status).toBe(409);
    const conflictHttpBody = (await conflictHttp.json()) as { ok?: boolean; reason?: string; error?: string };
    expect(conflictHttpBody.ok).toBe(false);
    expect(conflictHttpBody.reason).toBe("workspace_session_conflict");

    const conflictMcp = await mcpHttpCall(daemon1.origin, "exo_exec", {
      op: "state", workspaceDir: wsB, sessionId: "sess-bound-a",
    }, 4);
    expect(conflictMcp.isError).toBe(true);
    expect(conflictMcp.structuredContent.ok).toBe(false);
    expect(conflictMcp.structuredContent.reason).toBe("workspace_session_conflict");

    const conflictOrgan = await mcpHttpCall(daemon1.origin, "exo_organ", {
      op: "call", organId: "wb_plan", workspaceDir: wsB, sessionId: "sess-bound-a",
      args: { action: "overview", title: "不应写入" },
    }, 5);
    expect(conflictOrgan.isError).toBe(true);
    expect(conflictOrgan.structuredContent.ok).toBe(false);
    expect(conflictOrgan.structuredContent.reason).toBe("workspace_session_conflict");

    // R6.2: Invalid non-existent explicit directory & plugin install directory -> explicit failure, zero silent fallback
    const missingDir = join(root, "does-not-exist-xyz");
    const badHttp = await fetch(`${daemon1.apiBase}/state?workspaceDir=${encodeURIComponent(missingDir)}`);
    expect(badHttp.status).toBe(400);
    expect(((await badHttp.json()) as { ok?: boolean }).ok).toBe(false);

    const badMcp = await mcpHttpCall(daemon1.origin, "exo_exec", { op: "state", workspaceDir: missingDir }, 6);
    expect(badMcp.isError).toBe(true);
    expect(badMcp.structuredContent.ok).toBe(false);
    expect(existsSync(missingDir)).toBe(false);

    const pluginMcp = await mcpHttpCall(daemon1.origin, "exo_organ", {
      op: "call", organId: "wb_plan", workspaceDir: fakePluginDir,
      args: { action: "overview", title: "严禁写进插件目录" },
    }, 7);
    expect(pluginMcp.isError).toBe(true);
    expect(pluginMcp.structuredContent.ok).toBe(false);
    expect(pluginMcp.structuredContent.reason).toBe("plugin_install_dir_forbidden");
    expect(existsSync(join(fakePluginDir, ".workbench"))).toBe(false);

    await bridge.close();

    // R6.3: Restart daemon against same EXOSKELETON_HOME and verify persisted data in B is intact
    await daemon1.close();
    liveDaemons.pop();

    const daemon2 = await startExoskeletonDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir: exoHome,
      workspaceDir: wsA,
      runtimeFilePath: join(exoHome, "runtime.json"),
      legacyEndpointPath: null,
    });
    liveDaemons.push(daemon2);

    const reloadedB = await mcpHttpCall(daemon2.origin, "exo_exec", { op: "state", workspaceDir: wsB }, 8);
    expect(reloadedB.isError).not.toBe(true);
    expect(normPath(reloadedB.structuredContent.workspaceDir)).toBe(normPath(wsB));
    expect(reloadedB.structuredContent.state.blueprint.nodes.map((n: any) => n.id)).toEqual(["persist-b"]);
    expect(reloadedB.structuredContent.state.previews.versions.some((v: any) => v.versionId === autoVersionId)).toBe(true);
  }, 30_000);

  it("covers ChemSmith #1-#5 & EXO-03/05: payload/label compatibility, missing op error, organ list text, wb_ticket self-heal error, surface per-ws git check, core-bridge empty caps & discovery", async () => {
    const root = makeTempDir("exo-extra-closure-");
    const exoHome = join(root, "exo-home");
    const wsGit = join(root, "ws-git");
    const wsPlain = join(root, "ws-plain");
    mkdirSync(join(wsGit, ".git"), { recursive: true });
    mkdirSync(wsPlain, { recursive: true });

    const daemon = await startExoskeletonDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir: exoHome,
      workspaceDir: wsPlain,
      runtimeFilePath: join(exoHome, "runtime.json"),
      legacyEndpointPath: null,
    });
    liveDaemons.push(daemon);

    // 1. exo_organ missing op with actionable params -> explicit error listing valid ops (never falls back to list)
    const missingOp = await mcpHttpCall(daemon.origin, "exo_organ", {
      modules: ["glass"],
      goal: "测试缺省 op",
    }, 1);
    expect(missingOp.isError).toBe(true);
    expect(missingOp.content[0].text).toContain("assemble");
    expect(missingOp.content[0].text).toContain("call");

    // 2. surface steps accepts both `title` and `label`; catalog checks Git per workspaceDir
    const asmLabel = await mcpHttpCall(daemon.origin, "exo_organ", {
      op: "assemble",
      workspaceDir: wsGit,
      modules: ["glass"],
      goal: "兼容 label 与 title",
      steps: [
        { label: "第一步（label 字段）", status: "done" },
        { title: "第二步（title 字段）", status: "in_progress" },
      ],
    }, 2);
    expect(asmLabel.isError).not.toBe(true);
    expect(asmLabel.structuredContent.taskGlass.steps.map((s: any) => s.title)).toEqual([
      "第一步（label 字段）",
      "第二步（title 字段）",
    ]);
    const surfGit = (await (await fetch(`${daemon.origin}/api/exoskeleton/surface/state?workspaceDir=${encodeURIComponent(wsGit)}`)).json()) as any;
    const surfPlain = (await (await fetch(`${daemon.origin}/api/exoskeleton/surface/state?workspaceDir=${encodeURIComponent(wsPlain)}`)).json()) as any;
    expect(surfGit.catalog.find((c: any) => c.id === "undo")?.available).toBe(true);
    expect(surfPlain.catalog.find((c: any) => c.id === "undo")?.available).toBe(true);

    // 3. exo_organ(list) plain text directly lists parts, core tools (wb_plan/wb_ticket/wb_sync/wb_surface), and hot organs
    const organList = await mcpHttpCall(daemon.origin, "exo_organ", { op: "list", workspaceDir: wsGit }, 3);
    expect(organList.isError).not.toBe(true);
    const listText = String(organList.content[0].text);
    expect(listText).toContain("blueprint-board");
    expect(listText).toContain("wb_plan");
    expect(listText).toContain("wb_ticket");
    expect(listText).toContain("wb_sync");
    expect(listText).toContain("wb_surface");
    expect(listText).toContain("workflow-loop");

    // 4. wb_ticket unknown action error lists all valid actions for 1-shot self-healing
    const badTicket = await mcpHttpCall(daemon.origin, "exo_organ", {
      op: "call",
      organId: "wb_ticket",
      workspaceDir: wsGit,
      args: { action: "unknown_verb" },
    }, 4);
    expect(badTicket.isError).toBe(true);
    const badTicketText = String(badTicket.content[0].text);
    for (const verb of ["dispatch", "quick", "release", "start", "rework", "snapshot"]) {
      expect(badTicketText).toContain(verb);
    }

    // 5. createExoskeletonShellBridge defaults to empty capabilities ([]), returns discovery hints, and unregisters cleanly
    const neutralBridge = createExoskeletonShellBridge({
      hostId: "codex-cli",
      hostName: "Codex CLI",
      workspaceDir: wsGit,
      runtimeFilePath: daemon.runtimeFilePath,
      autoStartDaemon: false,
    });
    cleanups.push(() => neutralBridge.dispose());
    expect(neutralBridge.capabilities).toEqual([]);
    const reg = await neutralBridge.register();
    expect(reg.ok).toBe(true);
    expect(reg.shell.capabilities).toEqual([]);
    expect(reg.discovery?.endpoints?.workspaces).toContain("/workspaces");
    expect(reg.discovery?.coreTools).toContain("wb_plan");
    expect(reg.discovery?.hints?.kit).toBe("shells/BLUEPRINT_KIT.md");

    const caps = (await (await fetch(`${daemon.apiBase}/capabilities`)).json()) as any;
    const codexEntry = caps.connectedShells.find((s: any) => s.hostId === "codex-cli");
    expect(codexEntry).toBeTruthy();
    expect(codexEntry.capabilities).toEqual([]);

    const unreg = await neutralBridge.dispose();
    expect(unreg.ok).toBe(true);
    expect(unreg.unregistered).toBe(true);

    // 6. Standalone UI honors ?workspaceDir=... and includes native workspace switcher, blueprint tree, and ticket board
    const uiHtml = await (await fetch(`${daemon.origin}/?workspaceDir=${encodeURIComponent(wsGit)}`)).text();
    expect(uiHtml).toContain('id="workspaceSelect"');
    expect(uiHtml).toContain('id="blueprintTreeBox"');
    expect(uiHtml).toContain('id="ticketBoardBox"');
    expect(uiHtml).toContain('id="ticketReleaseAllBtn"');
    expect(uiHtml).toContain(JSON.stringify(wsGit));
  }, 25_000);
});
