#!/usr/bin/env node
// Runs the same executable path and MCP handshake that a fresh desktop client uses.
// UTF-8 JSON stdin keeps prompts and report contents out of the command line.
import { spawn } from "node:child_process";
import { toolTimeout } from "./diagnostics.mjs";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
const entry = fileURLToPath(new URL("./index.mjs", import.meta.url));

export async function openClient({ command = process.execPath, args = [entry], env = process.env,
  timeoutMs = 36000, cwd } = {}) {
  const proc = spawn(command, args, { env, cwd, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const stopped = new Promise(resolve => proc.once("close", resolve));
  const pending = new Map();
  let id = 0, failed;
  const abort = error => {
    failed = error;
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };
  proc.stderr.resume(); // The bridge never echoes arbitrary subprocess logs or host configuration.
  proc.on("error", abort);
  proc.stdin.on("error", abort);
  proc.once("exit", () => abort(Error("MCP 进程已退出")));
  const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  lines.on("line", raw => {
    if (!raw.trim()) return;
    let response;
    try { response = JSON.parse(raw); } catch { abort(Error("标准输出含非协议内容")); return; }
    if (response.jsonrpc !== "2.0") { abort(Error("无效的 MCP 消息")); return; }
    if (response.id == null) return;
    const p = pending.get(response.id);
    if (!p) return;
    pending.delete(response.id);
    if (response.error) p.reject(Error(response.error.message));
    else p.resolve(response.result);
  });

  const send = msg => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    if (failed) return reject(failed);
    const n = ++id;
    const timeout = setTimeout(() => {
      pending.delete(n);
      reject(toolTimeout(method,params));
    }, params?.name==="exo_assist" && params?.arguments?.action === "start" && timeoutMs===36000 ? 210000 : timeoutMs);
    pending.set(n, { resolve(v) { clearTimeout(timeout); resolve(v); }, reject(e) { clearTimeout(timeout); reject(e); } });
    send({ id: n, method, params });
  });
  async function close() {
    proc.stdin.end();
    const t = setTimeout(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill(); }, 2500);
    try { await stopped; } finally { clearTimeout(t); lines.close(); }
  }
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {},
      clientInfo: { name: "exo-local-client", version: "0.9.0" } });
    if (!init?.capabilities?.tools) throw Error("宿主没有声明 MCP 工具能力");
    send({ method: "notifications/initialized" });
    const { tools } = await rpc("tools/list");
    const invoke = async (name, input = {}) => {
      const out = await rpc("tools/call", { name, arguments: input });
      const message = out.content?.find(c => c.type === "text")?.text;
      if (out.isError) throw Object.assign(Error(out.structuredContent?.error || message || "调用失败"),
        out.structuredContent ? {structuredContent:out.structuredContent} : {});
      if (out.structuredContent) return out.structuredContent;
      return JSON.parse(message);
    };
    return { init, tools, invoke, rpc, close };
  } catch (err) { await close(); throw err; }
}

async function run() {
  const [tool = "--doctor", action] = process.argv.slice(2);
  let input = {};
  if (!tool.startsWith("--")) {
    let raw = "";
    if (!process.stdin.isTTY) {
      process.stdin.setEncoding("utf8");
      for await (const chunk of process.stdin) raw += chunk;
    }
    input = JSON.parse(raw.replace(/^\uFEFF/, "").trim() || "{}");
  }
  const client = await openClient();
  try {
    if (tool === "--list") return client.tools;
    if (tool === "--doctor") {
      const overview = await client.invoke("exo_state", { view: "discover" });
      const help = await client.invoke("exo_state", {view:"help"}).catch(() => ({}));
      const supports = name => !!help?.[name] && typeof help[name] === "string";
      const capabilities = {assistEntry:client.tools.some(t=>t.name==='exo_assist'),openUi:client.tools.some(t=>t.name==='open_exoskeleton'),projectSend:supports("send"),reply:supports("reply"),rooms:supports("rooms"),
        phoneReport:supports("reports"),guardedSave:supports("artifacts"),seats:supports("seats")};
      return { capabilities, server: client.init.serverInfo, tools: client.tools.map(t => t.name),
        coreVersion: overview.coreVersion, projects: overview.workspaces.length, hosts: overview.hosts,
        existingReceiver: overview.existingReceiver || null, codexReturn: overview.codexReturn || null, teamReady: true };
    }
    if (tool === "open") {
      return await client.invoke("open_exoskeleton", { ...(action ? { view: action } : {}), ...input });
    }
    if (tool === "team") {
      const { workspaceDir, ...args } = input;
      return await client.invoke("exo_organ", { workspaceDir, op: "call", organId: "project-team", action, args });
    }
    return await client.invoke(tool, input);
  } finally { await client.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await run())); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
