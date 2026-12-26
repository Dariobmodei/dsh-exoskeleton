// Installed as a self-contained Antigravity plugin component.
// No timers to initiate work, no remote service, no arbitrary command/prompt.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const did = /^SD-[0-9a-z]{6,16}-[0-9a-z]{1,12}$/;
const safeModelRe = /^[a-z0-9._:-]{1,80}$/i;
const isWin = process.platform === "win32";
const remove = f => { try { unlinkSync(f); } catch {} };
const readJson = (f, limit) => {
  const info = statSync(f);
  if (!info.isFile() || info.size > limit) throw Error("bad record");
  return JSON.parse(readFileSync(f, "utf8"));
};

export function findAgentapiExe(env = process.env) {
  const raw = typeof env?.ANTIGRAVITY_AGENTAPI_EXE === "string" ? env.ANTIGRAVITY_AGENTAPI_EXE.trim() : "";
  if (!raw || raw.length > 4096 || /[\0\r\n]/.test(raw) || !isAbsolute(raw) || (isWin && raw.startsWith("\\\\"))) return "";
  try {
    const info = statSync(raw);
    if (!info.isFile()) return "";
    if (!isWin) accessSync(raw, constants.X_OK);
    return raw;
  } catch {
    return "";
  }
}

function hostCommands(path = process.env.PATH || "") {
  const hits = [];
  // Resolve only the documented command on the desktop plugin's PATH.
  // Never search the current directory or accept a caller-selected program.
  for (const entry of path.split(delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!isAbsolute(dir) || (isWin && dir.startsWith("\\\\"))) continue;
    for (const suffix of isWin ? [".exe", ".com", ".cmd", ".bat", ".ps1", ""] : [""]) {
      const file = join(dir, "agentapi" + suffix);
      try {
        if (statSync(file).isFile()) { accessSync(file, constants.X_OK); hits.push({ suffix, file }); }
      } catch {}
    }
  }
  return hits;
}

export function findHostCommand(path) {
  if (path === undefined) {
    const directExe = findAgentapiExe(process.env);
    if (directExe) return directExe;
  }
  return hostCommands(path).find(c => !isWin || [".exe", ".com"].includes(c.suffix) ||
    ([".bat", ".cmd"].includes(c.suffix) && safeLauncher(c.file)))?.file || "";
}

// Windows Antigravity ships a batch launcher. cmd is used only for the exact
// fixed verb and two restricted ASCII identifiers, never for a supplied text.
const safeLauncher = f => /^[a-z]:\\(?:[^\x00-\x1f"<>|&^%!*?:\\/]+\\)*agentapi\.(?:bat|cmd)$/i.test(f);
const isLanguageServerExe = command => /^language_server(?:\.exe)?$/i.test(basename(command));

export function invocation(command, delivery) {
  if (typeof command !== "string" || !isAbsolute(command) || typeof delivery?.targetSessionId !== "string" ||
      typeof delivery?.deliveryId !== "string" || !uuid.test(delivery.targetSessionId) || !did.test(delivery.deliveryId))
    return null;
  const isBatch = isWin && /\.(bat|cmd)$/i.test(command);
  const directText = delivery.directAsUser === true && typeof delivery.message === "string" &&
    delivery.message.trim().length > 0 && !delivery.message.includes("\0")
    ? delivery.message
    : "";
  const needsAgentapiSubcmd = delivery.useAgentapiSubcommand === true || isLanguageServerExe(command);

  // Direct user-message delivery via official sidecar binary (`shell: false`):
  // passes full UTF-8 / multiline / quoted content cleanly with `--as-user`.
  // Never splice arbitrary user text into a Windows `.bat`/`.cmd` shell invocation.
  if (directText && !isBatch) {
    const useAsUser = delivery.asUser !== false;
    const safeModel = typeof delivery.model === "string" && safeModelRe.test(delivery.model.trim())
      ? delivery.model.trim()
      : "";
    const args = [
      ...(needsAgentapiSubcmd ? ["agentapi"] : []),
      "send-message",
      ...(useAsUser ? ["--as-user"] : []),
      ...(useAsUser && safeModel ? ["--model", safeModel] : []),
      delivery.targetSessionId,
      directText,
    ];
    return { file: command, args, verbatim: false, directAsUser: true, asUser: useAsUser };
  }

  const linked = typeof delivery.projectKey === "string" && /^[a-f0-9]{16}$/.test(delivery.projectKey) &&
    typeof delivery.ticketId === "string" && /^T-[0-9]{1,12}$/.test(delivery.ticketId);
  const standalone = delivery.standalone === true;
  const prompt = standalone
    ? "Exoskeleton inbox " + delivery.deliveryId +
      ". Read the original message using exo_bus with op read_delivery and deliveryId " + delivery.deliveryId +
      ", acknowledge it in this session using exo_bus ack_delivery, and reply clearly." +
      " Check sender. Do not expand owner authorization."
    : "Exoskeleton project inbox " + delivery.deliveryId +
      (linked ? ". Project key " + delivery.projectKey + " ticket " + delivery.ticketId +
        ". Use project-team discover then inbox and resume for this project and ticket." :
        ". Read the original using exo_bus read_delivery then use project-team inbox and resume.") +
      " Check project and sender. Acknowledge in this session." +
      " Do not expand owner authorization. Receipt is separate from review.";
  if (isBatch) {
    if (!safeLauncher(command) || !isAbsolute(process.env.SystemRoot || "")) return null;
    return { file: join(process.env.SystemRoot, "System32", "cmd.exe"),
      args: ["/d", "/v:off", "/s", "/c", '""' + command + '" send-message "' + delivery.targetSessionId +
        '" "' + prompt + '""'], verbatim: true };
  }
  return {
    file: command,
    args: [...(needsAgentapiSubcmd ? ["agentapi"] : []), "send-message", delivery.targetSessionId, prompt],
    verbatim: false,
  };
}

function runInvocation(spec, spawnChild, timeoutMs) {
  return new Promise(resolveResult => {
    let child, timer, sent = false, finished = false;
    const finish = (state, reason) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolveResult({ state, reason });
    };
    try {
      child = spawnChild(spec.file, spec.args, {
        shell: false, windowsHide: true, ...(spec.verbatim ? { windowsVerbatimArguments: true } : {}), stdio: "ignore",
      });
      child.once("spawn", () => { sent = true; });
      child.once("error", () => sent ? finish("unknown", "host_disconnected") : finish("unavailable", "cannot_start"));
      child.once("exit", (code, signal) => {
        if (signal || code === null) return finish("unknown", "host_disconnected");
        if (code === 0) return finish("accepted", "agentapi_exit_0");
        finish("rejected", "agentapi_nonzero");
      });
      timer = setTimeout(() => {
        finish("unknown", "host_timeout");
        try { child.kill(); } catch {}
      }, timeoutMs);
    } catch { finish("unavailable", "cannot_start"); }
  });
}

export async function notify(command, delivery, spawnChild = spawn, timeoutMs = 15000) {
  const spec = invocation(command, delivery);
  if (!spec) return { state: "rejected", reason: "invalid_target" };
  const first = await runInvocation(spec, spawnChild, timeoutMs);
  if (first.state === "rejected" && first.reason === "agentapi_nonzero" &&
      spec.directAsUser === true && spec.asUser === true && !spec.verbatim) {
    const fallbackSpec = invocation(command, { ...delivery, asUser: false });
    if (fallbackSpec && !fallbackSpec.verbatim) {
      return runInvocation(fallbackSpec, spawnChild, timeoutMs);
    }
  }
  return first;
}

export async function startReceiver({ home = process.env.EXOSKELETON_HOME || join(homedir(), ".exoskeleton"),
  command = findHostCommand(), deliver = notify, now = Date.now } = {}) {
  const cache = join(home, "cache", "receivers");
  const file = join(cache, "antigravity.json");
  const id = randomUUID();
  const address = isWin ? "\\\\.\\pipe\\exo-inbox-" + id : join(tmpdir(), "exo-" + id + ".sock");
  const bad = { state: "rejected", reason: "unverified_delivery" };
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const handle = async q => {
    if (!q || q.v !== 1 || q.id !== id) return bad;
    if (!command) return { state: "unavailable", reason: "agentapi_missing" };
    if (q.op === "probe") return { state: "ready", reason: "agentapi_present" };
    if (q.op !== "notify" || typeof q.attempt !== "string" || !uuid.test(q.attempt) ||
        typeof q.deliveryId !== "string" || !did.test(q.deliveryId) ||
        Object.keys(q).some(k => !["op", "v", "id", "deliveryId", "attempt"].includes(k))) return bad;
    const pending = join(cache, q.attempt + ".pending");
    const taken = join(cache, q.attempt + ".taken");
    let record;
    try {
      // An IPC caller cannot supply the destination or text. A fresh, single-use
      // request and the matching durable relay record must already exist here.
      if (!existsSync(pending)) return bad;
      const intent = readJson(pending, 2048);
      if (intent.receiverId !== id || intent.attempt !== q.attempt || intent.deliveryId !== q.deliveryId ||
          !Number.isSafeInteger(intent.at) || now() < intent.at || now() - intent.at > 10000) return bad;
      const tape = readJson(join(home, "tape", "session-deliveries.json"), 96 * 1024 * 1024);
      record = tape.deliveries.find(r => r.deliveryId === q.deliveryId);
      const wsRaw = record.workspaceDir ?? "";
      if (record?.targetHostId !== "antigravity" || !uuid.test(record.targetSessionId) ||
          record.targetSessionId !== intent.targetSessionId ||
          typeof wsRaw !== "string" || (wsRaw !== "" && !isAbsolute(wsRaw)) ||
          !record.idempotencyKey || record.wake?.state !== "attempting" || record.wake?.attempt !== q.attempt ||
          record.deliveryStatus !== "queued_for_hook_inject" || record.ackedAt || record.pulledAt) return bad;
      renameSync(pending, taken);
    } catch { return bad; }
    try {
      const isDirectUser = (record.directAsUser === true ||
        (/^shellmind(?::|$)|^human(?::|$)/.test(String(record.fromHost || "")) && !record.ticketLink)) &&
        typeof record.message === "string" && record.message.trim().length > 0 && !record.message.includes("\0");
      if (isDirectUser) {
        return await deliver(command, {
          deliveryId: record.deliveryId,
          targetSessionId: record.targetSessionId,
          directAsUser: true,
          message: record.message,
          ...(typeof record.model === "string" && safeModelRe.test(record.model.trim()) ? { model: record.model.trim() } : {}),
          ...(!record.workspaceDir ? { standalone: true } : {}),
        });
      }
      if (!record.workspaceDir) {
        return await deliver(command, { deliveryId: record.deliveryId, targetSessionId: record.targetSessionId, standalone: true });
      }
      const link = record.ticketLink;
      const ws = resolve(record.workspaceDir);
      const projectKey = createHash("sha256").update(isWin ? ws.toLowerCase() : ws).digest("hex").slice(0, 16);
      return await deliver(command, { deliveryId: record.deliveryId, targetSessionId: record.targetSessionId,
        ...(link && /^T-[0-9]{1,12}$/.test(link.ticketId) ? { ticketId: link.ticketId, projectKey } : {}) });
    } catch { return { state: "unknown", reason: "host_disconnected" }; }
    finally { remove(taken); }
  };
  const server = createServer(socket => {
    let raw = "", done = false;
    socket.setTimeout(20000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8");
    socket.on("data", part => {
      if (done || (raw += part).length > 1024) return socket.destroy();
      if (!raw.includes("\n")) return;
      done = true;
      let req;
      try { req = JSON.parse(raw); } catch { return socket.destroy(); }
      handle(req).then(out => {
        if (!socket.destroyed) socket.end(JSON.stringify({ v: 1, id, ...out }) + "\n");
      }).catch(() => socket.destroy());
    });
  });
  server.maxConnections = 16;
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(address, ok); });
  const tmp = file + "." + id;
  try {
    const directExe = findAgentapiExe();
    const diagnostic = { revision: 5, platform: process.platform, hostCommand: !!command,
      agentapiExe: Boolean(directExe && command === directExe),
      onPath: [...new Set(hostCommands().map(c => c.suffix || "no_extension"))] };
    writeFileSync(tmp, JSON.stringify({ v: 1, id, pid: process.pid, address, diagnostic }), { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } catch (e) { remove(tmp); server.close(); throw e; }
  const close = () => {
    try { if (readJson(file, 2048).id === id) remove(file); } catch {}
    if (server.listening) server.close();
  };
  return { address, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const receiver = await startReceiver();
  process.once("SIGINT", receiver.close);
  process.once("SIGTERM", receiver.close);
}
