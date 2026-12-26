/**
 * Controlled one-time legacy migration bridge for ShellMind 4.2.0/35 -> 4.2.1/36
 * (`daemon/legacy-update.mjs`).
 *
 * Pure Node ESM, zero external dependencies:
 * - Serves ONLY a single local signature-verified APK release (never arbitrary paths).
 * - Issues short-lived, high-entropy, quota-bounded capability tokens strictly to paired
 *   devices (or local admin), storing only SHA-256 token hashes in memory.
 * - Streams APK downloads via `fs.createReadStream` (64 KiB chunks) with full HTTP Range
 *   (`206 Partial Content` / `416`) support and zero full-file memory buffering.
 * - Generates a self-contained <4 KiB `.html` launch guide card (clickable via ShellMind
 *   4.2.0/35's existing desktop file viewer -> system browser) plus plain copyable Markdown.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, lstatSync, realpathSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

export const LEGACY_UPDATE_ROUTE_PREFIX = "/api/exoskeleton/v1/legacy-update/";
export const LEGACY_UPDATE_ISSUE_PATH = "/api/exoskeleton/mobile/legacy-update/issue";
export const LEGACY_UPDATE_STATUS_PATH = "/api/exoskeleton/mobile/legacy-update/status";
export const LEGACY_UPDATE_REVOKE_PATH = "/api/exoskeleton/mobile/legacy-update/revoke";

const DEFAULT_PACKAGE_NAME = "io.github.shellmind";
const DEFAULT_MIN_VERSION_CODE = 36;
const MAX_APK_BYTES = 256 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const DEFAULT_TTL_MS = 15 * 60 * 1000;
const MIN_TTL_MS = 30 * 1000;
const MAX_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_REQUESTS = 32;
const DEFAULT_MAX_DOWNLOAD_MULTIPLIER = 2.5;
const MAX_ACTIVE_TICKETS = 12;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_INVALID = 20;
const RATE_MAX_GLOBAL_INVALID = 80;
const MAX_JSON_BODY_BYTES = 64 * 1024;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const VERSION_NAME_RE = /^[0-9A-Za-z._+-]{1,64}$/;
const PKG_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;

const cleanStr = (v, max = 240) => {
  const s = typeof v === "string" ? v.trim() : "";
  return s.length > max ? s.slice(0, max) : s;
};

const sha256HexBuf = (buf) => createHash("sha256").update(buf).digest("hex");
const hashToken = (token) => createHash("sha256").update(String(token || ""), "utf8").digest();

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function computeFileSha256Stream(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const rs = createReadStream(filePath, { highWaterMark: STREAM_CHUNK_BYTES });
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("error", rejectHash);
    rs.on("end", () => resolveHash(hash.digest("hex")));
  });
}

function assertNoSymlinkAncestors(absPath) {
  let cur = absPath;
  while (true) {
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      throw new Error("更新包路径不可访问");
    }
    if (st.isSymbolicLink()) {
      throw new Error("更新包路径包含符号链接，已拒绝");
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function inspectRegularApkFile(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("缺少更新包文件路径 apkPath");
  }
  const abs = resolve(rawPath.trim());
  let lst;
  try {
    lst = lstatSync(abs);
  } catch {
    throw new Error("更新包文件不存在或不可访问");
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error("更新包必须是真实普通文件，拒绝符号链接或目录");
  }
  assertNoSymlinkAncestors(abs);
  const real = realpathSync(abs);
  if (!Number.isFinite(lst.size) || lst.size < 1 || lst.size > MAX_APK_BYTES) {
    throw new Error(`更新包体积超出允许范围（1 B ~ ${Math.round(MAX_APK_BYTES / (1024 * 1024))} MiB）`);
  }
  return { path: real, size: lst.size, mtimeMs: lst.mtimeMs, ctimeMs: lst.ctimeMs, ino: lst.ino };
}

function normalizePublicBaseUrl(rawUrl) {
  const s = cleanStr(rawUrl, 300).replace(/\/+$/, "");
  if (!s) return "";
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error("公网入口地址格式无效");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("公网入口仅支持 http 或 https 协议");
  }
  if (parsed.username || parsed.password) {
    throw new Error("公网入口禁止携带账号凭据");
  }
  return parsed.origin;
}

export function parseByteRange(rangeHeader, totalSize) {
  if (rangeHeader === undefined || rangeHeader === null || String(rangeHeader).trim() === "") {
    return { kind: "full", start: 0, end: totalSize - 1 };
  }
  const raw = String(rangeHeader).trim();
  const m = /^bytes=(\d*)-(\d*)$/i.exec(raw);
  if (!m) return { kind: "invalid" };
  const [, startStr, endStr] = m;
  if (!startStr && !endStr) return { kind: "invalid" };

  let start;
  let end;
  if (!startStr) {
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return { kind: "invalid" };
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Number(endStr) : totalSize - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize) {
      return { kind: "unsatisfiable" };
    }
    if (end >= totalSize) end = totalSize - 1;
    if (end < start) return { kind: "unsatisfiable" };
  }
  return { kind: "partial", start, end };
}

function buildDownloadFileName(release) {
  const safeVer = String(release.versionName || "latest").replace(/[^0-9A-Za-z._-]/g, "_");
  const safeCode = Number.isInteger(release.versionCode) ? release.versionCode : 0;
  return `ShellMind-${safeVer}-vc${safeCode}.apk`;
}

export function renderLegacyUpdateGuideHtml({ release, downloadUrl, expiresAt, isHttps }) {
  const ver = escapeHtml(`${release.versionName} (vc${release.versionCode})`);
  const sizeMb = (release.size / (1024 * 1024)).toFixed(1);
  const sha = escapeHtml(release.sha256);
  const urlEsc = escapeHtml(downloadUrl);
  const expEsc = escapeHtml(expiresAt);
  const notesEsc = escapeHtml(release.notes || "升级后将支持手机直连电脑纯加密分块更新与新协作功能。");
  const transportNote = isHttps
    ? "本次链接使用 HTTPS 加密传输，并由 Android 安装器校验与旧版一致的应用签名。"
    : "提示：当前隧道未配置 HTTPS 域名，安装包不含任何个人数据或密钥；Android 覆盖安装时会强制校验与旧版完全一致的应用签名，请同时核对下方 SHA-256 指纹。";

  return [
    "<!doctype html>",
    '<html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    `<title>升级 ShellMind ${ver}</title>`,
    "<style>",
    "body{margin:0;padding:20px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f6f7f5;color:#1d231f;line-height:1.6}",
    ".card{max-width:520px;margin:0 auto;background:#fff;border:1px solid #d9dfd9;border-radius:16px;padding:20px;box-shadow:0 4px 18px rgba(0,0,0,.05)}",
    "h1{font-size:20px;margin:0 0 8px}p{margin:8px 0;font-size:14px;color:#465049}",
    ".btn{display:block;text-align:center;background:#155d4a;color:#fff;text-decoration:none;font-weight:600;font-size:16px;padding:14px 16px;border-radius:12px;margin:16px 0}",
    ".box{background:#f2f5f2;border-radius:10px;padding:12px;font-family:ui-monospace,Consolas,monospace;font-size:12px;word-break:break-all;color:#1d231f}",
    ".warn{background:#fdf2e9;color:#8a3b14;border-radius:10px;padding:11px 12px;font-size:13px;margin-top:12px}",
    "</style></head><body><main class=\"card\">",
    `<h1>升级 ShellMind 到 ${ver}</h1>`,
    `<p>包名：${escapeHtml(release.packageName)} · 大小：${sizeMb} MB · 本机已通过同签名校验</p>`,
    `<p>${notesEsc}</p>`,
    `<a class="btn" href="${urlEsc}" rel="noreferrer noopener">下载并保存安装包 (${sizeMb} MB)</a>`,
    "<p>下载完成后点开安装包即可原地覆盖升级，不丢失本地记忆和电脑配对。</p>",
    "<p>若无法直接点击按钮，可长按复制下方一次性受控链接到系统浏览器打开：</p>",
    `<div class="box">${urlEsc}</div>`,
    "<p>安装包 SHA-256 指纹：</p>",
    `<div class="box">${sha}</div>`,
    `<div class="warn">${escapeHtml(transportNote)} 链接有效期至 ${expEsc}，仅限当前已配对设备本次升级使用。</div>`,
    "</main></body></html>",
  ].join("\n");
}

export function buildLegacyUpdateChatReply({ release, downloadUrl, expiresAt, isHttps }) {
  const sizeMb = (release.size / (1024 * 1024)).toFixed(1);
  const lines = [
    `已为当前已配对手机准备好受控首次升级包：**ShellMind ${release.versionName} (vc${release.versionCode})**（${sizeMb} MB，本机已通过同签名校验）。`,
    "",
    "升级步骤：",
    "1. 点下方代码块右上角「复制」，粘贴到手机系统浏览器打开即可流式下载保存（支持断点续传，不占用 App 内存）；",
    "2. 下载完直接点安装包原地覆盖升级，不丢配置与配对，升到 4.2.1 后即可直接在应用内走加密分块更新。",
    "",
    "```text",
    downloadUrl,
    "```",
    "",
    `SHA-256：\`${release.sha256}\``,
    `有效期至：${expiresAt}（过期或完成升级后自动作废，仅允许下载此安装包，不开放其他文件或中枢明文入口）。`,
  ];
  if (!isHttps) {
    lines.push("说明：当前隧道为公网 HTTP 端口映射，安装包不含个人数据与密钥，Android 覆盖安装时系统会强制核对与旧版完全一致的签名。");
  }
  return lines.join("\n");
}

export function createLegacyUpdateService(opts = {}) {
  const expectedPackageName = cleanStr(opts.expectedPackageName, 120) || DEFAULT_PACKAGE_NAME;
  const minVersionCode = Number.isInteger(opts.minVersionCode) && opts.minVersionCode > 0
    ? opts.minVersionCode
    : DEFAULT_MIN_VERSION_CODE;
  const nowFn = typeof opts.nowFn === "function" ? opts.nowFn : () => Date.now();
  const getPublicBaseUrl = typeof opts.getPublicBaseUrl === "function" ? opts.getPublicBaseUrl : () => "";
  const emitEvent = typeof opts.emitEvent === "function" ? opts.emitEvent : () => {};
  const trustProxy = opts.trustProxy === true;

  let activeRelease = null;
  const tickets = new Map(); // ticketId -> ticket record (stores only tokenHashBuf, never plaintext token)
  const invalidHitsByIp = new Map(); // ip -> timestamp[]
  let globalInvalidHits = [];

  function pruneExpiredTickets(now = nowFn()) {
    for (const [tid, rec] of tickets.entries()) {
      if (rec.revoked || rec.expiresAtMs <= now) {
        tickets.delete(tid);
      }
    }
  }

  function recordInvalidAttempt(ip, now = nowFn()) {
    const key = cleanStr(ip, 80) || "unknown";
    const list = (invalidHitsByIp.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
    list.push(now);
    invalidHitsByIp.set(key, list);
    if (invalidHitsByIp.size > 256) {
      invalidHitsByIp.delete(invalidHitsByIp.keys().next().value);
    }
    globalInvalidHits = globalInvalidHits.filter((t) => now - t < RATE_WINDOW_MS);
    globalInvalidHits.push(now);
    return list.length;
  }

  function isRateLimited(ip, now = nowFn()) {
    globalInvalidHits = globalInvalidHits.filter((t) => now - t < RATE_WINDOW_MS);
    if (globalInvalidHits.length >= RATE_MAX_GLOBAL_INVALID) return true;
    const key = cleanStr(ip, 80) || "unknown";
    const list = (invalidHitsByIp.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
    if (list.length === 0) invalidHitsByIp.delete(key);
    else invalidHitsByIp.set(key, list);
    return list.length >= RATE_MAX_INVALID;
  }

  async function setVerifiedRelease(spec = {}) {
    if (!spec || typeof spec !== "object") throw new Error("更新产物描述必须为对象");
    const packageName = cleanStr(spec.packageName, 120);
    if (!PKG_RE.test(packageName) || packageName !== expectedPackageName) {
      throw new Error(`包名不匹配，仅允许登记 ${expectedPackageName}`);
    }
    const versionName = cleanStr(spec.versionName, 64);
    if (!VERSION_NAME_RE.test(versionName)) {
      throw new Error("版本号 versionName 格式无效");
    }
    const versionCode = Number(spec.versionCode);
    if (!Number.isInteger(versionCode) || versionCode < minVersionCode) {
      throw new Error(`版本码 versionCode 必须为大于等于 ${minVersionCode} 的整数`);
    }
    if (spec.signatureVerified !== true) {
      throw new Error("仅允许登记已在本机完成同签名核验的更新包（signatureVerified 必须为 true）");
    }
    const declaredSha = cleanStr(spec.sha256, 80).toLowerCase();
    if (!SHA256_RE.test(declaredSha)) {
      throw new Error("必须提供合法的 64 位小写 SHA-256 校验值");
    }
    const fileInfo = inspectRegularApkFile(spec.apkPath);
    const actualSha = await computeFileSha256Stream(fileInfo.path);
    if (actualSha !== declaredSha) {
      throw new Error("磁盘 APK 的实际 SHA-256 与声明校验值不一致，已拒绝登记");
    }

    const changed = !activeRelease || activeRelease.sha256 !== actualSha || activeRelease.versionCode !== versionCode;
    activeRelease = {
      apkPath: fileInfo.path,
      fileName: basename(fileInfo.path),
      downloadName: buildDownloadFileName({ versionName, versionCode }),
      packageName,
      versionName,
      versionCode,
      size: fileInfo.size,
      mtimeMs: fileInfo.mtimeMs,
      ctimeMs: fileInfo.ctimeMs,
      ino: fileInfo.ino,
      sha256: actualSha,
      signatureVerified: true,
      notes: cleanStr(spec.notes, 320),
      registeredAt: new Date(nowFn()).toISOString(),
    };
    if (changed) tickets.clear();
    emitEvent("legacy_update.release_registered", {
      versionName,
      versionCode,
      size: fileInfo.size,
      sha256: actualSha,
    });
    return getReleaseStatus();
  }

  function clearRelease() {
    activeRelease = null;
    tickets.clear();
    return { ok: true, cleared: true };
  }

  function getReleaseStatus() {
    pruneExpiredTickets();
    return {
      ok: true,
      ready: Boolean(activeRelease),
      release: activeRelease
        ? {
            packageName: activeRelease.packageName,
            versionName: activeRelease.versionName,
            versionCode: activeRelease.versionCode,
            size: activeRelease.size,
            sha256: activeRelease.sha256,
            signatureVerified: activeRelease.signatureVerified,
            downloadName: activeRelease.downloadName,
            notes: activeRelease.notes,
            registeredAt: activeRelease.registeredAt,
          }
        : null,
      activeTicketCount: tickets.size,
      tickets: [...tickets.values()].map((t) => ({
        ticketId: t.ticketId,
        deviceId: t.deviceId,
        releaseSha256: t.releaseSha256,
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
        requestsUsed: t.requestsUsed,
        maxRequests: t.maxRequests,
        bytesServed: t.bytesServed,
        maxBytesBudget: t.maxBytesBudget,
      })),
    };
  }

  function issueTicket(params = {}) {
    if (!activeRelease) {
      return { ok: false, status: 404, reason: "no_verified_release", error: "电脑端尚未登记通过同签名核验的目标更新包" };
    }
    const deviceId = cleanStr(params.deviceId, 120);
    if (!deviceId) {
      return { ok: false, status: 403, reason: "paired_device_required", error: "仅允许为已配对设备签发受控更新票据" };
    }
    let publicOrigin = "";
    try {
      publicOrigin = normalizePublicBaseUrl(params.publicBaseUrl || getPublicBaseUrl());
    } catch (err) {
      return { ok: false, status: 400, reason: "invalid_public_url", error: err.message };
    }
    if (!publicOrigin) {
      return { ok: false, status: 400, reason: "missing_public_url", error: "尚未配置公网访问地址，无法生成受控下载链接" };
    }

    const now = nowFn();
    pruneExpiredTickets(now);
    while (tickets.size >= MAX_ACTIVE_TICKETS) {
      tickets.delete(tickets.keys().next().value);
    }

    const rawTtl = Number(params.ttlMs);
    const ttlMs = Number.isFinite(rawTtl)
      ? Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, Math.floor(rawTtl)))
      : DEFAULT_TTL_MS;
    const rawMaxReq = Number(params.maxRequests);
    const maxRequests = Number.isFinite(rawMaxReq)
      ? Math.max(2, Math.min(128, Math.floor(rawMaxReq)))
      : DEFAULT_MAX_REQUESTS;
    const rawMult = Number(params.maxDownloadMultiplier);
    const mult = Number.isFinite(rawMult) ? Math.max(1, Math.min(5, rawMult)) : DEFAULT_MAX_DOWNLOAD_MULTIPLIER;
    const maxBytesBudget = Math.max(activeRelease.size, Math.ceil(activeRelease.size * mult));

    const token = randomBytes(32).toString("base64url");
    const tokenHashBuf = hashToken(token);
    const ticketId = `lu_${sha256HexBuf(tokenHashBuf).slice(0, 12)}`;
    const expiresAtMs = now + ttlMs;
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(expiresAtMs).toISOString();

    tickets.set(ticketId, {
      ticketId,
      tokenHashBuf,
      deviceId,
      releaseSha256: activeRelease.sha256,
      createdAt,
      expiresAt,
      expiresAtMs,
      requestsUsed: 0,
      maxRequests,
      bytesServed: 0,
      maxBytesBudget,
      revoked: false,
    });

    const downloadPath = `${LEGACY_UPDATE_ROUTE_PREFIX}${token}`;
    const downloadUrl = `${publicOrigin}${downloadPath}`;
    const isHttps = publicOrigin.startsWith("https://");
    const guideHtml = renderLegacyUpdateGuideHtml({
      release: activeRelease,
      downloadUrl,
      expiresAt,
      isHttps,
    });
    const guideBuf = Buffer.from(guideHtml, "utf8");
    const guideFileName = `ShellMind-升级-${activeRelease.versionName}-vc${activeRelease.versionCode}.html`;
    const chatReplyMarkdown = buildLegacyUpdateChatReply({
      release: activeRelease,
      downloadUrl,
      expiresAt,
      isHttps,
    });

    emitEvent("legacy_update.ticket_issued", {
      ticketId,
      deviceId,
      versionName: activeRelease.versionName,
      versionCode: activeRelease.versionCode,
      expiresAt,
    });

    return {
      ok: true,
      ticketId,
      deviceId,
      downloadPath,
      downloadUrl,
      isHttps,
      createdAt,
      expiresAt,
      ttlMs,
      maxRequests,
      maxBytesBudget,
      release: {
        packageName: activeRelease.packageName,
        versionName: activeRelease.versionName,
        versionCode: activeRelease.versionCode,
        size: activeRelease.size,
        sha256: activeRelease.sha256,
        downloadName: activeRelease.downloadName,
      },
      guideFile: {
        fileName: guideFileName,
        mime: "text/html",
        size: guideBuf.length,
        utf8: guideHtml,
        dataB64: guideBuf.toString("base64"),
      },
      chatReplyMarkdown,
    };
  }

  function revokeTicket(ticketId) {
    const id = cleanStr(ticketId, 64);
    if (!id) return { ok: false, error: "缺少 ticketId" };
    const existed = tickets.delete(id);
    return { ok: true, revoked: existed, ticketId: id };
  }

  function revokeAll() {
    const count = tickets.size;
    tickets.clear();
    return { ok: true, revokedCount: count };
  }

  function findMatchingTicket(rawToken) {
    if (!TOKEN_RE.test(rawToken)) return null;
    const candidateHash = hashToken(rawToken);
    let matched = null;
    for (const rec of tickets.values()) {
      if (rec.tokenHashBuf.length === candidateHash.length && timingSafeEqual(rec.tokenHashBuf, candidateHash)) {
        matched = rec;
      }
    }
    return matched;
  }

  async function openVerifiedReleaseHandle() {
    if (!activeRelease) return { ok: false, status: 410, error: "当前无有效更新包" };
    let info;
    try {
      info = inspectRegularApkFile(activeRelease.apkPath);
    } catch {
      return { ok: false, status: 409, error: "更新包原件不可访问或已被替换" };
    }
    let fh;
    try {
      fh = await openFile(info.path, "r");
    } catch {
      return { ok: false, status: 409, error: "更新包原件无法打开" };
    }
    try {
      const fstat = await fh.stat();
      if (!fstat.isFile()) {
        await fh.close().catch(() => {});
        return { ok: false, status: 409, error: "更新包原件不是普通文件" };
      }
      const statChanged =
        fstat.size !== activeRelease.size ||
        fstat.mtimeMs !== activeRelease.mtimeMs ||
        fstat.ctimeMs !== activeRelease.ctimeMs ||
        fstat.ino !== activeRelease.ino;
      if (statChanged) {
        const actualSha = await computeFileSha256Stream(info.path);
        if (actualSha !== activeRelease.sha256) {
          await fh.close().catch(() => {});
          return { ok: false, status: 409, error: "更新包磁盘完整性校验失败，已停止下发" };
        }
        activeRelease.size = fstat.size;
        activeRelease.mtimeMs = fstat.mtimeMs;
        activeRelease.ctimeMs = fstat.ctimeMs;
        activeRelease.ino = fstat.ino;
      }
      return { ok: true, release: activeRelease, fh };
    } catch {
      await fh.close().catch(() => {});
      return { ok: false, status: 409, error: "更新包完整性核验异常，已拒绝下发" };
    }
  }

  function sendJsonErr(res, status, message) {
    const body = JSON.stringify({ ok: false, error: message });
    res.statusCode = status;
    res.setHeader?.("content-type", "application/json; charset=utf-8");
    res.setHeader?.("cache-control", "no-store, private, max-age=0");
    res.setHeader?.("referrer-policy", "no-referrer");
    res.setHeader?.("x-content-type-options", "nosniff");
    res.setHeader?.("content-length", String(Buffer.byteLength(body, "utf8")));
    res.end(body);
  }

  /**
   * Public ingress handler for FRP / external HTTP gateway.
   * Returns `false` immediately when `req.url` does not start with `LEGACY_UPDATE_ROUTE_PREFIX`,
   * keeping all other plaintext paths locked behind HTTP 426.
   */
  function handlePublicRequest(req, res) {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      return false;
    }
    const pathname = parsedUrl.pathname || "/";
    if (!pathname.startsWith(LEGACY_UPDATE_ROUTE_PREFIX)) return false;

    void (async () => {
      let fh = null;
      try {
        const method = String(req.method || "GET").toUpperCase();
        if (method !== "GET" && method !== "HEAD") {
          res.setHeader?.("allow", "GET, HEAD");
          sendJsonErr(res, 405, "仅支持 GET 或 HEAD 下载更新包");
          return;
        }

        const forwarded = trustProxy ? req.headers?.["x-forwarded-for"]?.toString().split(",")[0] : "";
        const clientIp = cleanStr(forwarded || req.socket?.remoteAddress || "unknown", 80);
        const now = nowFn();
        if (isRateLimited(clientIp, now)) {
          sendJsonErr(res, 429, "无效更新凭证尝试过多，请稍后再试");
          return;
        }

        const rawSegment = pathname.slice(LEGACY_UPDATE_ROUTE_PREFIX.length);
        if (!rawSegment || rawSegment.includes("/") || rawSegment.includes("\\") || rawSegment.includes("..")) {
          recordInvalidAttempt(clientIp, now);
          sendJsonErr(res, 403, "更新下载凭证无效或已失效");
          return;
        }

        const ticket = findMatchingTicket(rawSegment);
        if (!ticket || ticket.revoked) {
          recordInvalidAttempt(clientIp, now);
          sendJsonErr(res, 403, "更新下载凭证无效或已失效");
          return;
        }
        if (ticket.expiresAtMs <= now) {
          tickets.delete(ticket.ticketId);
          sendJsonErr(res, 410, "更新下载链接已过期，请在已配对手机重新获取");
          return;
        }
        if (!activeRelease || ticket.releaseSha256 !== activeRelease.sha256) {
          tickets.delete(ticket.ticketId);
          sendJsonErr(res, 410, "更新包版本已变更，请重新获取最新下载链接");
          return;
        }

        const integrity = await openVerifiedReleaseHandle();
        if (!integrity.ok) {
          sendJsonErr(res, integrity.status, integrity.error);
          return;
        }
        fh = integrity.fh;

        const rel = integrity.release;
        const range = parseByteRange(req.headers?.range, rel.size);
        if (range.kind === "invalid" || range.kind === "unsatisfiable") {
          res.setHeader?.("content-range", `bytes */${rel.size}`);
          sendJsonErr(res, 416, "请求的分段字节范围超出更新包大小");
          return;
        }

        const chunkLen = range.end - range.start + 1;
        if (method === "GET") {
          if (ticket.requestsUsed >= ticket.maxRequests || ticket.bytesServed + chunkLen > ticket.maxBytesBudget) {
            tickets.delete(ticket.ticketId);
            sendJsonErr(res, 410, "该一次性更新链接已达到下载配额上限，请重新签发");
            return;
          }
          ticket.requestsUsed += 1;
          ticket.bytesServed += chunkLen;
        }

        res.statusCode = range.kind === "partial" ? 206 : 200;
        res.setHeader?.("content-type", "application/vnd.android.package-archive");
        res.setHeader?.("content-disposition", `attachment; filename="${rel.downloadName}"`);
        res.setHeader?.("accept-ranges", "bytes");
        res.setHeader?.("content-length", String(chunkLen));
        if (range.kind === "partial") {
          res.setHeader?.("content-range", `bytes ${range.start}-${range.end}/${rel.size}`);
        }
        res.setHeader?.("cache-control", "no-store, private, max-age=0");
        res.setHeader?.("referrer-policy", "no-referrer");
        res.setHeader?.("x-content-type-options", "nosniff");
        res.setHeader?.("x-shellmind-sha256", rel.sha256);
        res.setHeader?.("x-shellmind-version-code", String(rel.versionCode));
        res.setHeader?.("x-shellmind-package", rel.packageName);

        if (method === "HEAD") {
          res.end();
          return;
        }

        const rs = fh.createReadStream({
          start: range.start,
          end: range.end,
          highWaterMark: STREAM_CHUNK_BYTES,
          autoClose: true,
        });
        fh = null; // ownership transferred to rs
        try {
          await pipeline(rs, res);
        } catch {
          try { rs.destroy(); } catch {}
          try { if (!res.writableEnded) res.destroy(); } catch {}
        }
      } catch {
        try {
          if (!res.headersSent && !res.writableEnded) {
            sendJsonErr(res, 500, "更新包下发过程中发生异常");
          } else if (!res.writableEnded) {
            res.destroy();
          }
        } catch {}
      } finally {
        if (fh) {
          await fh.close().catch(() => {});
        }
      }
    })();

    return true;
  }

  return {
    setVerifiedRelease,
    clearRelease,
    getReleaseStatus,
    issueTicket,
    revokeTicket,
    revokeAll,
    handlePublicRequest,
  };
}

export function mountLegacyUpdateRoutes(webServer, opts = {}) {
  if (!webServer || typeof webServer.register !== "function") {
    throw new TypeError("mountLegacyUpdateRoutes requires WebServer.register()");
  }
  const service = opts.service || createLegacyUpdateService(opts);
  const checkIssueAccess = typeof opts.checkIssueAccess === "function"
    ? opts.checkIssueAccess
    : () => ({ ok: false, status: 403, error: "缺少鉴权守卫" });
  const checkLocalAdmin = typeof opts.checkLocalAdmin === "function"
    ? opts.checkLocalAdmin
    : () => ({ ok: false, status: 403, error: "仅允许本机管理操作" });
  const resolveDeviceId = typeof opts.resolveDeviceId === "function"
    ? opts.resolveDeviceId
    : (req, body) => {
        const auth = cleanStr(req.headers?.authorization, 400);
        if (/^Bearer\s+\S+$/i.test(auth)) {
          return `paired:${sha256HexBuf(Buffer.from(auth.replace(/^Bearer\s+/i, "").trim(), "utf8")).slice(0, 16)}`;
        }
        return cleanStr(body?.deviceId, 120) || "local-admin";
      };
  const sendJson = typeof opts.sendJson === "function"
    ? opts.sendJson
    : (res, status, data) => {
        const body = JSON.stringify(data);
        res.statusCode = status;
        res.setHeader?.("content-type", "application/json; charset=utf-8");
        res.setHeader?.("cache-control", "no-store, private, max-age=0");
        res.setHeader?.("content-length", String(Buffer.byteLength(body, "utf8")));
        res.end(body);
      };
  const readJsonBody = typeof opts.readJsonBody === "function"
    ? opts.readJsonBody
    : (req) => new Promise((resolveBody, rejectBody) => {
        const chunks = [];
        let total = 0;
        req.on("data", (chunk) => {
          total += chunk.length;
          if (total > MAX_JSON_BODY_BYTES) {
            req.destroy();
            rejectBody(new Error("请求体过大"));
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8").trim();
          if (!raw) { resolveBody({}); return; }
          try {
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              rejectBody(new Error("请求体必须为 JSON 对象"));
              return;
            }
            resolveBody(parsed);
          } catch {
            rejectBody(new Error("请求体不是合法 JSON"));
          }
        });
        req.on("error", rejectBody);
      });

  const disposers = [
    webServer.register({
      kind: "exact",
      path: LEGACY_UPDATE_STATUS_PATH,
      auth: "anonymous",
      handler: (req, res) => {
        const g = checkIssueAccess(req);
        if (!g.ok) { sendJson(res, g.status || 403, { ok: false, error: g.error }); return; }
        if ((req.method || "GET").toUpperCase() !== "GET") {
          res.setHeader?.("allow", "GET");
          sendJson(res, 405, { ok: false, error: "仅支持 GET" });
          return;
        }
        sendJson(res, 200, service.getReleaseStatus());
      },
    }),
    webServer.register({
      kind: "exact",
      path: LEGACY_UPDATE_ISSUE_PATH,
      auth: "anonymous",
      handler: async (req, res) => {
        const g = checkIssueAccess(req);
        if (!g.ok) { sendJson(res, g.status || 403, { ok: false, error: g.error }); return; }
        if ((req.method || "GET").toUpperCase() !== "POST") {
          res.setHeader?.("allow", "POST");
          sendJson(res, 405, { ok: false, error: "仅支持 POST" });
          return;
        }
        let body = {};
        if (readJsonBody) {
          try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
        }
        const deviceId = resolveDeviceId(req, body);
        const out = service.issueTicket({
          deviceId,
          publicBaseUrl: body.publicBaseUrl,
          ttlMs: body.ttlMs,
          maxRequests: body.maxRequests,
        });
        sendJson(res, out.ok ? 200 : (out.status || 400), out);
      },
    }),
    webServer.register({
      kind: "exact",
      path: LEGACY_UPDATE_REVOKE_PATH,
      auth: "anonymous",
      handler: async (req, res) => {
        const g = checkLocalAdmin(req);
        if (!g.ok) { sendJson(res, g.status || 403, { ok: false, error: g.error }); return; }
        if ((req.method || "GET").toUpperCase() !== "POST") {
          res.setHeader?.("allow", "POST");
          sendJson(res, 405, { ok: false, error: "仅支持 POST" });
          return;
        }
        let body = {};
        if (readJsonBody) {
          try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
        }
        const out = body.ticketId ? service.revokeTicket(body.ticketId) : service.revokeAll();
        sendJson(res, out.ok ? 200 : 400, out);
      },
    }),
  ];

  return {
    ...service,
    dispose() {
      service.revokeAll();
      while (disposers.length) {
        try { disposers.pop()?.(); } catch {}
      }
    },
  };
}
