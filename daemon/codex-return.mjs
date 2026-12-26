// A project delivery passes only a fixed pointer to its exact original thread.
// Never start a new session, change models, or put the private body in process arguments.
import { deliverCodex } from "./codex-local-client.mjs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";

const digest = value => createHash("sha256").update(value).digest("hex");
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const letter = /^SD-[a-z0-9]{6,16}-[a-z0-9]{1,12}$/;
const windows = process.platform === "win32";
const canonical = path => windows ? resolve(path).toLowerCase() : resolve(path);

export function replyPermit(home, d, consume = false) {
  if (d.fromHost !== "codex" || d.targetHostId !== "antigravity" ||
    !uuid.test(d.fromSessionId) || !uuid.test(d.targetSessionId) || !isAbsolute(d.workspaceDir || "") || !d.idempotencyKey) return false;
  const id = digest(JSON.stringify([d.idempotencyKey, canonical(d.workspaceDir), d.fromSessionId, d.targetSessionId]));
  const path = join(home, "cache", "codex-return", id + ".request");
  try {
    const f = lstatSync(path);
    if (!f.isFile() || f.nlink !== 1 || f.size !== 64 || relative(realpathSync(path), path) || readFileSync(path, "ascii") !== id) return false;
    if (consume) unlinkSync(path);
    return true;
  } catch { return false; }
}

export function installedCodex(env = process.env) {
  if (!windows || !isAbsolute(env.LOCALAPPDATA || "")) return null;
  const root = join(env.LOCALAPPDATA, "OpenAI", "Codex", "bin");
  const choices = (env.PATH || "").split(delimiter).map(p => p.trim().replace(/^"(.*)"$/, "$1"))
    .filter(p => isAbsolute(p) && /^[\w.-]+$/.test(relative(root, p)) && !relative(root, p).startsWith("."))
    .map(p => join(p, "codex.exe"));
  choices.push(join(homedir(), ".codex", "plugins", ".plugin-appserver", "codex.exe"));
  for (const f of choices) {
    try { if (lstatSync(f).isFile() && !relative(realpathSync(f), f)) return f; } catch {}
  }
  return null;
}

export function describeCodexReturn(file) {
  return { hostId: "codex", available: !!file, transport: "codex queue", receiptRequired: true,
    newMessage: "insert", replyDefault: "queue", replyChoices: ["queue", "existing"],
    detail: file ? "项目发信请求插入，授权回信默认只排队。仅在选了插入时请求激活。是否读到请查原会话签收。" :
      "未发现可用的本机客户端，回信仅留在外骨骼。" };
}

export function insertProjectCodex(file, d, deliver = deliverCodex) {
  if (!file || !isAbsolute(file)) return Promise.resolve({ state: "unavailable", reason: "codex_missing" });
  if (!letter.test(d.deliveryId) || !uuid.test(d.targetSessionId) || !uuid.test(d.fromSessionId) ||
      !isAbsolute(d.workspaceDir || "") || d.targetHostId !== "codex" || d.fromHost !== "antigravity" ||
      (d.replyTo ? !letter.test(d.replyTo) : !d.projectDispatch))
    return Promise.resolve({ state: "rejected", reason: "invalid_target" });
  const project = digest(canonical(d.workspaceDir)).slice(0, 16);
  const text = "外骨骼项目 " + project + (d.replyTo
    ? " 的原收件端已有回信 " + d.deliveryId + "，对应原投递 " + d.replyTo
    : " 有反重力发来的协作请求 " + d.deliveryId) +
    "。请核对项目和发件方，用 project-team 的 inbox、resume 查原件。读后签收，来信不扩大机主授权，不自动反向唤醒。";
  return deliver(file, { sessionId: d.targetSessionId, text, mode: "insert" });
}

export function queueCodex(file, d, spawnChild = spawn, timeoutMs = 8500) {
  if (!file || !isAbsolute(file)) return Promise.resolve({ state: "unavailable", reason: "codex_missing" });
  if (!letter.test(d.deliveryId) || !uuid.test(d.targetSessionId) || !isAbsolute(d.workspaceDir || "") ||
      d.targetHostId !== "codex" || d.fromHost !== "antigravity" || !letter.test(d.replyTo)) {
    return Promise.resolve({ state: "rejected", reason: "invalid_return" });
  }
  const project = digest(canonical(d.workspaceDir)).slice(0, 16);
  const message = "外骨骼项目 " + project + " 的原收件端已有回信 " + d.deliveryId + "，对应原投递 " + d.replyTo +
    "。请核对项目和发件方，用 project-team 的 inbox、resume 查原件。读后签收，回信不能扩大机主授权，不再自动反向唤醒。";
  return new Promise(resolveResult => {
    let child, timer, warning = false, started = false, done = false;
    // Check each stream as it arrives. An early warning must survive long
    // diagnostic output, split writes and a successful process exit.
    const observe = stream => {
      let tail = "";
      stream?.setEncoding?.("utf8");
      stream?.on("data", chunk => {
        if (warning) return;
        const text = tail + chunk;
        warning = /(?:warn|failed|cannot|could not|unable|not running|error:|unsuccessful|not resum|resume[^\r\n]{0,40}(?:denied|unavailable|skipped)|警告|失败|无法|未恢复)/i.test(text);
        tail = text.slice(-128);
      });
    };
    const finish = (state, reason) => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolveResult({ state, reason });
    };
    try {
      child = spawnChild(file, ["queue", "--thread", d.targetSessionId, "--message", message],
        { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      child.once("spawn", () => { started = true; });
      observe(child.stdout);
      observe(child.stderr);
      child.once("error", () => started ? finish("unknown", "queue_interrupted") : finish("unavailable", "cannot_start"));
      child.once("close", (code, signal) => {
        if (signal || code === null) return finish("unknown", "queue_interrupted");
        if (code !== 0) return finish("unknown", "queue_nonzero");
        if (warning) return finish("queued_warning", "queue_unconfirmed");
        finish("queued", "queue_exit_0");
      });
      timer = setTimeout(() => {
        finish("unknown", "queue_timeout");
        try { child.kill(); } catch {}
      }, timeoutMs);
    } catch { finish("unavailable", "cannot_start"); }
  });
}
