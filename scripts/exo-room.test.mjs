// Validate the real CLI, including its stdio boundary. A loopback stub only
// captures requests so this suite cannot ever invite, send or wake an agent.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
const script = fileURLToPath(new URL("./exo-room.mjs", import.meta.url));

async function check() {
  const root = await realpath(tmpdir()), home = await mkdtemp(join(root, "exo-room-cli-"));
  const runtime = join(home, "runtime.json"), codex = randomUUID(), ag = randomUUID(), seen = [];
  let origin;
  const server = createServer(async (req, res) => {
    const send = x => res.end(JSON.stringify(x));
    if (req.url === "/health" && req.method === "GET") return send({ ok: true, pid: process.pid, origin });
    let raw = ""; req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    const d = JSON.parse(raw);
    seen.push({ method: req.method, path: req.url, ...d });
    if (d.cursor === "wrong") return send({ ok: true, workspaceDir: "@all", messages: [] });
    if (d.cursor === "denied") { res.statusCode = 403; return send({ ok: false, error: "非成员" }); }
    if (d.messageId && d.action === "history")
      return send({ok:true,workspaceDir:d.workspaceDir,messages:[{id:d.messageId==="wrong-id"?"else":d.messageId}]});
    send({ ok: true, workspaceDir: d.workspaceDir, id: "m123" });
  });
  const base = { HOME: home, USERPROFILE: home, EXOSKELETON_HOME: home, CODEX_HOME: join(home, "codex"),
    EXOSKELETON_WORKSPACE: home, EXOSKELETON_RUNTIME_FILE: runtime,
    EXOSKELETON_ALLOW_LIVE_HOST_DISCOVERY: "0", EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY: "1" };
  for (const k of ["SystemRoot", "COMSPEC", "Path", "TEMP", "TMP"]) if (process.env[k]) base[k] = process.env[k];
  const cli = (cmd, body, env = { CODEX_THREAD_ID: codex }) => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [script, cmd], { env: { ...base, ...env }, cwd: root, windowsHide: true,
      shell: false, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    proc.stdout.on("data", c => { out += c; });
    proc.stderr.on("data", c => { err += c; });
    proc.stdin.on("error", () => {});
    proc.once("error", reject);
    proc.once("close", code => resolve({ code, out, err }));
    proc.stdin.end("\uFEFF" + JSON.stringify(body));
  });
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
    await writeFile(runtime, JSON.stringify({ pid: process.pid, origin }));
    const read = { workspaceDir: home };
    const write = { ...read, text: "群讨论\n    代码", requestId: "r1" };
    for (const [cmd, body, env] of [
      ["history", read, {}], ["history", read, { CODEX_THREAD_ID: codex, ANTIGRAVITY_CONVERSATION_ID: ag }],
      ["history", {}], ["send", { ...write, actor: "human" }], ["projects", { sessionId: ag }],
      ["history",{...read,messageId:""}], ["history",{...read,messageId:"m1",cursor:"p1"}],
      ["join", { ...read, participantId: "member1" }], ["send", { ...write, targets: ["a"] }],
      ["reply", write], ["ack", { ...read, summary: "x" }], ["send", { ...write, text: "a".repeat(6001) }],
    ]) assert.notEqual((await cli(cmd, body, env)).code, 0, cmd);
    assert.equal(seen.length, 0);
    for (const [cmd, body] of [["projects", {}], ["history", { workspaceDir: "@all", cursor: "c10" }],
      ["history",{...read,messageId:"m1"}], ["context", read], ["send", write], ["reply", { ...write, replyTo: "m1", requestId: "r2" }],
      ["ack", { ...read, messageId: "m1", summary: "已核对", requestId: "r3" }]]) {
      const byAg = cmd === "reply" || cmd === "ack";
      const r = await cli(cmd, body, byAg ? { ANTIGRAVITY_CONVERSATION_ID: ag } : { CODEX_THREAD_ID: codex });
      assert.equal(r.code, 0, r.err);
      assert.ok(JSON.parse(r.out).ok);
      assert.deepEqual(seen.at(-1), { method: "POST", path: "/api/exoskeleton/project-room", ...body,
        action: cmd === "reply" ? "send" : cmd, actor: byAg ? "antigravity" : "codex", sessionId: byAg ? ag : codex });
    }
    assert.notEqual((await cli("history", { ...read, cursor: "wrong" })).code, 0);
    assert.notEqual((await cli("history", { ...read, messageId: "wrong-id" })).code, 0);
    assert.match((await cli("history", { ...read, cursor: "denied" })).err, /非成员/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (dirname(home) === root) await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}
const label = "原会话命令行限定本机、所属群和宿主，支持发布、回复和签收，拒绝冒名或邀请";
if (process.env.VITEST) test(label, check, 45000);
else test(label, { timeout: 45000 }, check);
