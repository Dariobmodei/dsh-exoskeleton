// Strict, local, new-session path. Never pass this request to legacy inbox routing.
import { createHash } from "node:crypto";
import { readFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

const protocol = "exo.session.open.v1";
const hash = value => createHash("sha256").update(value, "utf8").digest("hex");
const reject = (status, reason, error) => ({ ok: false, status, ready: false, reason, error });
const conflict = () => reject(409, "request_conflict", "该编号已用于另一份交接，不能更换目标或内容。");
const badStore = () => reject(503, "record_unavailable", "无法核实本机开窗记录，已停止新建。");
const missing = () => reject(503, "host_unavailable", "指定宿主未接通可核验的新建会话功能，未投递到其他位置。");
const plain = (s, max) => typeof s === "string" && s && s.length <= max && s.trim() === s &&
  !/[\u0000-\u001f\u007f]/.test(s) && s.isWellFormed();
const host = s => plain(s, 80) && /^[a-z0-9._-]+$/.test(s);
const text = (s, max) => typeof s === "string" && s.length <= max && s.trim() && !s.includes("\0") && s.isWellFormed();
const localDir = p => plain(p, 4096) && isAbsolute(p) && !/^[\\/]{2}/.test(p) &&
  (process.platform !== "win32" || /^[A-Za-z]:[\\/]/.test(p)) && statSync(p, { throwIfNoEntry: false })?.isDirectory();

function parse(body, checkOnly) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { workspaceDir, fromHost, targetHostId, model, sessionMode, accountScope, requestId } = body;
  if (!host(fromHost) || !host(targetHostId) || accountScope !== "current" ||
      !plain(requestId, 100) || !/^[a-zA-Z0-9._-]+$/.test(requestId) ||
      !plain(model, 100) || !plain(sessionMode, 50) || !localDir(workspaceDir)) return;
  const scope = { workspaceDir: resolve(workspaceDir), fromHost, targetHostId, model, sessionMode, accountScope, requestId };
  const allowed = new Set(Object.keys(scope));
  if (!checkOnly) {
    if (!text(body.message, 16000) || (body.title !== undefined && !plain(body.title, 140))) return;
    allowed.add("message");
    allowed.add("title");
  }
  if (Object.keys(body).some(k => !allowed.has(k))) return;
  return scope;
}

function endpointFor(shells, hostId) {
  const candidates = shells.filter(s => s?.connected !== false && s?.hostId === hostId);
  if (candidates.length !== 1) return;
  const matches = candidates[0].provides?.filter(p => p?.id === "session.open" && p.mode === "rpc");
  if (matches?.length !== 1) return;
  try {
    const u = new URL(matches[0].endpoint);
    if (u.protocol === "http:" && !u.username && !u.password && !u.hash &&
        ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname)) return u.href;
  } catch { /* Unusable registration */ }
}

// A durable exclusive reservation precedes the only create call. No plaintext prompt,
// reply, account identifier or project path in the reservation. A failed read fails closed.
export function createSessionOpener({ exoHome, getConnectedShells, evaluatePolicy, request }) {
  const dir = join(exoHome, "tape", "session-open");
  const busy = new Map();
  async function execute(b, scope, key, checkOnly) {
    const file = join(dir, key + ".json");
    const pin = join(dir, key + ".session");
    const scopeHash = hash(JSON.stringify(scope));
    const intentHash = !checkOnly && hash(JSON.stringify([scopeHash, b.title || "", b.message]));
    let entry;
    try {
      entry = JSON.parse(readFileSync(file, "utf8"));
      try { entry.sessionId = readFileSync(pin, "utf8"); }
      catch (err) { if (err.code !== "ENOENT") return badStore(); }
      if (!entry || entry.version !== 1 ||
          ![entry.scopeHash, entry.intentHash, entry.accountHash, entry.messageSha256]
            .every(x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x)) ||
          (entry.sessionId !== undefined && !plain(entry.sessionId, 200))) return badStore();
    } catch (err) {
      if (err.code !== "ENOENT") return badStore();
      if (checkOnly) return reject(404, "unknown_request", "未找到对应的本机开窗记录。");
    }
    if (entry && (entry.scopeHash !== scopeHash || (!checkOnly && entry.intentHash !== intentHash))) return conflict();
    // Also pin a session recovered by a later status query after a lost create reply.
    function pinSession(id) {
      if (!plain(id, 200)) return false;
      if (entry.sessionId) return id === entry.sessionId;
      try {
        writeFileSync(pin, id, { flag: "wx", mode: 0o600, flush: true });
      } catch (err) {
        if (err.code !== "EEXIST" || readFileSync(pin, "utf8") !== id) return false;
      }
      entry.sessionId = id;
      return true;
    }
    const wait = (reason, state = "uncertain") => ({
      ok: true, ...scope, state, ready: false, reason, ...(entry?.sessionId ? { sessionId: entry.sessionId } : {}),
    });
    const ep = endpointFor(getConnectedShells(), scope.targetHostId);
    if (!ep) return entry ? wait("host_unavailable") : missing();
    const rpc = async (op, payload) => {
      try {
        const response = await request(ep, "POST", { protocol, op, ...payload }, 3600);
        if (response.status >= 200 && response.status < 300 && response.data?.ok === true) return response.data;
      } catch { /* A timeout must never cause another creation. */ }
    };
    // Discover the active account and exact eligible pairs without disclosing the user's project.
    const info = await rpc("describe", {});
    if (info?.protocol !== protocol || info.hostId !== scope.targetHostId || !plain(info.accountRef, 160)) {
      return entry ? wait("preflight_failed") : missing();
    }
    const accountHash = hash(info.accountRef);
    if (entry && entry.accountHash !== accountHash)
      return reject(409, "account_changed", "当前账号已变化，不能在此账号继续读取或重发。");
    const profiles = Array.isArray(info.profiles) ? info.profiles.filter(p =>
      p?.model === scope.model && p.sessionMode === scope.sessionMode) : [];
    if (profiles.length !== 1) return reject(422, "profile_unavailable", "宿主未确认指定模型和运行模式的组合，未切换目标。");
    const target = { ...scope, accountRef: info.accountRef };
    if (!entry) {
      const profile = profiles[0];
      if (evaluatePolicy) {
        const decision = await evaluatePolicy({
          project: basename(scope.workspaceDir), provider: scope.targetHostId, model: scope.model,
          extraCost: profile.extraCost === true, priceUnknown: typeof profile.extraCost !== "boolean",
          isExternalShare: profile.externalShare !== false,
        });
        if (decision?.allowed !== true) return reject(403, "policy_blocked", "当前费用或分享规则不允许本次交接。");
      }
      if (endpointFor(getConnectedShells(), scope.targetHostId) !== ep) return missing();
      entry = { version: 1, scopeHash, accountHash, intentHash, messageSha256: hash(b.message) };
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, JSON.stringify(entry), { flag: "wx", mode: 0o600, flush: true });
      } catch { return badStore(); }
      const made = await rpc("create", {
        ...target, mode: "new", message: b.message, messageSha256: entry.messageSha256,
        ...(b.title ? { title: b.title } : {}),
      });
      if (!made) return wait("create_unconfirmed");
      if (made.sessionId !== undefined && !pinSession(made.sessionId)) return wait("pin_unconfirmed");
    }
    if (endpointFor(getConnectedShells(), scope.targetHostId) !== ep) return wait("registration_changed");
    const observed = await rpc("status", { ...target, ...(entry.sessionId ? { sessionId: entry.sessionId } : {}) });
    if (!observed) return wait("status_unavailable");
    if (observed.protocol !== protocol || Object.keys(target).some(k => observed[k] !== target[k]) ||
        (entry.sessionId && observed.sessionId !== entry.sessionId)) return wait("target_mismatch");
    if (observed.created !== true || !plain(observed.sessionId, 200)) return wait("awaiting_session", "pending");
    if (observed.messageSha256 !== entry.messageSha256 || observed.contextAccepted !== true)
      return wait("context_unconfirmed");
    if (!pinSession(observed.sessionId)) return wait("pin_unconfirmed");
    if (observed.nativeVisible !== true || observed.inputReady !== true || !text(observed.firstReply, 100000))
      return wait("awaiting_window_or_reply", "pending");
    return {
      ok: true, ...scope, state: "ready", ready: true, nativeVisible: true, inputReady: true, contextAccepted: true,
      sessionId: observed.sessionId, firstReply: observed.firstReply,
    };
  }

  async function run(body, checkOnly) {
    let scope;
    try { scope = parse(body, checkOnly); } catch {}
    if (!scope) return reject(400, "invalid_request", "请核对本机工作区、目标、模型、运行模式、请求编号和交接内容。");
    const key = hash(JSON.stringify([scope.fromHost, scope.requestId]));
    const previous = busy.get(key);
    const work = (previous || Promise.resolve()).then(() => execute(body, scope, key, checkOnly))
      .catch(() => reject(503, "open_unconfirmed", "当前无法核实开窗结果，请按原编号查状态。"));
    busy.set(key, work);
    try { return await work; } finally { if (busy.get(key) === work) busy.delete(key); }
  }
  return { open: b => run(b, false), status: b => run(b, true) };
}
